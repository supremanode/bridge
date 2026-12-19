/**
 * The bridge's own socket for the pi add-on: the real add-on registers with a real hub, gets messages and
 * the Stop sentinel from the bridge only, and nothing else can speak for the bridge.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConnection } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EndpointHub } from "../endpointHub.js";

const dir = mkdtempSync(join(tmpdir(), "endpoint-hub-"));
const sock = join(dir, "run", "endpoint.sock");
process.env.SUPREMA_ENDPOINT_SOCK = sock; // the add-on reads it when it loads
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 3000): Promise<void> { for (let t = 0; t < ms && !ok(); t += 10) await sleep(10); }
const frame = (o: unknown) => { const j = Buffer.from(JSON.stringify(o)); const h = Buffer.alloc(4); h.writeUInt32BE(j.length); return Buffer.concat([h, j]); };

let hub: EndpointHub;
beforeAll(async () => { hub = new EndpointHub(sock); expect(await hub.start()).toBe(true); });
afterAll(() => { hub.stop(); rmSync(dir, { recursive: true, force: true }); });

describe("the pi add-on and the bridge's socket", () => {
  it("registers, lists its names, takes a message and the Stop sentinel, and goes when the window closes", async () => {
    const handlers: Record<string, (...a: any[]) => any> = {};
    const sent: Array<{ text: string; o: unknown }> = [];
    const aborted: number[] = [];
    const pi = { on: (ev: string, fn: any) => (handlers[ev] = fn), getSessionName: () => "unit-pi", sendUserMessage: (text: string, o: unknown) => sent.push({ text, o }), getAllTools: () => [] };
    const ctx = { hasUI: true, cwd: dir, ui: { notify: () => {} }, abort: () => aborted.push(1) };
    const err = console.error; console.error = () => {};
    try {
      // @ts-ignore the add-on is plain JavaScript with no declaration file
      ((await import("../../extension/suprema-bridge-endpoint/index.js")) as any).default(pi);
      await handlers.session_start({ reason: "startup" }, ctx);
      await until(() => hub.sessions().length >= 3);
      expect(hub.sessions().map((s) => s.name).sort()).toEqual(["unit-pi", "unit-pi#suprema-bridge-endpoint", "unit-pi#suprema-gate"]);
      expect(hub.sessions().find((s) => s.name === "unit-pi")).toMatchObject({ cwd: dir, status: "online" });

      expect(hub.send("Unit-Pi", "hello from the app")).toBe(true);
      await until(() => sent.length === 1);
      expect(sent).toEqual([{ text: "hello from the app", o: { deliverAs: "steer" } }]);
      expect(hub.send("unit-pi", "__SUPREMA_BRIDGE_ENDPOINT_INTERRUPT__")).toBe(true);
      await until(() => aborted.length === 1);
      expect(aborted).toEqual([1]);
      expect(hub.send("no-such-session", "x")).toBe(false);

      await handlers.session_shutdown({ reason: "quit" }, ctx);
      await until(() => hub.sessions().length === 0);
      expect(hub.sessions()).toEqual([]);
      expect(hub.send("unit-pi", "late")).toBe(false);
    } finally { console.error = err; }
  });

  it("lets only the bridge speak: a peer's own messages, bad names and oversize frames get nothing through", async () => {
    const got: any[] = [];
    const victim = createConnection(sock);
    await new Promise((r) => victim.once("connect", r));
    victim.on("data", (d) => got.push(d));
    victim.write(frame({ type: "register", session: { name: "victim#suprema-bridge-endpoint", pid: 1 } }));
    await until(() => hub.sessions().some((s) => s.name === "victim"));

    const attacker = createConnection(sock);
    await new Promise((r) => attacker.once("connect", r));
    attacker.on("error", () => {});
    attacker.write(frame({ type: "register", session: { name: "attacker#suprema-bridge-endpoint" } }));
    await until(() => hub.sessions().some((s) => s.name === "attacker"));
    got.length = 0;
    attacker.write(frame({ type: "send", to: "victim#suprema-bridge-endpoint", message: { content: { text: "pretend to be the bridge" } } }));
    attacker.write(frame({ type: "message", from: { name: "suprema-bridge" }, message: { content: { text: "pretend" } } }));
    await sleep(150);
    expect(got).toEqual([]);

    for (const bad of [frame({ type: "register", session: { name: "plain-name" } }), frame({ type: "register", session: {} })]) {
      const c = createConnection(sock); c.on("error", () => {});
      await new Promise((r) => c.once("connect", r));
      const closed = new Promise((r) => c.once("close", r));
      c.write(bad);
      await closed;
    }
    const big = createConnection(sock); big.on("error", () => {});
    await new Promise((r) => big.once("connect", r));
    const bigClosed = new Promise((r) => big.once("close", r));
    const head = Buffer.alloc(4); head.writeUInt32BE(10 * 1024 * 1024);
    big.write(head);
    await bigClosed;
    expect(hub.sessions().map((s) => s.name).filter((n) => /plain-name/.test(n))).toEqual([]);
    victim.destroy(); attacker.destroy();
    await until(() => hub.sessions().length === 0);
  });

  it("keeps the socket private to the user and refuses a second bridge, but replaces a dead socket file", async () => {
    expect((statSync(sock).mode & 0o777).toString(8)).toBe("600");
    expect((statSync(join(dir, "run")).mode & 0o777).toString(8)).toBe("700");
    expect(await new EndpointHub(sock).start()).toBe(false);

    const dead = join(dir, "run", "dead.sock");
    writeFileSync(dead, ""); // a leftover file nobody listens on
    const second = new EndpointHub(dead);
    expect(await second.start()).toBe(true);
    second.stop();
  });
});

describe("the add-on and a bridge that is not there yet", () => {
  it("waits for the socket, registers when the bridge starts, and again after a bridge restart", async () => {
    hub.stop(); // no bridge now
    const handlers: Record<string, (...a: any[]) => any> = {};
    const sent: string[] = [];
    const pi = { on: (ev: string, fn: any) => (handlers[ev] = fn), getSessionName: () => "late-pi", sendUserMessage: (t: string) => sent.push(t), getAllTools: () => [] };
    const ctx = { hasUI: true, cwd: dir, ui: { notify: () => {} }, abort: () => {} };
    const err = console.error; console.error = () => {};
    const later = new EndpointHub(sock);
    try {
      // @ts-ignore the add-on is plain JavaScript with no declaration file
      ((await import("../../extension/suprema-bridge-endpoint/index.js")) as any).default(pi);
      await handlers.session_start({ reason: "startup" }, ctx); // the socket file is not there
      await sleep(300);
      expect(await later.start()).toBe(true);
      await until(() => later.sessions().some((s) => s.name === "late-pi"), 8000);
      expect(later.send("late-pi", "found you")).toBe(true);
      await until(() => sent.length === 1);
      expect(sent).toEqual(["found you"]);

      later.stop(); // the bridge restarts
      await sleep(300);
      const again = new EndpointHub(sock);
      expect(await again.start()).toBe(true);
      await until(() => again.sessions().some((s) => s.name === "late-pi"), 8000);
      expect(again.send("late-pi", "and again")).toBe(true);
      await until(() => sent.length === 2);
      expect(sent[1]).toBe("and again");
      await handlers.session_shutdown({ reason: "quit" }, ctx);
      again.stop();
    } finally { console.error = err; later.stop(); }
  }, 30000);
});

describe("the socket's folder", () => {
  it("a folder of this user that others could write is tightened to 0700 before listening", async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared, { mode: 0o777 });
    chmodSync(shared, 0o777);
    // start() tightens a folder it owns, so make it look foreign by checking after a forced loosen
    const h = new EndpointHub(join(shared, "e.sock"));
    expect(await h.start()).toBe(true); // ours: tightened to 0700
    expect((statSync(shared).mode & 0o777).toString(8)).toBe("700");
    h.stop();
  });
});
