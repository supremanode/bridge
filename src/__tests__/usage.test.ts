/**
 * v4 T31 — the bridge's usage readers, against fixture files.
 *
 * The fixtures copy the shapes recorded in research/agent-usage-signals.md (v4 T30).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_PLAN_WINDOWS, claudeLimitOf, claudeWindowName, codexOf, codexWindowName, codexWindowsOf, fitUsage, lastJsonLine, readAll, readClaudeCode, readCodex, tailLines } from "../usage.js";

const NOW = Date.UTC(2026, 11, 12, 6, 0, 0); // 12 Dec 2026, 06:00 UTC
const H = 3_600_000;
let home = "";

const put = (rel: string, lines: unknown[], ageMs = 0) => {
  const file = join(home, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  const t = new Date(NOW - ageMs);
  utimesSync(file, t, t);
};

const claudeHit = (resetsAt: number, rateLimitType = "five_hour") => ({
  type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, apiError: "usage_limit_reached", error: "rate_limit",
  quotaLimits: { status: "rejected", resetsAt, rateLimitType, overageStatus: "rejected", overageDisabledReason: "out_of_credits" },
});
const codexCount = (primary?: unknown, secondary?: unknown) => ({
  timestamp: "2026-12-12T05:00:00.000Z", type: "event_msg",
  payload: { type: "token_count", info: { total_token_usage: { input_tokens: 41000, output_tokens: 15000 }, model_context_window: 258400 }, rate_limits: { limit_id: "codex", primary, secondary } },
});

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "sn-usage-"));
});

describe("the small pieces", () => {
  it("names Claude Code's and Codex's windows", () => {
    expect(claudeWindowName("five_hour")).toBe("5-hour");
    expect(claudeWindowName("seven_day")).toBe("weekly");
    expect(claudeWindowName("other")).toBe("other");
    expect(claudeWindowName(undefined)).toBe("limit");
    expect(codexWindowName(300)).toBe("5-hour");
    expect(codexWindowName(10080)).toBe("weekly");
    expect(codexWindowName(1440)).toBe("1-day");
    expect(codexWindowName(45)).toBe("45m");
    expect(codexWindowName(null)).toBe("limit");
  });

  it("reads only a session entry that is a limit, and only the last complete line of a file", () => {
    expect(claudeLimitOf(claudeHit(NOW / 1000 + H))).toEqual({ windows: [{ name: "5-hour", usedPct: 100, resetsAt: NOW / 1000 + H }], note: "Limit reached" });
    expect(claudeLimitOf({ type: "assistant", quotaLimits: { resetsAt: 1 } })).toBeNull(); // not a 429 limit entry
    expect(claudeLimitOf({ type: "assistant", isApiErrorMessage: true, apiError: "usage_limit_reached", quotaLimits: { resetsAt: "soon" } })).toBeNull();
    expect(claudeLimitOf(null)).toBeNull();
    expect(lastJsonLine(['{"a":1}', "not json", '{"a":2}'], (o) => o.a === 1)).toEqual({ a: 1 });
    expect(lastJsonLine(["not json", "{"], () => true)).toBeNull();
  });

  it("drops the cut first line of a tail", () => {
    put("tail.txt", ["x".repeat(200_000), '{"last":true}']);
    const lines = tailLines(join(home, "tail.txt"), 64 * 1024);
    expect(lines).toEqual(['{"last":true}']); // the cut remainder of the long line is gone
    expect(tailLines(join(home, "tail.txt"), 400_000).length).toBe(2); // read whole: nothing dropped
  });

  it("turns a Codex snapshot into windows and ignores what is not one", () => {
    expect(codexWindowsOf({ limit_id: "codex", primary: { used_percent: 62.04, window_minutes: 300, resets_at: 1 }, secondary: { used_percent: 6, window_minutes: 10080, resets_at: 2 } })).toEqual([
      { name: "5-hour", usedPct: 62, resetsAt: 1 },
      { name: "weekly", usedPct: 6, resetsAt: 2 },
    ]);
    expect(codexWindowsOf({ primary: { used_percent: 150 } })).toEqual([{ name: "limit", usedPct: 100, resetsAt: 0 }]);
    expect(codexWindowsOf({ primary: { used_percent: "62" } })).toBeNull();
    expect(codexWindowsOf(null)).toBeNull();
    expect(codexOf(codexCount({ used_percent: 10, window_minutes: 300, resets_at: 5 }, null))).toEqual([{ name: "5-hour", usedPct: 10, resetsAt: 5 }]);
    expect(codexOf(codexCount())).toBeNull();
    expect(codexOf({ type: "event_msg", payload: { type: "turn_context", rate_limits: {} } })).toBeNull();
  });

  it("names the agents whose files record no plan windows", () => {
    expect([...NO_PLAN_WINDOWS]).toEqual(["pi", "opencode", "qwen", "goose", "gemini"]);
  });
});

describe("Claude Code", () => {
  it("reports the newest session's limit while it has not reset", () => {
    const resetsAt = Math.floor(NOW / 1000) + 2 * H / 1000;
    put(".claude/projects/proj-a/old.jsonl", [claudeHit(Math.floor(NOW / 1000) - 1, "seven_day")], 3 * H);
    put(".claude/projects/proj-b/new.jsonl", [{ type: "user", message: "hi" }, claudeHit(resetsAt)], 600_000);
    expect(readClaudeCode({ home, now: NOW })).toEqual({ agent: "claude-code", at: new Date(NOW).toISOString(), windows: [{ name: "5-hour", usedPct: 100, resetsAt }], note: "Limit reached" });
  });

  it("says nothing when the limit has reset, and when the hit is older than two days", () => {
    put(".claude/projects/proj-c/gone.jsonl", [claudeHit(Math.floor(NOW / 1000) - 60)], 300_000);
    expect(readClaudeCode({ home, now: NOW })).toBeNull(); // the newest file (proj-c, written last) holds an expired limit
    const h2 = mkdtempSync(join(tmpdir(), "sn-usage-"));
    try {
      mkdirSync(join(h2, ".claude/projects/p"), { recursive: true });
      writeFileSync(join(h2, ".claude/projects/p/s.jsonl"), JSON.stringify(claudeHit(Math.floor(NOW / 1000) + H / 1000)) + "\n");
      const t = new Date(NOW - 3 * 24 * H);
      utimesSync(join(h2, ".claude/projects/p/s.jsonl"), t, t);
      expect(readClaudeCode({ home: h2, now: NOW })).toBeNull();
    } finally { rmSync(h2, { recursive: true, force: true }); }
  });

  it("says nothing without the folder, and skips a file that is not JSON", () => {
    expect(readClaudeCode({ home: mkdtempSync(join(tmpdir(), "sn-usage-")), now: NOW })).toBeNull();
    put(".claude/projects/proj-d/broken.jsonl", ["{not json", ""]);
    expect(readClaudeCode({ home, now: NOW })).toBeNull();
  });
});

describe("Codex", () => {
  it("reports the newest rollout's last snapshot with both windows", () => {
    put(".codex/sessions/2026/12/11/rollout-a.jsonl", [codexCount({ used_percent: 90, window_minutes: 300, resets_at: 1 })], 30 * H);
    put(".codex/sessions/2026/12/12/rollout-b.jsonl", [
      { type: "session_meta", payload: { id: "s" } },
      codexCount({ used_percent: 40, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + H / 1000 }, { used_percent: 12.5, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 24 * H / 1000 }),
      codexCount({ used_percent: 55, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + H / 1000 }, { used_percent: 12.5, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 24 * H / 1000 }),
    ], 600_000);
    expect(readCodex({ home, now: NOW })).toEqual({ agent: "codex", at: new Date(NOW).toISOString(), windows: [
      { name: "5-hour", usedPct: 55, resetsAt: Math.floor(NOW / 1000) + H / 1000 },
      { name: "weekly", usedPct: 12.5, resetsAt: Math.floor(NOW / 1000) + 24 * H / 1000 },
    ] });
  });

  it("drops a window whose reset time has passed and says nothing when none is left", () => {
    put(".codex/sessions/2026/12/12/rollout-c.jsonl", [codexCount({ used_percent: 70, window_minutes: 300, resets_at: 1 }, { used_percent: 20, window_minutes: 10080 })], 200_000);
    expect(readCodex({ home, now: NOW })).toEqual({ agent: "codex", at: new Date(NOW).toISOString(), windows: [{ name: "weekly", usedPct: 20, resetsAt: 0 }] });
    put(".codex/sessions/2026/12/12/rollout-d.jsonl", [codexCount({ used_percent: 70, window_minutes: 300, resets_at: 1 })]);
    expect(readCodex({ home, now: NOW })).toBeNull();
  });

  it("says nothing when the counts carry no snapshot", () => {
    rmSync(join(home, ".codex"), { recursive: true, force: true });
    put(".codex/sessions/2026/12/12/rollout-e.jsonl", [codexCount(), codexCount()]);
    expect(readCodex({ home, now: NOW })).toBeNull();
  });
});

describe("all agents together", () => {
  it("reads each agent that says something, in a fixed order", () => {
    put(".claude/projects/proj-e/new.jsonl", [claudeHit(Math.floor(NOW / 1000) + H / 1000, "seven_day")]);
    put(".codex/sessions/2026/12/12/rollout-f.jsonl", [codexCount({ used_percent: 3, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + 1 })]);
    const all = readAll({ home, now: NOW });
    expect(all.map((r) => r.agent)).toEqual(["claude-code", "codex"]);
    expect(all[0].windows[0].name).toBe("weekly");
  });

  it("keeps the reading small for the poll header", () => {
    const one = readClaudeCode({ home, now: NOW })!;
    const wide = [{ ...one, agent: "x".repeat(60), plan: "p".repeat(100), note: "n".repeat(200) }, ...Array.from({ length: 6 }, (_, i) => ({ ...one, agent: "a" + i }))];
    const fit = fitUsage(wide);
    expect(fit.length).toBe(4);
    expect(fit[0].agent.length).toBe(40);
    expect(fit[0].plan?.length).toBe(40);
    expect(fit[0].note?.length).toBe(80);
    expect(fitUsage([{ ...one, windows: [{ name: "a", usedPct: 1, resetsAt: 1 }, { name: "b", usedPct: NaN, resetsAt: 1 }] } as any])[0].windows).toEqual([{ name: "a", usedPct: 1, resetsAt: 1 }]);
    expect(fitUsage([{ ...one, windows: Array.from({ length: 5 }, () => ({ name: "w", usedPct: 1, resetsAt: 1 })) }])[0].windows.length).toBe(3);
    expect(fitUsage([null as any, one]).length).toBe(1);
  });
});

import { usageAskOf } from "../usage.js";

describe("the relay's check-limits ask (v4 L02)", () => {
  it("takes the nonce as it is and refuses anything that is not a short token", () => {
    expect(usageAskOf("a1b2c3d4e5f6")).toBe("a1b2c3d4e5f6");
    for (const bad of [null, undefined, "", "has space", "x".repeat(65), "a;b"]) expect(usageAskOf(bad as string)).toBeNull();
  });
});
