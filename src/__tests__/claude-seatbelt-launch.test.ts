/**
 * v4 X03: how Claude Code is started. A Team member in "Allow everything" (the
 * list is on by default) gets the gate with the list and no skip flag, so a push
 * to main or a delete still asks; an individual with the list off keeps today's
 * launch exactly. A fake `claude` first on PATH writes down how it was started.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "suprema-seatbelt-"));
const OUT = join(dir, "launch.json");
process.env.AGENT_SESSIONS_PATH = join(dir, "sessions.json"); // read when interactiveSession.js loads
process.env.FAKE_CLAUDE_OUT = OUT;
writeFileSync(join(dir, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const launch = { argv, mcpConfig: null };
const i = argv.indexOf("--mcp-config");
if (i >= 0) launch.mcpConfig = fs.readFileSync(argv[i + 1], "utf8");
fs.writeFileSync(process.env.FAKE_CLAUDE_OUT, JSON.stringify(launch));
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s-1", usage: {} }) + "\\n");
`);
chmodSync(join(dir, "claude"), 0o755);
const PATH0 = process.env.PATH;
beforeAll(() => { process.env.PATH = `${dir}${process.platform === "win32" ? ";" : ":"}${PATH0}`; });
afterAll(() => { process.env.PATH = PATH0; rmSync(dir, { recursive: true, force: true }); });

const S = await import("../interactiveSession.js");

const TEAM = { actions: ["push_main", "deploy", "delete", "spend_over", "send_outside"], spendOverCredits: 5000 };
const OFF = { actions: [], spendOverCredits: 5000 };
const GATE_TOOL = "mcp__suprema__suprema_request_permission";

const launch = async (guarded: unknown, approvals = "all", withTask = true) => {
  writeFileSync(OUT, "null");
  const reply = await S.sendToAgent({
    conversationId: `c-${Math.random().toString(36).slice(2)}`, message: "list the files", cwd: dir, harness: "claude-code",
    approvals, guarded,
    ...(withTask ? { taskId: "t-seatbelt", relayUrl: "http://127.0.0.1:9", authHeaders: { "x-bridge-key": "skb_test" } } : {}),
  });
  expect(reply.error, reply.error).toBeUndefined();
  expect(reply.answer).toBe("done");
  const l = JSON.parse(readFileSync(OUT, "utf8")) as { argv: string[]; mcpConfig: string | null };
  return { argv: l.argv, servers: l.mcpConfig ? (JSON.parse(l.mcpConfig).mcpServers as Record<string, { args?: string[] }>) : null };
};

describe("a Team member in All mode", () => {
  it("starts Claude Code with the gate, the list, and no skip flag", async () => {
    const { argv, servers } = await launch(TEAM);
    expect(argv).toContain("--permission-prompt-tool");
    expect(argv[argv.indexOf("--permission-prompt-tool") + 1]).toBe(GATE_TOOL);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    const gate = servers?.suprema?.args ?? [];
    expect(gate[gate.indexOf("--task") + 1]).toBe("t-seatbelt");
    expect(gate[gate.indexOf("--guarded") + 1]).toBe(JSON.stringify(TEAM));
    expect(gate).toContain("--auto-allow");
  });
  it("one shell rule on the list is enough", async () => {
    const { argv } = await launch({ actions: ["delete"], spendOverCredits: 5000 });
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv).toContain("--permission-prompt-tool");
  });
});

describe("an individual with the list off in All mode", () => {
  it("starts exactly as before: the skip flag, no gate", async () => {
    const { argv, servers } = await launch(OFF);
    expect(argv).toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--permission-prompt-tool");
    expect(argv).not.toContain("--mcp-config");
    expect(servers).toBeNull();
  });
  it("no list at all (a relay that does not send one) and the two relay-only rules alone: the same", async () => {
    for (const g of [undefined, { actions: ["send_outside", "spend_over"], spendOverCredits: 5000 }]) {
      const { argv } = await launch(g);
      expect(argv).toContain("--dangerously-skip-permissions");
      expect(argv).not.toContain("--permission-prompt-tool");
    }
  });
});

describe("ask mode", () => {
  it("keeps today's gate: no list, no auto-allow", async () => {
    const { argv, servers } = await launch(TEAM, "ask");
    expect(argv[argv.indexOf("--permission-prompt-tool") + 1]).toBe(GATE_TOOL);
    const gate = servers?.suprema?.args ?? [];
    expect(gate).not.toContain("--guarded");
    expect(gate).not.toContain("--auto-allow");
  });
});
