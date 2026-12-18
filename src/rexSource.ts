/**
 * v4 Block I02: the agents running in Rex blocks as bridge sessions.
 *
 * Rex (Superlogical) is a terminal and multiplexer for agents. The bridge has
 * no client for its server here: it runs the `rex` command line, the way a
 * person or an agent does (`rex ls --json`, `rex block call ... program_status`,
 * `rex capture`, `rex send`, `rex send-key`), and only against the local
 * server, because Rex refuses some methods over the network.
 *
 * Reading is one half. Writing is a second, separate decision:
 * `BRIDGE_REX_SEND=1`. Without it a reply from the app is answered "Sending to
 * Rex is off on this machine", and a Stop press sends nothing.
 *
 * Rex is not installed on the machine this was built on. What its
 * documentation says and what is assumed is written down in
 * research/herdr-rex-sessions-2026-12-18.md; the assumed parts are marked here.
 */
import { execFile } from "node:child_process";
import { attachedSessionId, findSession, screenTail, type AttachedReply, type AttachedSession, type AttachedSource, type SourceState } from "./sessionSource.js";

/** What one `rex` command answered. Its exit codes (the documentation): 0 success, 1 failure or timeout, 2 invalid flags, 3 target not found, 4 server unreachable. */
export interface RexRunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type RexRun = (args: string[], timeoutMs?: number) => Promise<RexRunResult>;

/** A command that did not do what was asked, with `code` as text (`exit_3`, `no_rex`, `no_server`, `remote`). */
export class RexError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RexError";
  }
}

const RUN_TIMEOUT_MS = 10_000;
const TARGET_NOT_FOUND = 3;

/** Runs the `rex` command line the way a person does. A machine without `rex` rejects with `no_rex`. */
export function cliRunner(env: NodeJS.ProcessEnv = process.env): RexRun {
  return (args, timeoutMs = RUN_TIMEOUT_MS) => new Promise<RexRunResult>((resolve, reject) => {
    const started = Date.now();
    execFile("rex", args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(new RexError("no_rex", "the rex command is not on PATH"));
        return;
      }
      // A command killed at the timeout has no exit code of its own (a process may report anything): that is Rex's 1 (failure or timeout).
      const timedOut = !!error && error.killed || (!!error && Date.now() - started >= timeoutMs - 10);
      const code = !error ? 0 : timedOut ? 1 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** `BRIDGE_REX_SEND=1` is the only way this bridge writes to a Rex block. */
export function rexSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRIDGE_REX_SEND === "1";
}

/** The environment lets the bridge reach the local server only: `REX_SERVER` unset, or a Unix socket. */
export function localServerOnly(env: NodeJS.ProcessEnv): boolean {
  const server = env.REX_SERVER?.trim();
  return !server || server.startsWith("unix:") || server.startsWith("/");
}

/** Reads `rex whoami` (the text form of the documentation, or JSON if a version prints that): true when the endpoint is a Unix socket. */
export function overUnixSocket(whoami: string): boolean {
  const text = whoami.trim();
  if (text.startsWith("{")) {
    try {
      const endpoint = String(JSON.parse(text)?.endpoint ?? "");
      return endpoint.startsWith("unix:") || endpoint.startsWith("/");
    } catch {
      return false;
    }
  }
  return /^endpoint:\s*(unix:|\/)/m.test(text);
}

export interface RexProbe {
  /** False when there is no `rex` here, no server answers, or the server is not the local one. */
  ok: boolean;
  /** Why not, in a line for the bridge's log. */
  problem?: string;
  endpoint?: string;
}

/** Asks `rex whoami` once, before anything else is tried. */
export async function probeRex(run: RexRun): Promise<RexProbe> {
  let r: RexRunResult;
  try {
    r = await run(["whoami"]);
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) };
  }
  if (r.code !== 0) return { ok: false, problem: `rex whoami exited with ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}` };
  if (!overUnixSocket(r.stdout)) return { ok: false, problem: "the Rex server is not the local one (Rex refuses some methods over the network)" };
  return { ok: true, endpoint: r.stdout.match(/^endpoint:\s*(\S+)/m)?.[1] };
}

/** One record of `program_status`, as a program reported it to the terminal (OSC 7501). */
export interface RexRecord {
  state: string;
  kind?: string | null;
  app?: string | null;
  effective_app?: string | null;
  msg?: string | null;
}

/** A block of a session: the pane an agent runs in. */
export interface RexBlock {
  sessionId: string;
  sessionLabel: string;
  blockId: string;
  label: string | null;
  cwd: string;
}

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The blocks a session's JSON carries, when `rex ls --json` lists them there (assumed shape: `blocks`, or `windows` with `blocks`). */
export function blocksOf(session: any, sessionId: string, sessionLabel: string): RexBlock[] {
  const raw = Array.isArray(session?.blocks) ? session.blocks : Array.isArray(session?.windows) ? session.windows.flatMap((w: any) => (Array.isArray(w?.blocks) ? w.blocks : [])) : [];
  return raw.flatMap((b: any) => {
    const blockId = text(b?.block_id) ?? text(b?.id);
    if (!blockId) return [];
    return [{ sessionId, sessionLabel, blockId, label: text(b.label), cwd: text(b.cwd) ?? "" }];
  });
}

/** The sessions of `rex ls --json` (documented shape: `{ sessions: [{ session_id, label }] }`), each with the blocks the listing carries, if it does. */
export function sessionsOf(ls: string): Array<{ sessionId: string; label: string; blocks: RexBlock[] }> {
  return rowsOf(ls, "sessions").flatMap((s: any) => {
    const sessionId = text(s?.session_id) ?? text(s?.id);
    return sessionId ? [{ sessionId, label: text(s.label) ?? sessionId, blocks: blocksOf(s, sessionId, text(s.label) ?? sessionId) }] : [];
  });
}

/** The blocks of `rex window ls --json` (assumed shape: `{ windows: [{ blocks: [...] }] }`). */
export function windowBlocksOf(windows: string, sessionId: string, sessionLabel: string): RexBlock[] {
  const parsed = parse(windows);
  return blocksOf({ windows: parsed?.windows ?? parsed }, sessionId, sessionLabel);
}

/** The records of `rex block call ... program_status` (documented shape: `{ records: [...] }`). */
export function recordsOf(status: string): RexRecord[] {
  return rowsOf(status, "records").flatMap((r: any) => (text(r?.state) ? [{ state: r.state, kind: text(r.kind), app: text(r.app), effective_app: text(r.effective_app), msg: text(r.msg) }] : []));
}

function parse(json: string): any {
  try { return JSON.parse(json); } catch { return null; }
}
function rowsOf(json: string, key: string): any[] {
  const parsed = parse(json);
  const rows = parsed?.[key] ?? (key === "records" ? parsed : undefined);
  return Array.isArray(rows) ? rows : [];
}

/** The states by the urgency the app shows them in (Rex's own order in its activity list: blocked, working, done). */
const PRIORITY = ["blocked", "working", "error", "done", "idle"];
export type RexStatus = { state: SourceState; app: string | null; message: string | null };

/** What a block's records say. Null for a block without a record: a shell, not an agent. */
export function statusOf(records: RexRecord[]): RexStatus | null {
  if (!records.length) return null;
  const known = records.filter((r) => PRIORITY.includes(r.state)).sort((a, b) => PRIORITY.indexOf(a.state) - PRIORITY.indexOf(b.state));
  const top = known[0];
  if (!top) return { state: "unknown", app: null, message: null };
  return {
    state: top.state === "blocked" ? "blocked" : top.state === "working" ? "working" : "idle",
    app: top.effective_app ?? top.app ?? null,
    message: top.msg ?? null,
  };
}

/** A label for the kind of agent, from the app that reported the state, or the block's own label. */
function labelOf(status: RexStatus, block: RexBlock): string {
  const app = status.app ?? "";
  if (app === "claude") return "Claude Code";
  if (app) return app[0].toUpperCase() + app.slice(1);
  return block.label ?? "Agent";
}

/** The short id a person can type in Rex: a hex suffix of the block id (the documentation: at least four characters). */
function suffixOf(blockId: string): string {
  const hex = blockId.replace(/[^0-9a-fA-F]/g, "");
  return (hex.length >= 4 ? hex.slice(-6) : blockId).slice(-6);
}

function runtimeOf(app: string | null): AttachedSession["runtime"] {
  return app === "pi" || app === "claude" || app === "codex" ? app : "unknown";
}

export const SEND_OFF = "Sending to Rex is off on this machine";
export const AGENT_GONE = "That Rex agent is no longer running, so the message was not sent";
export const NOT_ATTACHED = "Rex is not running on this machine, so the message was not sent";
const BLOCKED_NOTE = "The agent is waiting at a dialog in Rex. Screen text:";
const STILL_WORKING_NOTE = "The agent is still working in Rex. Screen text:";

/** How long a reply waits for the agent to settle, asking its state again meanwhile. Under the relay's task timeout, which the bridge's heartbeat keeps pushing back. */
export const DEFAULT_TURN_WAIT_MS = 240_000;
/** After a reply to a dialog, how long the dialog may take to close before the wait for a settled agent starts. */
const DIALOG_CLOSE_MS = 10_000;
/** A block's screen is read again at most this often for the history push. */
const SCREEN_EVERY_MS = 15_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface RexSourceOptions {
  run: RexRun;
  /** BRIDGE_REX_SEND=1: the only way anything is written to a Rex block. */
  canSend: boolean;
  turnWaitMs?: number;
  /** How often a reply asks the agent's state again while it works. */
  pollMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

type Settled = { settled: SourceState };
type Note = { note: string };

/** The Rex source. Everything it does goes through `run`, so the tests run it against a fake `rex` on PATH. */
export function createRexSource(o: RexSourceOptions): AttachedSource {
  const now = o.now ?? (() => Date.now());
  const turnWaitMs = o.turnWaitMs ?? DEFAULT_TURN_WAIT_MS;
  const pollMs = o.pollMs ?? 3_000;
  const blocks = new Map<string, { block: RexBlock; status: RexStatus; firstSeen: number; lastChange: number }>();
  const screens = new Map<string, { text: string; at: number; state: SourceState }>();
  let syncing: Promise<void> | null = null;

  /** Runs one command that must succeed; a block that is gone is an error of its own. */
  async function must(args: string[], what: string): Promise<RexRunResult> {
    const r = await o.run(args);
    if (r.code === 0) return r;
    if (r.code === TARGET_NOT_FOUND) throw new RexError("exit_3", `${what}: that block is gone`);
    throw new RexError(`exit_${r.code}`, `${what}: ${r.stderr.trim() || r.stdout.trim() || `rex exited with ${r.code}`}`);
  }

  async function askStatus(block: RexBlock): Promise<RexStatus | null> {
    const r = await must(["block", "call", "-s", block.sessionId, "-b", block.blockId, "program_status"], "program_status");
    return statusOf(recordsOf(r.stdout));
  }

  async function list(): Promise<void> {
    let ls: RexRunResult;
    try {
      ls = await must(["ls", "--json"], "ls");
    } catch (e) {
      // No `rex` any more, or no server that answers: nothing runs in the blocks the bridge knew.
      if (e instanceof RexError && (e.code === "no_rex" || e.code === "exit_4")) blocks.clear();
      throw e;
    }
    const fresh = new Map<string, { block: RexBlock; status: RexStatus; firstSeen: number; lastChange: number }>();
    for (const session of sessionsOf(ls.stdout)) {
      let found = session.blocks;
      // shortcut: when `rex ls --json` lists no blocks, they are read window by window (an assumed shape); check against a real Rex.
      if (!found.length) {
        try { found = windowBlocksOf((await must(["window", "ls", "-s", session.sessionId, "--json"], "window ls")).stdout, session.sessionId, session.label); }
        catch (e) { o.log?.(`[rex] ${e instanceof Error ? e.message : String(e)}`); }
      }
      for (const block of found) {
        // A block without a record is a shell, not an agent (assumed).
        let status: RexStatus | null;
        try { status = await askStatus(block); } catch { continue; } // the block closed, or is not ours to read
        if (!status) continue;
        const before = blocks.get(block.blockId);
        fresh.set(block.blockId, { block, status, firstSeen: before?.firstSeen ?? now(), lastChange: before?.status.state === status.state ? before.lastChange : now() });
      }
    }
    blocks.clear();
    for (const [id, entry] of fresh) blocks.set(id, entry);
  }

  function sessions(): AttachedSession[] {
    return [...blocks.values()].map(({ block, status, firstSeen, lastChange }) => ({
      id: attachedSessionId("rex", block.blockId),
      pid: 0,
      runtime: runtimeOf(status.app),
      // The name ends in a short id a person can type in Rex: two Claude blocks in two sessions stay apart in the relay's list.
      name: `${labelOf(status, block)} ${suffixOf(block.blockId)}`,
      cwd: block.cwd,
      status: status.state === "working" ? "busy" : status.state === "idle" ? "idle" : "online",
      startedAt: firstSeen,
      lastActivity: lastChange,
      source: "rex",
      paneId: block.blockId,
      agentState: status.state,
      agentKind: status.app,
      canSend: o.canSend,
    }));
  }

  async function capture(block: RexBlock): Promise<string> {
    const r = await must(["capture", "-s", block.sessionId, "-b", block.blockId, "--trim"], "capture");
    return r.stdout;
  }

  /** Asks the state again until the block stops working; the command line has no event to wait for. */
  async function settle(block: RexBlock, wasBlocked: boolean, started: number): Promise<Settled | Note> {
    if (wasBlocked) {
      // The dialog takes a moment to close. Asking at once would return the `blocked` it is still in.
      const closesBy = Date.now() + DIALOG_CLOSE_MS;
      while (Date.now() < closesBy) {
        const s = await askStatus(block);
        if (!s || s.state !== "blocked") break;
        await sleep(500);
      }
    }
    for (;;) {
      const s = await askStatus(block);
      if (!s) return { settled: "unknown" }; // no record any more: the agent left the block
      if (s.state !== "working") return { settled: s.state };
      if (Date.now() - started >= turnWaitMs) return { note: STILL_WORKING_NOTE };
      await sleep(pollMs);
    }
  }

  function refusal(e: unknown): AttachedReply {
    if (e instanceof RexError && e.code === "exit_3") return { answer: "", error: AGENT_GONE };
    const detail = e instanceof RexError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
    return { answer: "", error: `Rex did not take the message (${detail})` };
  }

  return {
    name: "rex",
    canSend: o.canSend,

    async sync() {
      if (!syncing) syncing = list().finally(() => { syncing = null; });
      await syncing;
    },

    sessions,

    owns(sessionName) {
      return typeof sessionName === "string" && sessions().some((s) => s.name === sessionName);
    },

    async screen(session, force = false) {
      const entry = blocks.get(session.paneId);
      const cached = screens.get(session.paneId);
      if (!force && cached && now() - cached.at < SCREEN_EVERY_MS && cached.state === entry?.status.state) return cached.text;
      if (!entry) return cached?.text ?? ""; // the agent left the block: its last screen
      try {
        const text = screenTail(await capture(entry.block));
        screens.set(session.paneId, { text, at: now(), state: entry?.status.state ?? "unknown" });
        return text;
      } catch {
        return cached?.text ?? ""; // the block may have closed: the last screen is better than none
      }
    },

    async reply(target, text) {
      // The second check, after the app's flag: this machine's own setting.
      if (!o.canSend) return { answer: "", error: SEND_OFF };
      const session = findSession(sessions(), target);
      const entry = session ? blocks.get(session.paneId) : undefined;
      if (!session || !entry) return { answer: "", error: AGENT_GONE };
      const { block } = entry;
      let outcome: Settled | Note;
      try {
        // `rex send` types and does not press Enter: the key is its own command.
        await must(["send", "-s", block.sessionId, "-b", block.blockId, text], "send");
        await must(["send-key", "-s", block.sessionId, "-b", block.blockId, "enter"], "send-key");
        outcome = await settle(block, entry.status.state === "blocked", Date.now());
      } catch (e) {
        return refusal(e);
      }
      const screen = screenTail(await capture(block).catch(() => ""));
      const head = "settled" in outcome ? (outcome.settled === "blocked" ? BLOCKED_NOTE : "") : outcome.note;
      return { answer: [head, screen || "Rex shows no screen text for this agent."].filter(Boolean).join("\n\n") };
    },

    async interrupt(target) {
      if (!o.canSend) throw new Error(SEND_OFF);
      const session = findSession(sessions(), target);
      const entry = session ? blocks.get(session.paneId) : undefined;
      if (!entry) throw new Error(AGENT_GONE);
      await must(["send-key", "-s", entry.block.sessionId, "-b", entry.block.blockId, "esc"], "send-key"); // `esc` is assumed: the documentation shows `enter` only
    },
  };
}
