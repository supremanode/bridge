/** Lightweight harness detection for the bridge (standalone — no workspace deps). */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const run = promisify(execFile);

const HARNESS_IDS = [
  { id: "claude-code", name: "Claude Code", bin: "claude" },
  { id: "codex", name: "Codex CLI", bin: "codex" },
  { id: "opencode", name: "OpenCode", bin: "opencode" },
  { id: "kilo", name: "Kilo Code", bin: "kilo" },
  { id: "pi", name: "Pi", bin: "pi" },
  { id: "gemini", name: "Gemini CLI", bin: "gemini" },
  { id: "aider", name: "Aider", bin: "aider" },
  { id: "goose", name: "Goose", bin: "goose" },
  // Block A01: the agents of the catalogue that speak ACP. Detection only; a missing program is simply not detected.
  { id: "copilot", name: "GitHub Copilot CLI", bin: "copilot" },
  { id: "grok", name: "Grok", bin: "grok" },
  { id: "kimi-code", name: "Kimi Code", bin: "kimi" }, // the npm package @moonshot-ai/kimi-code puts one program on PATH, named kimi
  { id: "antigravity", name: "Google Antigravity", bin: "antigravity" },
  { id: "mimo", name: "MiMo Code", bin: "mimo" },
  { id: "cursor", name: "Cursor CLI", bin: "cursor-agent" }, // Block A03: through ACP (acp:cursor)
  // Installed and run through the Widgets page (widgets.ts).
  { id: "hermes", name: "Hermes", bin: "hermes" },
  { id: "openclaw", name: "OpenClaw", bin: "openclaw" },
];

export async function detectHarnesses() {
  const found = [];
  for (const h of HARNESS_IDS) {
    try { await run("which", [h.bin]); found.push({ id: h.id, name: h.name }); }
    catch {
      // Hermes installs to ~/.local/bin, often missing from a service's PATH.
      if (existsSync(join(homedir(), ".local", "bin", h.bin))) found.push({ id: h.id, name: h.name });
    }
  }
  return found;
}
