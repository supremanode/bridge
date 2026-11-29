/**
 * Hermes and OpenClaw as conversation agents.
 *
 * Both projects ship an ACP (Agent Client Protocol) server, so when it is
 * available the bridge talks ACP: the agent keeps a session (a typed question
 * can be answered with the next message) and every permission request it raises
 * is shown in the Suprema app. Without ACP the bridge falls back to each
 * project's one-shot command line, which cannot ask.
 *
 * What the app must know is summarised per machine in `WidgetCap`:
 *   - asks: a permission request can reach the app (the answer buttons work)
 *   - unchecked: the agent would run commands without asking anyone. Under the
 *     user's "ask" setting the bridge then refuses to run it at all.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AcpClient, buttonOf, mapButtons, startAcp, type AcpOption, type AcpPermissionAsk } from "./acp.js";
import { createAsk, OPTIONS } from "../gate.mjs";
import { widgetBin, type WidgetId } from "./widgets.js";

const run = promisify(execFile);
const log = (line: string) => console.log(`  [widget] ${line}`);

export type WidgetVia = "acp" | "cli" | "none";
export interface WidgetCap {
  id: WidgetId;
  installed: boolean;
  version: string | null;
  /** acp: questions can be relayed; cli: one-shot command line, cannot ask; none: not installed. */
  via: WidgetVia;
  /** A permission request from this agent can reach the app on this machine. */
  asks: boolean;
  /** The agent's own settings let it run commands without asking anyone. */
  unchecked: boolean;
  /** One line for the app when `asks` is false, or how it asks when true. */
  reason: string;
}

const NOT_INSTALLED: Record<WidgetId, string> = {
  hermes: "Hermes is not installed on this machine.",
  openclaw: "OpenClaw is not installed on this machine.",
};
export const WIDGET_LABEL: Record<WidgetId, string> = { hermes: "Hermes", openclaw: "OpenClaw" };

// -- what the machine has --

/** Value of `mode:` inside the `approvals:` block of ~/.hermes/config.yaml. Hermes defaults to manual. */
export function hermesApprovalsMode(text: string): "manual" | "smart" | "off" {
  const lines = text.split("\n");
  let block = -1;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (block < 0) {
      if (indent === 0 && /^approvals\s*:\s*(#.*)?$/.test(line)) block = indent;
      continue;
    }
    if (indent <= block) break;
    const m = line.trim().match(/^mode\s*:\s*["']?([A-Za-z]+)["']?\s*(#.*)?$/);
    if (m) { const v = m[1].toLowerCase(); return v === "smart" || v === "off" ? v : "manual"; }
  }
  return "manual";
}

/** Hermes' permission requests only exist when its approvals are not off: `hermes acp --check` must also pass. */
async function hermesAcpReady(bin: string): Promise<boolean> {
  try {
    await run(bin, ["acp", "--check"], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, TERM: "dumb" } });
    return true;
  } catch { return false; }
}

/** `openclaw gateway status --json --require-rpc` leaves exit code 0 only when a gateway answers. */
async function openclawGatewayReady(bin: string): Promise<boolean> {
  try {
    await run(bin, ["gateway", "status", "--json", "--require-rpc"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, TERM: "dumb" } });
    return true;
  } catch { return false; }
}

/**
 * Whether OpenClaw's exec policy can raise an approval, from its config files
 * (`~/.openclaw/openclaw.json` tools.exec and `~/.openclaw/approvals.json`).
 * Nothing configured means OpenClaw's documented default for gateway and node
 * hosts: security full, ask off, i.e. it runs commands without asking.
 */
export function openclawPolicy(cfg: unknown, approvalsDoc: unknown): { asks: boolean; unchecked: boolean } {
  const t = (cfg as any)?.tools?.exec ?? {};
  const d = (approvalsDoc as any)?.defaults ?? {};
  const mode = typeof t.mode === "string" ? t.mode : "";
  const security = typeof t.security === "string" ? t.security : typeof d.security === "string" ? d.security : "";
  const ask = typeof t.ask === "string" ? t.ask : typeof d.ask === "string" ? d.ask : "";
  if (mode === "full") return { asks: false, unchecked: true };
  if (mode === "auto") return { asks: true, unchecked: false }; // reviews misses: allow, deny or ask
  if (mode) return { asks: mode === "ask", unchecked: false }; // deny / allowlist
  if (!security && !ask) return { asks: false, unchecked: true };
  const asks = ask === "on-miss" || ask === "always";
  return { asks, unchecked: security === "full" && !asks };
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

async function detect(id: WidgetId): Promise<WidgetCap> {
  const bin = widgetBin(id);
  if (!bin) return { id, installed: false, version: null, via: "none", asks: false, unchecked: false, reason: NOT_INSTALLED[id] };
  let version: string | null = null;
  try {
    const { stdout } = await run(bin, ["--version"], { timeout: 20_000, env: { ...process.env, TERM: "dumb" } });
    version = stdout.trim().split("\n")[0].slice(0, 120) || null;
  } catch { version = null; }

  if (id === "hermes") {
    let mode: "manual" | "smart" | "off" = "manual";
    try { mode = hermesApprovalsMode(readFileSync(join(homedir(), ".hermes", "config.yaml"), "utf8")); } catch { /* no config yet: Hermes default */ }
    const acp = await hermesAcpReady(bin);
    const unchecked = mode === "off";
    const base = { id, installed: true, version, unchecked };
    if (!acp) return { ...base, via: "cli", asks: false, reason: unchecked
      ? "Approvals are switched off in Hermes on this machine, so it never asks."
      : "Hermes runs without its question channel here (the ACP add-on is missing), so it cannot ask in the app; it refuses the commands its own settings hold back." };
    if (unchecked) return { ...base, via: "acp", asks: false, reason: "Approvals are switched off in Hermes on this machine (approvals.mode: off), so it never asks." };
    return { ...base, via: "acp", asks: true, reason: mode === "smart"
      ? "Hermes checks each risky command with a guard model first and asks you here about the ones it keeps back."
      : "Hermes asks you here before every command it rates as dangerous." };
  }

  const home = join(homedir(), ".openclaw");
  const policy = openclawPolicy(readJson(join(home, "openclaw.json")), readJson(join(home, "approvals.json")));
  const gateway = await openclawGatewayReady(bin);
  const base = { id, installed: true, version, unchecked: policy.unchecked };
  if (!policy.asks) return { ...base, via: gateway ? "acp" : "cli", asks: false, reason: policy.unchecked
    ? "OpenClaw's exec policy on this machine runs commands without asking (security full, ask off), so it never asks."
    : "OpenClaw's exec policy on this machine does not ask: it runs allowlisted commands and refuses the rest." };
  if (!gateway) return { ...base, via: "cli", asks: false, reason: "The OpenClaw gateway is not running on this machine, so it cannot ask here; a command its policy holds back is refused." };
  return { ...base, via: "acp", asks: true, reason: "OpenClaw asks you here before a command its exec policy does not allow by itself." };
}

const CAP_TTL_MS = 5 * 60_000;
let capsCache: { at: number; value: Record<WidgetId, WidgetCap> } | null = null;
let capsRefresh: Promise<Record<WidgetId, WidgetCap>> | null = null;

/** Last known capabilities, without touching the machine (for every poll). */
export function cachedWidgetCaps(): Record<WidgetId, WidgetCap> | null {
  return capsCache?.value ?? null;
}

export async function widgetCapabilities(force = false): Promise<Record<WidgetId, WidgetCap>> {
  if (!force && capsCache && Date.now() - capsCache.at < CAP_TTL_MS) return capsCache.value;
  if (capsRefresh) return capsRefresh;
  capsRefresh = (async () => {
    const value: Record<WidgetId, WidgetCap> = { hermes: undefined as unknown as WidgetCap, openclaw: undefined as unknown as WidgetCap };
    for (const id of ["hermes", "openclaw"] as WidgetId[]) {
      try { value[id] = await detect(id); } catch (e) { value[id] = { id, installed: true, version: null, via: "cli", asks: false, unchecked: false, reason: `Could not read ${WIDGET_LABEL[id]} on this machine: ${String((e as Error)?.message ?? e).slice(0, 160)}` }; }
    }
    capsCache = { at: Date.now(), value };
    capsRefresh = null;
    return value;
  })();
  return capsRefresh;
}

/** Refresh in the background (after an install or update, and from time to time). Never throws. */
export function refreshWidgetCaps(): void {
  widgetCapabilities(true).catch(() => {});
}

// -- one turn --

export interface WidgetGate { task: string; relay: string; auth: Record<string, string> }

export interface WidgetTurnOpts {
  id: WidgetId;
  cwd: string;
  prompt: string;
  /** Session of the previous turn, when there was one. */
  sessionId?: string;
  model?: string;
  approvals: "ask" | "machine" | "all";
  /** The relay task to ask through. Required under "ask". */
  gate: WidgetGate | null;
  timeoutMs?: number;
}

export interface WidgetTurn { answer: string; error?: string; sessionId?: string }

/** The option id an answer refers to; "always" falls back to a single allow when the agent has no "always". */
export function optionFor(buttons: { approve?: string; always?: string; deny?: string }, choice: "approve" | "always" | "deny"): string | null {
  if (choice === "deny") return buttons.deny ?? null;
  if (choice === "always") return buttons.always ?? buttons.approve ?? null;
  return buttons.approve ?? buttons.always ?? null;
}

/** Our three buttons that this request does not offer (the app greys them out). */
export function unavailableButtons(options: AcpOption[]): string[] {
  const b = mapButtons(options);
  return OPTIONS.filter((_, i) => !b[(["approve", "always", "deny"] as const)[i]]);
}

function acpEnv(id: WidgetId, approvals: WidgetTurnOpts["approvals"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: "dumb" };
  // Suprema "all": Hermes must not raise its prompt at all (OpenClaw has no switch; the bridge answers instead).
  if (id === "hermes" && approvals === "all") env.HERMES_YOLO_MODE = "1";
  return env;
}

async function acpTurn(o: WidgetTurnOpts, cap: WidgetCap, command: string, args: string[]): Promise<WidgetTurn> {
  let text = "";
  let sessionId = o.sessionId;
  let viaLine = "new session";
  const askOnce = o.gate ? createAsk({ relayUrl: o.gate.relay, taskId: o.gate.task, headers: o.gate.auth, log }) : null;

  const { client } = await startAcp(command, args, {
    cwd: o.cwd,
    env: acpEnv(o.id, o.approvals),
    log,
    handlers: {
      onText: (chunk) => { text += chunk; },
      onEvent: (name, info) => { if (name !== "session_info_update") log(`${name}: ${info}`); },
      onPermission: async (ask: AcpPermissionAsk) => {
        const buttons = mapButtons(ask.options);
        if (o.approvals === "all") {
          // Run without asking: one allow per request, never a permanent change of the agent's own allowlist.
          const id = buttons.approve ?? ask.options.find((x) => buttonOf(x) === "approve")?.optionId ?? null;
          log(`allowed without asking: ${ask.title}`);
          return id;
        }
        if (!askOnce) {
          // "machine" without a relay task: nobody can answer, so the step is refused.
          log(`refused (nobody to ask): ${ask.title}`);
          return buttons.deny ?? null;
        }
        const unavailable = unavailableButtons(ask.options);
        let choice: "approve" | "always" | "deny" | "timeout";
        try {
          choice = await askOnce(`Allow ${ask.title}?\n${ask.detail}`, unavailable.length ? { unavailable } : undefined);
        } catch (e) {
          log(String((e as Error)?.message ?? e).slice(0, 200));
          choice = "deny";
        }
        if (choice === "timeout") { log(`no answer in time: ${ask.title}`); return buttons.deny ?? null; }
        const optionId = optionFor(buttons, choice);
        log(`${choice} -> ${optionId ?? "nothing offered"}: ${ask.title}`);
        return optionId ?? buttons.deny ?? null;
      },
    },
  });

  try {
    if (sessionId) {
      try {
        const r = await client.request("session/resume", { sessionId, cwd: o.cwd }, 60_000);
        if (r?.sessionId) sessionId = r.sessionId;
        viaLine = `resumed ${sessionId}`;
      } catch (e) {
        log(`could not resume ${sessionId}: ${String((e as Error)?.message ?? e).slice(0, 160)} - starting a new session`);
        sessionId = undefined;
      }
    }
    if (!sessionId) {
      const r = await client.request("session/new", { cwd: o.cwd, mcpServers: [] }, 180_000);
      sessionId = String(r?.sessionId ?? "");
      if (!sessionId) throw new Error("the agent opened no session");
    }
    log(`${WIDGET_LABEL[o.id]} via ACP (${viaLine})`);
    const res = await Promise.race([
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: o.prompt }] }, o.timeoutMs ?? 600_000),
      client.exited.then(({ code, signal }) => { throw new Error(`the agent ${signal ? `was killed (${signal})` : `exited with code ${code}`} before it answered`); }),
    ]);
    const stop = String(res?.stopReason ?? "");
    const answer = text.trim();
    if (stop === "cancelled") return { answer, error: "The agent stopped before it finished.", sessionId };
    if (stop === "max_tokens") return { answer, error: "The agent hit its output limit before it finished.", sessionId };
    if (!answer) return { answer: "", error: `The agent ended its turn (${stop || "no reason given"}) without a reply.`, sessionId };
    return { answer, sessionId };
  } finally {
    await client.stop();
  }
}

/** OpenClaw without a gateway: one embedded turn, resumable by its session id. */
async function openclawExecTurn(o: WidgetTurnOpts, bin: string): Promise<WidgetTurn> {
  const args = ["agent", "exec", "--json", ...(o.sessionId ? ["--session-id", o.sessionId] : []), ...(o.model ? ["--model", o.model] : []), o.prompt];
  try {
    const { stdout } = await run(bin, args, { cwd: o.cwd, timeout: o.timeoutMs ?? 600_000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, TERM: "dumb" } });
    return openclawEnvelope(stdout, o.sessionId);
  } catch (e: any) {
    if (o.sessionId && /session/i.test(String(e?.stderr ?? ""))) {
      log(`session ${o.sessionId} not accepted - starting a new one`);
      return openclawExecTurn({ ...o, sessionId: undefined }, bin);
    }
    if (typeof e?.stdout === "string" && e.stdout.trim().includes("\"ok\"")) return openclawEnvelope(e.stdout, o.sessionId);
    return { answer: String(e?.stdout ?? "").trim().slice(0, 2000), error: `OpenClaw failed. ${String(e?.stderr ?? e?.message ?? "").trim().slice(-300)}`, sessionId: o.sessionId };
  }
}

/** `openclaw agent exec --json` prints one JSON object: { ok, status, final, payloads, sessionId, error }. */
export function openclawEnvelope(stdout: string, prevSessionId?: string): WidgetTurn {
  let j: any;
  try { j = JSON.parse(stdout.slice(stdout.indexOf("{"))); } catch {
    const plain = stdout.trim();
    return plain ? { answer: plain.slice(0, 4000), sessionId: prevSessionId } : { answer: "", error: "OpenClaw printed nothing.", sessionId: prevSessionId };
  }
  const sessionId = typeof j?.sessionId === "string" && j.sessionId ? j.sessionId : prevSessionId;
  const final = typeof j?.final === "string" ? j.final.trim() : "";
  if (!j || j.ok === false || (j.status && j.status !== "ok")) {
    return { answer: final, error: `OpenClaw did not finish (${String(j?.status ?? "error")}): ${String(j?.error?.message ?? "no detail").slice(0, 300)}`, sessionId };
  }
  return { answer: final || "(no answer)", sessionId };
}

export async function runWidgetTurn(o: WidgetTurnOpts): Promise<WidgetTurn> {
  const caps = await widgetCapabilities();
  const cap = caps[o.id];
  const name = WIDGET_LABEL[o.id];
  if (!cap.installed) return { answer: "", error: `${name} is not installed on this machine. Install it from the Widgets page.` };
  if (o.approvals === "ask" && cap.unchecked) {
    const fix = o.id === "hermes"
      ? "Turn them on there with `hermes config set approvals.mode smart`, or choose Machine settings in the app."
      : "Set a policy that asks there with `openclaw exec-policy preset cautious`, or choose Machine settings in the app.";
    return { answer: "", error: `${name} on this machine runs commands without asking anyone, and your Approvals setting is Ask, so the message was not run. ${fix}` };
  }
  const bin = widgetBin(o.id)!;
  if (o.approvals === "ask" && !o.gate) return { answer: "", error: "Approvals could not be set up, so the message was not run (this bridge has no relay task to ask through)." };

  if (cap.via === "acp") {
    try {
      return await acpTurn(o, cap, bin, o.id === "hermes" ? ["acp"] : ["acp"]);
    } catch (e: any) {
      const m = String(e?.message ?? e).slice(0, 300);
      log(`ACP turn failed: ${m}`);
      // A gateway that stopped, an add-on that broke: the command line still answers (without asking).
      if (o.approvals === "ask") return { answer: "", error: `${name} could not be reached through its question channel, so the message was not run: ${m}` };
      refreshWidgetCaps();
    }
  }
  if (o.id === "hermes") {
    const args = ["-z", o.prompt, ...(o.model ? ["-m", o.model] : []), ...(o.approvals === "all" ? ["--yolo"] : [])];
    try {
      const { stdout } = await run(bin, args, { cwd: o.cwd, timeout: o.timeoutMs ?? 600_000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, TERM: "dumb" } });
      const answer = stdout.trim();
      return answer ? { answer: answer.slice(0, 20_000) } : { answer: "", error: "Hermes printed nothing. Run `hermes setup` on this machine to check its model." };
    } catch (e: any) {
      return { answer: String(e?.stdout ?? "").trim().slice(0, 2000), error: `Hermes failed. ${String(e?.stderr ?? e?.message ?? "").trim().slice(-300)}` };
    }
  }
  return openclawExecTurn(o, bin);
}
