/**
 * Any ACP agent as a harness (v4 T22).
 *
 * Harness id: `acp:<preset>`. A preset names the program and the arguments
 * that start it as an ACP server (Agent Client Protocol,
 * agentclientprotocol.com). One task is one turn: `initialize`, then
 * `session/new` (or `session/resume` when the message continues a session),
 * then `session/prompt`. The agent's text is the answer. A permission request
 * it raises becomes a question in the app, the same way Hermes and OpenClaw
 * ask, and under "all" it runs without asking.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { acpAdvertises, noteAcpModels } from "./agentModels.js";
import { buttonOf, mapButtons, startAcp, type AcpPermissionAsk } from "./acp.js";
import { optionFor, unavailableButtons } from "./widgetAgent.js";
import { acpMcpServers, type LocalMcpRef, type McpServerRef } from "./mcpMerge.js";

const run = promisify(execFile);

/** Harness ids of ACP agents start with this: `acp:<preset id>`. */
export const ACP_PREFIX = "acp:";

export interface AcpPreset {
  /** Short id for the harness name: small letters, digits and dashes. */
  id: string;
  /** Name in the app. */
  label: string;
  /** The program, as it is named on PATH (or an absolute path). */
  command: string;
  /** Arguments that start it as an ACP server over stdio. */
  args: string[];
  /** Extra environment for the agent process. */
  env?: Record<string, string>;
  /** Where it was seen working: the version and the date. */
  tested?: string;
}

/**
 * The agents the bridge knows how to start. T23 adds a preset only after one
 * real prompt ran through it. Block A02 (2026-12-17) relaxed that for agents
 * whose `initialize` answered without a login: they are here as Beta, `tested`
 * says so, and their first real prompt is task M22 in plans/MANUAL-TASKS.md.
 */
export const ACP_PRESETS: Record<string, AcpPreset> = {
  // Answered one real prompt.
  opencode: {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    tested: "1.19.6, 2026-12-12: one real prompt answered; 2.5.1, 2026-12-17: initialize and session/new answered without a login (handshake only, first prompt pending M task)",
  },
  qwen: { id: "qwen", label: "Qwen Code", command: "qwen", args: ["--acp"], tested: "0.29.9, 2026-12-12: one real prompt answered" },
  goose: { id: "goose", label: "Goose", command: "goose", args: ["acp"], tested: "1.63.0, 2026-12-12: one real prompt answered" },

  // Handshake only: initialize answered without a login; session/new waits for the user's own login on their machine.
  copilot: { id: "copilot", label: "GitHub Copilot CLI", command: "copilot", args: ["--acp"], tested: "1.0.128, 2026-12-17: initialize answered without a login (handshake only, first prompt pending M task)" },
  grok: { id: "grok", label: "Grok", command: "grok", args: ["agent", "stdio"], tested: "1.0.112, 2026-12-17: initialize answered without a login (handshake only, first prompt pending M task)" },
  "kimi-code": { id: "kimi-code", label: "Kimi Code", command: "kimi", args: ["acp"], tested: "2.10.1, 2026-12-17: initialize answered without a login (handshake only, first prompt pending M task)" },
  // Block A03 (2026-12-19): Kilo Code answered `initialize` without a login (7.10.0, the bridge's own probe).
  // Cursor's CLI documents an ACP mode (`agent acp`); `cursor-agent` is its longer name on PATH, used so an
  // unrelated program called `agent` is never taken for it. Not run here: a preset that does not answer
  // `initialize` is dropped by acpPresetsThatSpeak, so a wrong guess hides the agent instead of breaking a run.
  kilo: { id: "kilo", label: "Kilo Code", command: "kilo", args: ["acp"], tested: "7.10.0, 2026-12-19: initialize answered without a login (handshake only)" },
  cursor: { id: "cursor", label: "Cursor CLI", command: "cursor-agent", args: ["acp"], tested: "not run: from Cursor's docs (agent acp), first prompt pending M task" },
  antigravity: { id: "antigravity", label: "Google Antigravity", command: "antigravity", args: ["acp", "--process-per-session"], tested: "1.5.32, 2026-12-17: initialize answered without a login (handshake only, first prompt pending M task)" },
};

// Not here yet: Gemini CLI 0.73.0 (`gemini --acp`) opened its session on 2026-12-12, but the
// test account had no credit (402), so its prompt never answered. One answered prompt is
// all that is missing. Details: the dated section at the end of RESEARCH-2026-coding-agent-integration.md.

const ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Adds (or replaces) a preset. For tests and for presets found at run time. */
export function registerAcpPreset(preset: AcpPreset): void {
  if (!ID_SHAPE.test(preset.id)) throw new Error(`preset id must match ${ID_SHAPE}: ${preset.id}`);
  if (typeof preset.command !== "string" || !preset.command.trim()) throw new Error(`preset ${preset.id} has no command`);
  ACP_PRESETS[preset.id] = { ...preset, args: [...(preset.args ?? [])] };
}

/** The harness id of a preset. */
export function acpHarnessOf(id: string): string {
  return ACP_PREFIX + id;
}

/** The preset behind a harness id (`acp:gemini`), or null. */
export function acpPresetOf(harness: unknown): AcpPreset | null {
  if (typeof harness !== "string" || !harness.startsWith(ACP_PREFIX)) return null;
  return ACP_PRESETS[harness.slice(ACP_PREFIX.length)] ?? null;
}

/** Can this program be started here? PATH, then ~/.local/bin, then the path as given. */
export async function commandFound(command: string): Promise<boolean> {
  if (isAbsolute(command)) return existsSync(command);
  try {
    await run("which", [command]);
    return true;
  } catch {
    return existsSync(join(homedir(), ".local", "bin", command));
  }
}

/** The presets whose program is on this machine (ids, for the app). */
export async function detectAcpPresets(): Promise<string[]> {
  const found: string[] = [];
  for (const preset of Object.values(ACP_PRESETS)) {
    if (await commandFound(preset.command)) found.push(preset.id);
  }
  return found;
}

/**
 * Of the presets found on this machine, the ones that answer the ACP
 * `initialize`: an installed program can be a version without its ACP mode.
 * Each probe starts the program once and waits at most `initTimeoutMs`.
 */
export async function acpPresetsThatSpeak(ids: string[], initTimeoutMs = 15_000): Promise<string[]> {
  const speaking: string[] = [];
  for (const id of ids) {
    const preset = ACP_PRESETS[id];
    if (!preset) continue;
    try {
      const { client } = await startAcp(preset.command, preset.args, {
        cwd: homedir(),
        env: { ...process.env, ...(preset.env ?? {}) },
        handlers: { onText: () => {}, onEvent: () => {}, onPermission: async () => null },
        initTimeoutMs,
      });
      speaking.push(id);
      await client.stop();
    } catch {
      /* it is not an ACP agent here */
    }
  }
  return speaking;
}

export type AcpChoice = "approve" | "always" | "deny" | "timeout";

export interface AcpRunOptions {
  cwd: string;
  /** The session a follow-up message continues. */
  sessionId?: string;
  /** Block S03: the model the person chose. Sent as `session/set_model` only when the agent listed it in `session/new`. */
  model?: string;
  /** "all": every step runs without asking. "ask": each permission request goes to the person. */
  approvals: "all" | "ask";
  /**
   * Puts the question to the person and resolves to the button they pressed;
   * "timeout" when nobody answered in time. Absent means nobody can answer.
   */
  ask?: ((question: string, extra?: { unavailable?: string[] }) => Promise<AcpChoice>) | null;
  /** Each piece of text as the agent writes it. */
  onText?: (chunk: string) => void;
  /** For the whole turn, permission waits included. */
  timeoutMs?: number;
  /** v4 T36: tool servers (MCP) with their task tokens; the new session gets them. */
  mcpServers?: McpServerRef[];
  /** v4 T38: the tool servers that run on this machine; the new session gets them too. */
  mcpLocal?: LocalMcpRef[];
  log?: (line: string) => void;
}

export interface AcpRunResult {
  answer: string;
  error?: string;
  /** The session this turn used, for the next message. */
  sessionId?: string;
}

/** What we answer a permission request with: an option id of this agent, or null to cancel. */
async function answerPermission(ask: AcpPermissionAsk, o: AcpRunOptions, log: (line: string) => void): Promise<string | null> {
  const buttons = mapButtons(ask.options);
  if (o.approvals === "all") {
    // One allow for this request, never a permanent change of the agent's own allowlist.
    log(`allowed without asking: ${ask.title}`);
    return buttons.approve ?? ask.options.find((x) => buttonOf(x) === "approve")?.optionId ?? null;
  }
  if (!o.ask) {
    // Headless with nobody to answer: the step is refused.
    log(`refused (nobody to ask): ${ask.title}`);
    return buttons.deny ?? null;
  }
  let choice: AcpChoice;
  try {
    const unavailable = unavailableButtons(ask.options);
    choice = await o.ask(`Allow ${ask.title}?\n${ask.detail}`, unavailable.length ? { unavailable } : undefined);
  } catch (e) {
    log(String((e as Error)?.message ?? e).slice(0, 200));
    choice = "deny";
  }
  if (choice === "timeout") {
    log(`no answer in time: ${ask.title}`);
    return buttons.deny ?? null;
  }
  const optionId = optionFor(buttons, choice);
  log(`${choice} -> ${optionId ?? "nothing offered"}: ${ask.title}`);
  return optionId ?? buttons.deny ?? null;
}

/** One turn with an ACP agent. Never throws: a failure comes back as `error`. */
export async function runAcpAgent(preset: AcpPreset, prompt: string, o: AcpRunOptions): Promise<AcpRunResult> {
  const log = o.log ?? (() => {});
  let text = "";
  let sessionId = o.sessionId;
  let client: Awaited<ReturnType<typeof startAcp>>["client"] | null = null;
  try {
    const started = await startAcp(preset.command, preset.args, {
      cwd: o.cwd,
      env: { ...process.env, ...(preset.env ?? {}) },
      log,
      handlers: {
        onText: (chunk) => {
          text += chunk;
          o.onText?.(chunk);
        },
        onEvent: (name, info) => {
          if (name !== "session_info_update") log(`${name}: ${info}`);
        },
        onPermission: (ask) => answerPermission(ask, o, log),
      },
    });
    client = started.client;
    if (sessionId) {
      try {
        const r = await client.request("session/resume", { sessionId, cwd: o.cwd }, 60_000);
        if (r?.sessionId) sessionId = String(r.sessionId);
        log(`resumed ${sessionId}`);
      } catch (e) {
        log(`could not resume ${sessionId}: ${String((e as Error)?.message ?? e).slice(0, 160)} - starting a new session`);
        sessionId = undefined;
      }
    }
    if (!sessionId) {
      const r = await client.request("session/new", { cwd: o.cwd, mcpServers: acpMcpServers(o.mcpServers ?? [], o.mcpLocal ?? []) }, 180_000);
      sessionId = r?.sessionId ? String(r.sessionId) : undefined;
      if (!sessionId) throw new Error("the agent opened no session");
      noteAcpModels(acpHarnessOf(preset.id), r?.models?.availableModels); // Block S01: what the model picker offers for this agent
    }
    if (o.model) {
      const harness = acpHarnessOf(preset.id);
      if (acpAdvertises(harness, o.model)) {
        try { await client.request("session/set_model", { sessionId, modelId: o.model }, 30_000); log(`model ${o.model}`); }
        catch (e) { log(`could not set the model ${o.model}: ${String((e as Error)?.message ?? e).slice(0, 120)} - the agent's own model is used`); }
      } else log(`this agent did not list models, so the chosen model ${o.model} was not sent`);
    }
    log(`${preset.label} via ACP (session ${sessionId})`);
    const res = await Promise.race([
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, o.timeoutMs ?? 900_000),
      client.exited.then(({ code, signal }) => {
        throw new Error(`the agent ${signal ? `was killed (${signal})` : `exited with code ${code}`} before it answered`);
      }),
    ]);
    const stop = String(res?.stopReason ?? "");
    const answer = text.trim();
    if (stop === "cancelled") return { answer, error: "The agent stopped before it finished.", sessionId };
    if (stop === "max_tokens") return { answer, error: "The agent hit its output limit before it finished.", sessionId };
    if (!answer) return { answer: "", error: `The agent ended its turn (${stop || "no reason given"}) without a reply.`, sessionId };
    return { answer, sessionId };
  } catch (e) {
    return { answer: text.trim(), error: String((e as Error)?.message ?? e).slice(0, 400) || "the agent did not run" };
  } finally {
    await client?.stop();
  }
}

/** Where a user adds ACP agents of their own, without a bridge release. Read on this machine only, never sent by the relay. */
export const USER_PRESETS_FILE = join(homedir(), ".suprema", "agents.json");

/**
 * v4 A03: loads `~/.suprema/agents.json`, a list of `{ id, label, command, args, env? }`. A preset is a command this
 * machine runs, so the file must be this user's and writable by nobody else; the bridge's own presets are never
 * replaced. Returns the ids added and one line per entry that was skipped. Never throws.
 */
export function loadUserPresets(file: string = USER_PRESETS_FILE): { added: string[]; skipped: string[] } {
  const out = { added: [] as string[], skipped: [] as string[] };
  let raw: string;
  try {
    const st = statSync(file);
    if ((typeof process.getuid === "function" && st.uid !== process.getuid()) || (st.mode & 0o022)) {
      out.skipped.push(`${file}: others can write it, so it is not read`);
      return out;
    }
    raw = readFileSync(file, "utf8");
  } catch { return out; } // no file: nothing to add
  let list: unknown;
  try { list = JSON.parse(raw); } catch { out.skipped.push(`${file}: not valid JSON`); return out; }
  if (!Array.isArray(list)) { out.skipped.push(`${file}: must be a list`); return out; }
  const builtIn = new Set(Object.keys(ACP_PRESETS));
  for (const e of list.slice(0, 50)) {
    const o = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (builtIn.has(id)) { out.skipped.push(`${id}: a built-in agent, kept as it is`); continue; }
    const args = Array.isArray(o.args) && o.args.every((a) => typeof a === "string") ? (o.args as string[]) : null;
    const env = o.env && typeof o.env === "object" && Object.values(o.env).every((v) => typeof v === "string") ? (o.env as Record<string, string>) : undefined;
    if (!args || (o.env !== undefined && !env)) { out.skipped.push(`${id || "?"}: args must be a list of text, env a map of text`); continue; }
    try {
      registerAcpPreset({ id, label: typeof o.label === "string" && o.label.trim() ? o.label.trim().slice(0, 60) : id, command: String(o.command ?? ""), args, ...(env ? { env } : {}), tested: "added by the user (agents.json)" });
      out.added.push(id);
    } catch (err) { out.skipped.push(`${id || "?"}: ${err instanceof Error ? err.message : err}`); }
  }
  return out;
}
