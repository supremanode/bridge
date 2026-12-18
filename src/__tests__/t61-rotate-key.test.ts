/**
 * v4 T61 (bridge side): `rotate-key` replaces this machine's bridge key; the
 * task poll asks for a fresh token once the current one is past half its life.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rewriteEnvKey, tokenNeedsRefresh, rotateKey } from "../rotateKey.js";
import { parsePollReply, startLoops } from "../loops.js";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "t61-"));
}

/** A token shaped like the relay's: base64url(payload).signature */
function relayToken(iatSec: number, ttlSec: number): string {
  const payload = Buffer.from(JSON.stringify({ sub: "u", agent: "b", scope: ["file"], iat: iatSec, exp: iatSec + ttlSec })).toString("base64url");
  return `${payload}.c2ln`;
}

describe("rewriteEnvKey", () => {
  it("replaces the BRIDGE_KEY line and leaves everything else as it was", () => {
    const before = 'RELAY_URL=https://relay.supremanode.com\nBRIDGE_KEY=skb_old\nBRIDGE_LABEL="My Machine"\n';
    expect(rewriteEnvKey(before, "skb_new")).toBe('RELAY_URL=https://relay.supremanode.com\nBRIDGE_KEY=skb_new\nBRIDGE_LABEL="My Machine"\n');
    const exported = "# added by install.sh\nexport BRIDGE_KEY=skb_old\n";
    expect(rewriteEnvKey(exported, "skb_new")).toBe("# added by install.sh\nBRIDGE_KEY=skb_new\n");
    const crlf = "RELAY_URL=x\r\nBRIDGE_KEY=skb_old\r\n";
    expect(rewriteEnvKey(crlf, "skb_new")).toBe("RELAY_URL=x\r\nBRIDGE_KEY=skb_new\r\n");
  });

  it("appends the key when the file has none, after the last line that has content", () => {
    expect(rewriteEnvKey("RELAY_URL=x\n\n\n", "skb_new")).toBe("RELAY_URL=x\nBRIDGE_KEY=skb_new\n");
    expect(rewriteEnvKey("RELAY_URL=x", "skb_new")).toBe("RELAY_URL=x\nBRIDGE_KEY=skb_new\n");
    expect(rewriteEnvKey("", "skb_new")).toBe("BRIDGE_KEY=skb_new\n");
  });
});

describe("tokenNeedsRefresh", () => {
  const H = 3600;
  it("asks after half the token's life, capped at twelve hours", () => {
    const now = 1_800_000_000_000;
    expect(tokenNeedsRefresh(relayToken(now / 1000 - 1 * H, 24 * H), now)).toBe(false);
    expect(tokenNeedsRefresh(relayToken(now / 1000 - 13 * H, 24 * H), now)).toBe(true);
    // A one-hour token: half its life is thirty minutes.
    expect(tokenNeedsRefresh(relayToken(now / 1000 - 20 * 60, 1 * H), now)).toBe(false);
    expect(tokenNeedsRefresh(relayToken(now / 1000 - 31 * 60, 1 * H), now)).toBe(true);
    // A token from before T61 (90 days): still twelve hours, not forty-five.
    expect(tokenNeedsRefresh(relayToken(now / 1000 - 13 * H, 90 * 24 * H), now)).toBe(true);
  });

  it("never asks for something that is not a token", () => {
    expect(tokenNeedsRefresh("", Date.now())).toBe(false);
    expect(tokenNeedsRefresh("garbage", Date.now())).toBe(false);
    expect(tokenNeedsRefresh(`${Buffer.from("no json here").toString("base64url")}.x`, Date.now())).toBe(false);
  });
});

describe("rotateKey", () => {
  function reply(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  it("writes the new key into .env, readable by the owner only, and says to restart", async () => {
    const dir = scratch();
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "RELAY_URL=https://relay.example\nBRIDGE_KEY=skb_old\nBRIDGE_LABEL=x\n");
    const seen: { url: string; auth: string | null }[] = [];
    const logs: string[] = [];
    const code = await rotateKey({
      relayUrl: "https://relay.example", oldKey: "skb_old", envPath, log: (l) => logs.push(l),
      fetch: (async (url: any, init: any) => { seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization") }); return reply(200, { key: "skb_new", id: "k2" }); }) as any,
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ url: "https://relay.example/v1/bridge-key/rotate", auth: "Bearer skb_old" }]);
    expect(readFileSync(envPath, "utf8")).toBe("RELAY_URL=https://relay.example\nBRIDGE_KEY=skb_new\nBRIDGE_LABEL=x\n");
    if (process.platform !== "win32") expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).toContain("systemctl --user restart suprema-bridge");
    expect(existsSync(`${envPath}.tmp`)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("changes nothing when the relay no longer knows the key, is unreachable, or sends no key", async () => {
    for (const outcome of ["revoked", "down", "nokey", "server-error"] as const) {
      const dir = scratch();
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "BRIDGE_KEY=skb_old\n");
      const logs: string[] = [];
      const code = await rotateKey({
        relayUrl: "https://relay.example", oldKey: "skb_old", envPath, log: (l) => logs.push(l),
        fetch: (async () => {
          if (outcome === "down") throw new Error("fetch failed");
          if (outcome === "revoked") return reply(401, { error: "invalid_bridge_key" });
          if (outcome === "nokey") return reply(200, { key: "" });
          return reply(503, { error: "db_unavailable" });
        }) as any,
      });
      expect(code, outcome).toBe(1);
      expect(readFileSync(envPath, "utf8"), outcome).toBe("BRIDGE_KEY=skb_old\n");
      expect(logs.join("\n"), outcome).toContain("Nothing was changed.");
      rmSync(dir, { recursive: true, force: true });
    }
    const logs: string[] = [];
    expect(await rotateKey({ relayUrl: "x", oldKey: "", envPath: "/nonexistent/.env", log: (l) => logs.push(l) })).toBe(1);
    expect(logs[0]).toContain("no bridge key");
  });
});

describe("a renewed token from the task poll", () => {
  it("parsePollReply keeps a token that looks like one", () => {
    const t = relayToken(1_800_000_000, 3600);
    expect(parsePollReply({ id: "t1", prompt: "x", interrupts: [], capToken: t }, "1")?.capToken).toBe(t);
    expect(parsePollReply({ capToken: t }, "1")?.capToken).toBe(t);
    expect(parsePollReply({ capToken: "short" }, "1")?.capToken).toBeUndefined();
    expect(parsePollReply({ id: "t1" }, null)).toEqual({ task: { id: "t1" }, interrupts: [], capable: false, capToken: undefined });
  });

  it("the loop hands a renewed token over before it runs the task of the same answer", async () => {
    const order: string[] = [];
    const t = relayToken(1_800_000_000, 3600);
    let stopped = false;
    const loops = startLoops({
      poll: async () => (stopped ? null : { task: { id: "t1" }, interrupts: [], capable: true, capToken: t }),
      runTask: async () => { order.push("run"); stopped = true; },
      interrupt: async () => {},
      interruptPoll: async () => [],
      interruptsInPoll: () => true,
      legacyPollMs: () => 50,
      isBusy: () => false,
      pushSessions: async () => {},
      pushHistory: async () => {},
      acceptToken: (token) => { order.push(`token:${token === t}`); },
      timings: { longPoll: false, pollGapMs: 1, pollIntervalMs: 1, errorBackoffMs: 1, sessionsEveryMs: 1_000_000, historyEveryMs: 1_000_000, historyStartDelayMs: 1_000_000, interruptWaitMs: 1_000_000, interruptGapMs: 1_000_000, safetyPollMs: 1_000_000, legacyPollMs: 50, idleCheckMs: 1_000_000 },
    });
    for (let i = 0; i < 50 && order.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    loops.stop();
    expect(order).toEqual(["token:true", "run"]);
  });
});
