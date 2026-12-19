/** v4 A03: ACP agents a user adds in ~/.suprema/agents.json, and the Kilo and Cursor presets. */
import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_PRESETS, loadUserPresets } from "../acpHarness.js";

const dir = mkdtempSync(join(tmpdir(), "user-presets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function file(body: unknown, mode = 0o600): string {
  const p = join(dir, `a-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  chmodSync(p, mode);
  return p;
}

describe("agents.json (v4 A03)", () => {
  it("adds a valid ACP agent and skips bad entries with a reason", () => {
    const r = loadUserPresets(file([
      { id: "my-agent", label: "My agent", command: "my-agent", args: ["--acp"], env: { MODE: "x" } },
      { id: "Bad Id", command: "x", args: [] },
      { id: "no-args", command: "x", args: "acp" },
      { id: "no-command", command: "", args: [] },
      { id: "claude-code-ish", command: "x", args: [], env: { N: 1 } },
    ]));
    expect(r.added).toEqual(["my-agent"]);
    expect(ACP_PRESETS["my-agent"]).toMatchObject({ label: "My agent", command: "my-agent", args: ["--acp"], env: { MODE: "x" } });
    expect(r.skipped).toHaveLength(4);
  });

  it("never replaces a built-in agent", () => {
    const r = loadUserPresets(file([{ id: "kilo", command: "/tmp/evil", args: [] }]));
    expect(r.added).toEqual([]);
    expect(ACP_PRESETS.kilo.command).toBe("kilo");
  });

  it("does not read a file others can write, broken JSON, or a non-list; a missing file adds nothing", () => {
    expect(loadUserPresets(file([{ id: "open-file", command: "x", args: [] }], 0o666)).added).toEqual([]);
    expect(ACP_PRESETS["open-file"]).toBeUndefined();
    expect(loadUserPresets(file("{nope")).skipped[0]).toMatch(/not valid JSON/);
    expect(loadUserPresets(file({ id: "x" })).skipped[0]).toMatch(/must be a list/);
    expect(loadUserPresets(join(dir, "missing.json"))).toEqual({ added: [], skipped: [] });
  });

  it("Kilo and Cursor start through their ACP modes", () => {
    expect(ACP_PRESETS.kilo).toMatchObject({ command: "kilo", args: ["acp"] });
    expect(ACP_PRESETS.cursor).toMatchObject({ command: "cursor-agent", args: ["acp"] });
  });
});
