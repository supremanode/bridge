/**
 * Interactive agent sessions — persistent conversations with claude-code.
 *
 * Replaces the one-shot task model with WhatsApp-style continuity. Each
 * conversation gets a claude session_id; subsequent messages use --resume so
 * the agent remembers the whole thread.
 *
 * Why not attach to a running TUI? A live pi/claude session's stdin is bound
 * to a pseudo-terminal owned by the terminal emulator — writing to it from
 * outside scrambles the TUI. Claude's --resume gives us continuity WITHOUT
 * needing to attach to the live process: same agent, same cwd, full memory,
 * separate conversation thread.
 *
 * Storage: in-memory Map (conversationId → session state). Survives bridge
 * restarts via claude's own session store (the session_id is durable; we just
 * need to remember it. ponytail: persist conversationId↔sessionId to a file
 * so it survives bridge restart).
 */
import { effectiveApprovals, claudeApprovalArgs, codexApprovalArgs, seatbeltActive } from "./approvals.js";
import { parseGuarded } from "../gate.mjs";
import { withModel } from "../model.mjs";
import { codexFailure, parseCodexJson } from "./codexReply.js";
import { claudeMcpConfig, codexMcp, type LocalMcpRef, type McpServerRef } from "./mcpMerge.js";
import { runWidgetTurn, type WidgetGate, type WidgetTurn } from "./widgetAgent.js";
import type { WidgetId } from "./widgets.js";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
// Broker delivery is the LIVE path: when a pi session is running interactively
// with the suprema-bridge-endpoint extension installed, the web app's message is injected
// straight into that process as the user's own message (instant + no box). Falls
// back to headless `pi -p --session` resume when the live session isn't
// broker-reachable (extension absent, or `-p` headless run). Both paths produce
// clean output; broker is faster + updates the running session live.
import { sendViaBroker, listBrokerSessions } from "./brokerClient.js";
import { findSessionMeta, waitForReply } from "./historyLoader.js";

const run = promisify(execFile);

// Run `pi -p` and resolve on the child's `exit` event with the collected stdout —
// NOT on `close` (stdio pipe closed). pi -p spawns worker processes that inherit
// the stdout pipe and keep it open AFTER pi exits; `promisify(execFile)` waits
// for `close`, which never fires while a grandchild holds the pipe → the promise
// hangs forever → the bridge never posts the answer → "Agent timed out".
// Resolving on `exit` + collecting chunks ourselves is immune to that.
// `detached` + process-group kill on cleanup ensures no worker outlives the turn.
function runHeadless(cmd: string, args: string[], opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string; code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    let child: ChildProcess | null = null;
    let stdout = "", stderr = "";
    const timer = setTimeout(() => {
      if (child?.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } }
      resolve({ stdout, stderr, code: null, signal: "SIGTERM" });
    }, opts.timeoutMs);
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"],
        detached: true, // new process group → kill(-pid) reaps workers too
      } as any);
    } catch (e: any) { clearTimeout(timer); resolve({ stdout, stderr: String(e), code: 1, signal: null }); return; }
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    // ⚠ resolve on `exit`, NOT `close` — close never fires if a grandchild holds the pipe.
    child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ stdout, stderr, code, signal }); });
    child.once("error", (err) => { clearTimeout(timer); resolve({ stdout, stderr: String(err), code: 1, signal: null }); });
  });
}

// A coding agent answering a real question reads files, greps, edits — 120s
// was too short and killed pi/claude mid-task (empty stdout → "Command failed").
// ponytail: 5min ceiling; raise via AGENT_EXEC_TIMEOUT_MS if long tasks need it.
const AGENT_TIMEOUT_MS = Number(process.env.AGENT_EXEC_TIMEOUT_MS ?? 300_000);

interface AgentConversation {
  conversationId: string;    // Suprema's conversation id
  claudeSessionId?: string;  // claude-code's session id (for --resume)
  piSessionId?: string;      // pi's session UUID (for --session-id)
  sessionId?: string;        // scanned named session UUID (resumable — supersedes the above)
  sessionName?: string;      // display name — for broker delivery to the LIVE process
  pid?: number;              // live process pid — lets the broker resolve display→registered name
  runtime?: string;          // "claude-code" | "pi" | "codex" — which CLI to dispatch to
  cwd: string;               // working directory
  createdAt: string;
  lastActivity: string;
  busy: boolean;             // true while a turn is executing
}

const SESSIONS_PATH = process.env.AGENT_SESSIONS_PATH || path.join(os.homedir(), ".suprema", "agent-sessions.json");
let conversations = new Map<string, AgentConversation>();

// Load persisted conversation→session mapping on boot.
function loadConversations(): void {
  try {
    if (existsSync(SESSIONS_PATH)) {
      const data = JSON.parse(readFileSync(SESSIONS_PATH, "utf8"));
      for (const [id, conv] of Object.entries(data)) {
        conversations.set(id, conv as AgentConversation);
      }
    }
  } catch { /* corrupt — start fresh */ }
}

function persistConversations(): void {
  try {
    const dir = path.dirname(SESSIONS_PATH);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const obj: Record<string, AgentConversation> = {};
    for (const [id, conv] of conversations) obj[id] = conv;
    writeFileSync(SESSIONS_PATH, JSON.stringify(obj, null, 2), "utf8");
  } catch { /* best-effort */ }
}

loadConversations();

export interface AgentReply {
  answer: string;
  sessionId?: string;     // claude's session id (captured for --resume)
  usage?: { inputTokens: number; outputTokens: number };
  error?: string;
  filesChanged?: Array<{ path: string; additions: number; deletions: number; diff: string }>;
  question?: { question: string; options: string[]; allowCustom?: boolean }; // agent asked — render as tappable buttons
}

/**
 * Send a message to an agent conversation. First message spawns claude;
 * subsequent messages resume the same session.
 */
export async function sendToAgent(opts: {
  conversationId: string;
  message: string;
  cwd?: string;
  model?: string;
  harness?: string;          // "claude-code" | "pi" | "codex" | "hermes" | "openclaw"
  sessionId?: string;        // scanned named session UUID — resume directly into it
  sessionName?: string;      // display name — used for broker delivery to the LIVE process
  mcpServers?: McpServerRef[]; // v4 T36: the task's tool servers (MCP), each behind its task token
  mcpLocal?: LocalMcpRef[]; // v4 T38: the tool servers that run on this machine
  pid?: number;              // live process pid — helps broker resolve display→registered name
  taskId?: string;           // v3.36 relay task id — enables the approve/deny permission MCP (claude)
  relayUrl?: string;         // v3.36 the bridge's effective relay (may come from --relay, not env)
  authHeaders?: Record<string, string>; // v3.36 the bridge's own relay auth (cap token + x-bridge-id) for the gate
  approvals?: string;        // user's approval mode from the relay: ask | machine | all
  guarded?: unknown;         // v4 X03: the task's guarded-actions list from the relay (a bridge older than 0.0.18 never sent one)
}): Promise<AgentReply> {
  const cwd = opts.cwd || process.cwd();
  let conv = conversations.get(opts.conversationId);

  // Create the conversation if new.
  if (!conv) {
    conv = {
      conversationId: opts.conversationId,
      cwd,
      runtime: opts.harness || "claude-code",
      sessionId: opts.sessionId, // sticky — first message locks the target session
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      busy: false,
    };
    conversations.set(opts.conversationId, conv);
  }
  // ponytail: runtime + sessionId + sessionName are sticky — first message locks the target.
  if (!conv.runtime) conv.runtime = opts.harness || "claude-code";
  if (!conv.sessionId && opts.sessionId) conv.sessionId = opts.sessionId;
  if (!conv.sessionName && opts.sessionName) conv.sessionName = opts.sessionName;
  if (opts.pid) conv.pid = opts.pid; // refresh each turn — the live pid can change on restart

  conv.busy = true;
  conv.lastActivity = new Date().toISOString();
  persistConversations();

  // Auto mode (default): for pi sessions, try the live broker delivery FIRST —
  // instant + the running session shows the message + reply. Only fall back to
  // headless resume if the live session isn't broker-reachable (the suprema-bridge-endpoint
  // extension isn't installed, or this is a `-p` run with no live process). Both
  // paths yield clean stderr/stdout; broker wins on speed + live-visibility.
  if (conv.runtime === "pi") {
    // Approvals "Ask": every tool call that changes something is asked about in
    // the app. Needs the relay task to ask through, like Claude Code's gate.
    if (effectiveApprovals(opts.approvals) === "ask") {
      const gate = opts.taskId && opts.relayUrl && opts.authHeaders ? { task: opts.taskId, relay: opts.relayUrl, auth: opts.authHeaders } : null;
      if (!gate) {
        conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations();
        return { answer: "", error: "Approvals could not be set up, so the task was not run (this bridge has no relay task to ask through)." };
      }
      return sendToPiGated(conv, opts, gate);
    }
    // undefined = "not delivered, try headless"; a reply object (even with an
    // error) = "delivered — do NOT also run headless" (would double-execute
    // the message against the same live session / JSONL).
    const brokerReply = await sendToPiBroker(conv, opts).catch(() => undefined);
    if (brokerReply) { conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations(); return brokerReply; }
    return sendToPi(conv, opts);
  }
  if (conv.runtime === "codex") return sendToCodex(conv, opts);
  if (conv.runtime === "hermes" || conv.runtime === "openclaw") return sendToWidget(conv, opts);
  return sendToClaude(conv, opts);
}

// v3.36: write the one-shot mcp-config for the permission gate server.
// v4 T36: the task's tool servers join it, each behind a task token that ends
// with the task. File lives in os.tmpdir; name includes the task id. Removed
// after the run.
// v4 X03: `seatbelt` (Allow everything with a list) adds the list and lets the
// gate allow every call the list does not cover.
function writeMcpConfig(taskId: string, relayUrl: string, authHeaders: Record<string, string>, servers: McpServerRef[] = [], gate = true, local: LocalMcpRef[] = [], seatbelt: { guarded: unknown } | null = null): string {
  const self = fileURLToPath(new URL("../permission-mcp.mjs", import.meta.url));
  const gateArgs = seatbelt ? ["--guarded", JSON.stringify(seatbelt.guarded ?? { actions: [] }), "--auto-allow"] : [];
  const gateServer = gate ? {
    command: process.execPath,
    args: [self, "--relay", relayUrl, "--task", taskId, ...gateArgs],
    // the relay gates on the claiming bridge's identity → reuse its cap token
    env: { SUPREMA_AUTH_HEADERS: JSON.stringify(authHeaders) },
  } : null;
  const cfg = claudeMcpConfig(gateServer, servers, local);
  const p = path.join(os.tmpdir(), `suprema-mcp-${taskId}.json`);
  writeFileSync(p, JSON.stringify(cfg), { mode: 0o600 }); // holds the cap token
  return p;
}

/** Pi: deliver to the LIVE process via the broker (instant, full memory) if we know
 *  the session name. Fall back to `pi -p --session` cold-resume only if the broker
 *  can't deliver — e.g. the process died or broker.sock is absent. */
/** pi's headless `-p` stdout is the agent's reply plus runtime noise: worker
 *  cleanup ("[runner] …"), passive extension logs ("[pi-network] …"), and a
 *  trailing status footer the user's setup appends ("---\n_…Quota…_", which is
 *  instructed content that survives even --no-extensions). Strip all of it so
 *  Suprema shows the answer exactly as a natural local pi session would. */
function cleanPiReply(raw: string): string {
  let text = raw
    .split("\n")
    .filter((l) => !/^\s*\[(runner|pi-[\w-]+)\]/.test(l))
    .join("\n")
    .trim();
  // Trailing "---" divider + an underscore-wrapped one-liner (the status footer).
  text = text.replace(/\n+\s*-{3,}\s*\n+_[^\n]*_\s*$/, "").trim();
  return text;
}

// Broker (live) delivery for pi sessions: if the live pi process is registered
// on the broker (suprema-bridge-endpoint extension loaded in it), `send` the plain text
// to it — the extension calls `pi.sendUserMessage`, so the message appears in the
// running session exactly as if you typed it (no box, no mesh footer) and the
// agent turns immediately. The reply is written to the session JSONL by pi → we
// watch+read it via waitForReply. Returns `undefined` when the broker can't
// deliver / session isn't live — that's the ONLY "try headless instead" signal.
// Once `sendViaBroker` reports delivered:true, we always return a reply object
// (answer, question, or error) — never undefined — so the caller can't also run
// headless and double-execute the message against the same live session.
async function sendToPiBroker(conv: AgentConversation, opts: { message: string; model?: string }, gate?: PiGate): Promise<AgentReply | undefined> {
  if (!conv.sessionName) return undefined;
  // Is the target session's suprema-bridge-endpoint receiver currently live on the
  // broker? Matched by the `#suprema-bridge-endpoint`-suffixed name ONLY — the
  // pi-network extension registers the SAME bare session name under the SAME
  // pid (both run in the same pi process), so an unsuffixed name or pid match
  // would be ambiguous between the two extensions' entries. See brokerClient's
  // sendToSession for the full rationale.
  const state = await piReceiver(conv.sessionName);
  // Under "ask" an older live receiver cannot gate, so it does not get the message.
  if (state === "none" || (gate && state === "old")) return undefined;

  const sentAt = Date.now();
  let delivered = false;
  // Block S04: a window whose add-on says it can switch models is told which model the conversation uses (a model line
  // in front of the text). An older add-on would show that line to pi, so it never gets one.
  const wire = gate ? turnMessage(opts.message, gate) : opts.message;
  const body = opts.model && (await piCanSwitchModel(conv.sessionName)) ? withModel(wire, opts.model) : wire;
  try { delivered = await sendViaBroker(conv.sessionName!, body); }
  catch { return undefined; }
  if (!delivered) return undefined;

  // Delivered — the live session now has the message and the agent is turning
  // on it. From here we must NOT let the caller fall back to headless: a second
  // `pi -p --session` resume would run the same message twice and race the
  // live process writing the same JSONL. A timeout past this point is a real
  // error, not a "try headless instead" signal.
  try {
    const reply = await waitForReply(conv.sessionName!, sentAt, AGENT_TIMEOUT_MS, execCwdForConv(conv), opts.message);
    if (reply.answer) return { answer: reply.answer.text, sessionId: conv.sessionId || conv.piSessionId, usage: undefined, question: reply.question };
    if (reply.question) return { answer: "", question: reply.question, sessionId: conv.sessionId || conv.piSessionId };
    return { answer: "", error: "delivered but no reply before timeout", sessionId: conv.sessionId || conv.piSessionId };
  } catch (e: any) {
    return { answer: "", error: e?.message?.slice(0, 200) || "delivered but reply wait failed", sessionId: conv.sessionId || conv.piSessionId };
  }
}

// Resolve the exec cwd for a conversation (the live session's project dir),
// so waitForReply narrows to the right JSONL. Mirrors sendToPi's resolver.
function execCwdForConv(conv: AgentConversation): string | undefined {
  return conv.cwd && conv.cwd !== process.cwd() ? conv.cwd : undefined;
}

// ── pi under Approvals "Ask" ────────────────────────────────────────────────────
interface PiGate { task: string; relay: string; auth: Record<string, string> }
const DIRECT_SUFFIX = "#suprema-bridge-endpoint";
const GATE_SUFFIX = "#suprema-gate"; // registered by the add-on when it can gate a turn
const TURN_PREFIX = "__SUPREMA_TURN__"; // same string as in extension/suprema-bridge-endpoint
const GATE_EXT_DIR = fileURLToPath(new URL("../extension/suprema-approvals", import.meta.url));

/** What the live pi receiver of a session can do: nothing, deliver only, or deliver with approvals. */
async function piReceiver(sessionName?: string): Promise<"none" | "old" | "gate"> {
  if (!sessionName) return "none";
  let list: Array<{ name?: string }> = [];
  try { list = await listBrokerSessions(); } catch { return "none"; }
  const names = new Set(list.map((s) => String(s.name || "").toLowerCase()));
  if (!names.has(`${sessionName}${DIRECT_SUFFIX}`.toLowerCase())) return "none";
  return names.has(`${sessionName}${GATE_SUFFIX}`.toLowerCase()) ? "gate" : "old";
}

/** Block S04: true when the live window's add-on registered with the "model" capability. */
async function piCanSwitchModel(sessionName?: string): Promise<boolean> {
  if (!sessionName) return false;
  try {
    const want = `${sessionName}${DIRECT_SUFFIX}`.toLowerCase();
    return (await listBrokerSessions()).some((s) => String(s.name || "").toLowerCase() === want && Array.isArray((s as { caps?: unknown }).caps) && ((s as { caps?: string[] }).caps ?? []).includes("model"));
  } catch { return false; }
}

/** A message the live add-on arms the gate for, carrying the user's text. */
function turnMessage(text: string, gate: PiGate): string {
  return `${TURN_PREFIX} ${JSON.stringify({ text, gate })}`;
}

/** pi's environment: the gate variables exist only for a gated turn. */
function piEnv(gate?: PiGate): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: "dumb" };
  delete env.SUPREMA_GATE_TASK; delete env.SUPREMA_GATE_RELAY; delete env.SUPREMA_GATE_AUTH;
  if (gate) { env.SUPREMA_GATE_TASK = gate.task; env.SUPREMA_GATE_RELAY = gate.relay; env.SUPREMA_GATE_AUTH = JSON.stringify(gate.auth); }
  return env;
}

/** Drop a conversation the bridge made for a single task (there is nothing to resume). */
export function forgetConversation(conversationId: string): void { conversations.delete(conversationId); persistConversations(); }

/**
 * pi with Approvals "Ask". A live pi window that runs the current add-on gets
 * the message with the gate armed inside it. One with an older add-on is left
 * alone: it cannot ask, and running headless next to a session it is writing
 * would race the session file. No live window -> headless with the gate.
 */
async function sendToPiGated(conv: AgentConversation, opts: { message: string; model?: string }, gate: PiGate): Promise<AgentReply> {
  const state = await piReceiver(conv.sessionName);
  const idle = () => { conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations(); };
  if (state === "old") {
    idle();
    return { answer: "", sessionId: conv.sessionId || conv.piSessionId, error: "The pi window open for this session runs an older Suprema add-on, so it cannot ask for approval here. Restart that pi session (or run the Suprema installer on the machine again), then send the message again." };
  }
  if (state === "gate") {
    const reply = await sendToPiBroker(conv, opts, gate).catch(() => undefined);
    if (reply) { idle(); return reply; } // delivered: never also run it headless
  }
  return sendToPi(conv, opts, gate);
}

async function sendToPi(conv: AgentConversation, opts: { message: string; model?: string }, gate?: PiGate): Promise<AgentReply> {
  // Standalone headless resume — NO pi-network broker. The bridge runs pi's own
  // `-p --session <id>`, so the reply comes straight off stdout: clean (no From:/
  // border/network_comm framing) AND we never miss a tool-call reply (the broker
  // path did → "Agent timed out"). The resumed session carries full agent memory.

  // Resolve the target UUID + project cwd if missing. The web often sends a
  // "remote peer" entry (agent file with no pid → /proc can't enrich it), so
  // sessionId + cwd arrive empty. We must (a) resume the RIGHT session (by name
  // → id from the warmed JSONL index) and (b) run pi from the session's OWN
  // project dir, or pi prompts "Fork this session into current directory?"
  // interactively → hangs headless mode → 2-min timeout.
  let execCwd = conv.cwd;
  if (!conv.sessionId && !conv.piSessionId && conv.sessionName) {
    const meta = await findSessionMeta(conv.sessionName, conv.cwd).catch(() => undefined);
    if (meta?.id) {
      conv.sessionId = meta.id!;
      if (meta.cwd && (!execCwd || execCwd === process.cwd())) execCwd = meta.cwd;
      persistConversations();
    }
  } else if (!execCwd || execCwd === process.cwd()) {
    const meta = await findSessionMeta(conv.sessionName || "", conv.cwd).catch(() => undefined);
    if (meta?.cwd) execCwd = meta.cwd;
  }

  // Still no UUID → start a new session (first message to an unnamed conv).
  if (!conv.sessionId && !conv.piSessionId) {
    conv.piSessionId = randomUUID();
    persistConversations();
  }
  const targetSession = conv.sessionId || conv.piSessionId!;
  try {
    // --session resumes an existing session file; --session-id creates one if missing.
    const flag = conv.sessionId ? "--session" : "--session-id";
    // Under "ask" the turn runs with the Suprema gate extension loaded.
    const gateArgs = gate ? ["-e", GATE_EXT_DIR] : [];
    const piArgs = process.env.SUPREMA_AGENT_EXTENSIONS === "1" ? gateArgs : ["--no-extensions", ...gateArgs];
    const args = ["-p", ...piArgs, flag, targetSession, opts.message];
    // runHeadless resolves on the child EXIT event (not `close`) — pi's spawned
    // workers keep the stdout pipe open after pi exits, which would hang
    // promisify(execFile) forever. A waiting timeout was the "Agent timed out".
    const { stdout, stderr, code, signal } = await runHeadless("pi", args, {
      cwd: execCwd || process.cwd(), timeoutMs: AGENT_TIMEOUT_MS, env: piEnv(gate),
    });
    const answer = cleanPiReply(stdout);
    if (!answer && (code !== 0 && code !== null)) return { answer: "", error: (stderr || `pi exited ${code ?? signal}`).slice(0, 300) || "pi execution failed", sessionId: conv.sessionId || conv.piSessionId };
    return { answer: answer || "(no output)", sessionId: conv.sessionId || conv.piSessionId };
  } catch (e: any) {
    const out = cleanPiReply(e.stdout || "");
    if (out) return { answer: out, error: e.stderr?.slice(0, 200), sessionId: conv.sessionId || conv.piSessionId };
    return { answer: "", error: e.message?.slice(0, 300) || "pi execution failed" };
  } finally {
    conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations();
  }
}

// Claude Code: headless `--print` + `--resume <sessionId>` if scanned, else new.
// Uses runHeadless (resolve on exit) — claude spawns plugin subprocesses that
// inherit the stdout pipe and keep it open after claude exits; promisify(execFile)
// waits on `close` → hangs forever → "Agent timed out" (the same bug pi had).
async function sendToClaude(conv: AgentConversation, opts: { message: string; model?: string; taskId?: string; relayUrl?: string; authHeaders?: Record<string, string>; mcpServers?: McpServerRef[]; mcpLocal?: LocalMcpRef[]; approvals?: string; guarded?: unknown }): Promise<AgentReply> {
  const modelArgs = opts.model ? ["--model", opts.model] : [];
  const resumeArgs = (conv.sessionId || conv.claudeSessionId) ? ["--resume", conv.sessionId || conv.claudeSessionId!] : [];
  // v3.36: permission gates — when we know the relay task, wire the permission
  // MCP so tool calls the user hasn't allow-listed park as tappable questions
  // in the app instead of being silently auto-approved/denied.
  // The user chooses the mode in the app (Settings, Approvals).
  const mode = effectiveApprovals(opts.approvals);
  // v4 X03: "Allow everything" for a user whose guarded-actions list covers shell
  // commands runs with the gate instead of the skip flag; the gate asks for those
  // calls and allows everything else at once. The seatbelt never keeps a session
  // from starting: without its gate the task runs in ask mode.
  const seatbelt = seatbeltActive(mode, opts.guarded);
  const servers = opts.mcpServers ?? [];
  const local = opts.mcpLocal ?? []; // v4 T38: the machine's own servers
  const gate = mode === "ask" || seatbelt;
  const noGate = (e?: unknown) => {
    conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations();
    return { answer: "", error: e ? `Approvals could not be set up, so the task was not run (${String((e as Error)?.message ?? e).slice(0, 160)}). To run without them, change Approvals in Settings.` : "Approvals could not be set up, so the task was not run (this bridge has no relay task to ask through)." };
  };
  let mcpCfgPath: string | null = null;
  if ((gate || servers.length > 0 || local.length > 0) && opts.taskId && opts.relayUrl && opts.authHeaders) {
    try {
      mcpCfgPath = writeMcpConfig(opts.taskId, opts.relayUrl, opts.authHeaders, servers, gate, local, seatbelt ? { guarded: parseGuarded(opts.guarded) } : null);
    } catch (e: any) {
      // Fail closed: without the approval gate the task does not run.
      if (!seatbelt) return noGate(e);
      console.error(`  [approvals] the guarded-actions gate could not be set up (${String(e?.message ?? e).slice(0, 160)}); running in ask mode instead`);
      try { mcpCfgPath = writeMcpConfig(opts.taskId, opts.relayUrl, opts.authHeaders, servers, true, local); }
      catch (e2: any) { return noGate(e2); }
    }
  }
  if (seatbelt && !mcpCfgPath) return noGate(); // nowhere to ask from: the same as ask mode, never the skip flag
  const permArgs = seatbelt ? claudeApprovalArgs("ask", mcpCfgPath) : claudeApprovalArgs(mode, mcpCfgPath);
  // v4 T36: with tool servers the config is read in every mode.
  const mcpArgs = servers.length > 0 && mcpCfgPath && !permArgs.includes("--mcp-config") ? ["--mcp-config", mcpCfgPath] : [];
  // "--verbose" is required by Claude Code whenever --print is combined with
  // --output-format stream-json ("stream-json requires --verbose"); older
  // versions accept the flag too, so it is always passed.
  const runOnce = (extra: string[]) =>
    runHeadless("claude", ["--print", "--output-format", "stream-json", "--verbose", ...extra, ...resumeArgs, ...modelArgs, opts.message], {
      cwd: conv.cwd || process.cwd(), timeoutMs: AGENT_TIMEOUT_MS, env: { ...process.env, TERM: "dumb" },
    });
  try {
    const { stdout, stderr, code } = await runOnce([...permArgs, ...mcpArgs]);
    if (code !== 0 && !stdout.trim()) {
      // Never retry without the gate: an old Claude Code is an error, not a
      // reason to run unapproved.
      const noGate = mcpCfgPath !== null && /permission-prompt-tool|mcp-config|unknown option|unrecognized/i.test(stderr);
      return { answer: "", error: noGate ? "This Claude Code version does not support approvals, so the task was not run. Update Claude Code on this machine, or change Approvals in Settings." : (stderr.trim().slice(0, 300) || "claude execution failed") };
    }
    const parsed = parseStreamJson(stdout);
    if (parsed.sessionId && !conv.claudeSessionId) { conv.claudeSessionId = parsed.sessionId; persistConversations(); }
    return { answer: parsed.answer || stdout.trim(), sessionId: parsed.sessionId, usage: parsed.usage, filesChanged: parsed.filesChanged };
  } catch (e: any) {
    const out = (e.stdout || "").trim();
    if (out) { const parsed = parseStreamJson(out); if (parsed.sessionId && !conv.claudeSessionId) { conv.claudeSessionId = parsed.sessionId; persistConversations(); } return { answer: parsed.answer || out.trim(), error: e.stderr?.slice(0, 200), usage: parsed.usage }; }
    return { answer: "", error: e.message?.slice(0, 300) || "claude execution failed" };
  } finally { if (mcpCfgPath) { try { rmSync(mcpCfgPath); } catch {} } if (conv) { conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations(); } }
}

/** Codex: headless. The `codex` CLI resume flag is `--resume <id>`; format mirrors
 *  claude. If `codex` isn't installed, runHeadless fails fast (ENOENT) → a clear
 *  error instead of a hang. */
/**
 * Hermes and OpenClaw (Widgets page). The agent keeps a session when its ACP
 * server is available on the machine, so a typed question can be answered with
 * the next message; permission requests reach the app like the other gates.
 * widgetAgent.ts decides per machine what the agent can do and refuses a run
 * that the user's "ask" setting cannot guarantee.
 */
async function sendToWidget(conv: AgentConversation, opts: {
  message: string; model?: string; taskId?: string; relayUrl?: string; authHeaders?: Record<string, string>; approvals?: string;
}): Promise<AgentReply> {
  const mode = effectiveApprovals(opts.approvals);
  const gate: WidgetGate | null = opts.taskId && opts.relayUrl && opts.authHeaders ? { task: opts.taskId, relay: opts.relayUrl, auth: opts.authHeaders } : null;
  const done = (answer: string, error: string | undefined, sessionId?: string): AgentReply => {
    if (sessionId) conv.sessionId = sessionId;
    conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations();
    return { answer, error, sessionId };
  };
  if (mode === "ask" && !gate) return done("", "Approvals could not be set up, so the message was not run (this bridge has no relay task to ask through).");
  let r: WidgetTurn;
  try {
    r = await runWidgetTurn({
      id: conv.runtime as WidgetId, cwd: conv.cwd, prompt: opts.message, sessionId: conv.sessionId,
      model: opts.model, approvals: mode, gate // also under "machine": a request the agent raises has no terminal to ask in, so it shows in the app,
    });
  } catch (e) {
    r = { answer: "", error: String((e as Error)?.message ?? e).slice(0, 400) };
  }
  return done(r.answer || "", r.error, r.sessionId);
}

async function sendToCodex(conv: AgentConversation, opts: { message: string; model?: string; approvals?: string; mcpServers?: McpServerRef[]; mcpLocal?: LocalMcpRef[] }): Promise<AgentReply> {
  const mcp = codexMcp(opts.mcpServers ?? [], opts.mcpLocal ?? []); // v4 T36: tool servers, tokens by environment variable; v4 T38: the machine's own

  const modelArgs = opts.model ? ["-m", opts.model] : [];
  const resumeArgs = (conv.sessionId) ? ["--resume", conv.sessionId] : [];
  // --skip-git-repo-check: codex refuses any folder that is not a git repo
  // ("Not inside a trusted directory") and prints nothing; folders picked in
  // the app rarely are repos.
  const args = ["exec", "--json", "--skip-git-repo-check", ...codexApprovalArgs(effectiveApprovals(opts.approvals)), ...mcp.args, ...resumeArgs, ...modelArgs, opts.message];
  try {
    const { stdout, stderr, code } = await runHeadless("codex", args, {
      cwd: conv.cwd || process.cwd(), timeoutMs: AGENT_TIMEOUT_MS, env: { ...process.env, TERM: "dumb", ...mcp.env },
    });
    const parsed = parseCodexJson(stdout);
    // codex --json has no "result" line: an empty answer is a failure, so say why
    // instead of reporting an answered task with no text.
    return { answer: parsed.answer, error: codexFailure(parsed, stderr, code), sessionId: parsed.sessionId, usage: parsed.usage };
  } catch (e: any) {
    return { answer: "", error: (e.message || "").includes("ENOENT") ? "codex CLI not installed on the bridge machine" : (e.message?.slice(0, 300) || "codex execution failed") };
  } finally { if (conv) { conv.busy = false; conv.lastActivity = new Date().toISOString(); persistConversations(); } }
}

/** Parse claude-code stream-json NDJSON → { answer, usage, sessionId, filesChanged }. */
function parseStreamJson(stdout: string): { answer: string; usage?: { inputTokens: number; outputTokens: number }; sessionId?: string; filesChanged?: any[] } {
  const lines = stdout.split("\n").filter((l) => l.trim().startsWith("{"));
  let answer = "";
  let usage: { inputTokens: number; outputTokens: number } | undefined;
  let sessionId: string | undefined;
  const filesChanged: any[] = [];

  for (const line of lines) {
    try {
      const msg = JSON.parse(line);
      // result message: { type:"result", result:"...", usage:{...}, session_id:"..." }
      if (msg.type === "result") {
        answer = msg.result || answer;
        if (msg.usage) {
          usage = {
            inputTokens: (msg.usage.input_tokens ?? 0) + (msg.usage.cache_creation_input_tokens ?? 0),
            outputTokens: msg.usage.output_tokens ?? 0,
          };
        }
        if (msg.session_id) sessionId = msg.session_id;
      }
      // tool_use with file edits (best-effort capture)
      if (msg.type === "tool_use" && msg.name === "str_replace_editor" && msg.input?.command === "create") {
        filesChanged.push({ path: msg.input.path, additions: (msg.input.file_raw || "").split("\n").length, deletions: 0, diff: "" });
      }
    } catch { /* skip unparseable */ }
  }
  return { answer, usage, sessionId, filesChanged: filesChanged.length ? filesChanged : undefined };
}

/** Get conversation state (for status: busy/idle). */
export function getConversation(conversationId: string): AgentConversation | undefined {
  return conversations.get(conversationId);
}

/** v4 Block M02: a conversation started from the app without a first message (a spawn); its first turn comes later. */
export function startConversation(o: { conversationId: string; harness: string; cwd: string }): AgentConversation {
  const existing = conversations.get(o.conversationId);
  if (existing) return existing;
  const now = new Date().toISOString();
  const conv: AgentConversation = { conversationId: o.conversationId, cwd: o.cwd, runtime: o.harness, createdAt: now, lastActivity: now, busy: false };
  conversations.set(conv.conversationId, conv);
  persistConversations();
  return conv;
}

/** List all conversations (for history loading). */
export function listConversations(): AgentConversation[] {
  return Array.from(conversations.values());
}
