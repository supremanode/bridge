// v4 Block A01: the bridge detects the binaries of every agent in the catalogue (and nothing else changes).
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectHarnesses } from "../harnessDetect.js";

// The ACP agents the catalogue added: the program on PATH, and the id and name the heartbeat reports.
const NEW_BINS = [
  ["copilot", "copilot", "GitHub Copilot CLI"],
  ["grok", "grok", "Grok"],
  ["kimi", "kimi-code", "Kimi Code"], // the package @moonshot-ai/kimi-code installs the program as kimi
  ["antigravity", "antigravity", "Google Antigravity"],
  ["mimo", "mimo", "MiMo Code"],
] as const;

let dir: string;
let savedPath: string | undefined;
let savedHome: string | undefined;

beforeAll(() => {
  // An empty HOME, so the ~/.local/bin fallback finds nothing of this machine's real home.
  dir = mkdtempSync(join(tmpdir(), "harness-detect-"));
  for (const [bin] of NEW_BINS) {
    const file = join(dir, bin);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  }
  savedPath = process.env.PATH;
  savedHome = process.env.HOME;
  process.env.PATH = `${dir}${delimiter}${savedPath}`;
  process.env.HOME = join(dir, "home");
});
afterAll(() => {
  process.env.PATH = savedPath;
  process.env.HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

describe("harnessDetect (v4 A01)", () => {
  it("finds the five agents the catalogue added, by the program on PATH", async () => {
    const found = await detectHarnesses();
    for (const [, id, name] of NEW_BINS) expect(found).toContainEqual({ id, name });
  });

  it("does not report a program that is not there", async () => {
    rmSync(join(dir, "mimo"));
    const ids = (await detectHarnesses()).map((h) => h.id);
    expect(ids).not.toContain("mimo");
    expect(ids).toContain("copilot");
    expect(new Set(ids).size).toBe(ids.length);
  });
});
