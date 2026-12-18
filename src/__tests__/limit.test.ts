import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { limitHitOf, limitLine } from "../limit.js";

describe("did the run stop on the agent's plan limit (v4 T34)", () => {
  it("knows each agent's own words", () => {
    expect(limitHitOf({ harness: "claude-code", error: 'Assistant turn: {"is_api_error_message":true,"api_error":"usage_limit_reached"}' })?.which).toBe("usage_limit_reached");
    expect(limitHitOf({ harness: "claude-code", error: "You've hit your 5-hour limit · resets 8:40am (Asia/Hong_Kong)" })?.which).toBe("five_hour_limit");
    expect(limitHitOf({ harness: "claude-code", error: 'Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' })?.which).toBe("rate_limit_error");
    expect(limitHitOf({ harness: "codex", error: "Error: UsageLimitReached(UsageLimitReachedError { plan_type: Plus, resets_at: 1797036000 })" })?.which).toBe("UsageLimitReached");
    expect(limitHitOf({ harness: "gemini", error: '{"error":{"message":"Your prepayment credits are depleted. Please go to AI Studio","code":402}}' })?.which).toBe("credits_depleted");
    expect(limitHitOf({ harness: "gemini", error: "process exited", exitCode: 146 })?.which).toBe("exit_146");
  });

  it("a provider's rate-limit answer counts from any harness", () => {
    expect(limitHitOf({ harness: "opencode", error: "429 Too Many Requests: rate limit exceeded" })?.hit).toBe(true);
    expect(limitHitOf({ harness: "qwen", answer: "Error: 429 quota exceeded, retry later" })?.hit).toBe(true);
    expect(limitHitOf({ error: "HTTP 429 quota exceeded" })?.which).toBe("http_429");
  });

  it("an agent's pattern is not read into another agent's text", () => {
    // "out of usage credits" is a Claude Code sentence; Codex does not say it.
    expect(limitHitOf({ harness: "codex", error: "out of usage credits" })).toBeNull();
  });

  it("a timeout, a missing command or a crashed tool is never a limit", () => {
    expect(limitHitOf({ harness: "claude-code", error: "claude: command not found" })).toBeNull();
    expect(limitHitOf({ harness: "codex", error: "spawn codex ETIMEDOUT" })).toBeNull();
    expect(limitHitOf({ harness: "pi", error: "agent timed out after 300000 ms" })).toBeNull();
    expect(limitHitOf({ harness: "aider", error: "Uncaught TypeError: x is not a function" })).toBeNull();
    expect(limitHitOf({ harness: "claude-code", answer: "All tests pass. 429 lines changed under the limit." })).toBeNull();
    expect(limitHitOf({ harness: "claude-code", error: "" })).toBeNull();
  });

  it("the bridge log names the agent and the pattern", () => {
    const hit = limitHitOf({ harness: "codex", error: "UsageLimitReached(UsageLimitReachedError" })!;
    expect(limitLine(hit, "codex")).toBe("codex stopped on its plan limit (UsageLimitReached)");
  });

  it("the bridge sends the flag with its answer (source check, the loop itself is not started here)", () => {
    const src = readFileSync("src/index.ts", "utf8");
    const calls = [...src.matchAll(/await postAnswer\(task\.id, \{ answer: result\.answer, error: result\.error,[^\n]*\}\);/g)];
    expect(calls.length, "two plain task endings").toBe(2);
    for (const c of calls) expect(c[0]).toContain("limitReached: !!limit");
    expect(src).toContain('import { limitHitOf, limitLine } from "./limit.js";');
  });
});
