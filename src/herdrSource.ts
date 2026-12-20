/**
 * v4 Block I01: the agents running in herdr panes as bridge sessions.
 *
 * herdr is a terminal multiplexer that knows agent state. When its socket is on
 * this machine, the bridge lists the agents (`agent.list`), follows their state
 * (`events.subscribe` on `pane.agent_status_changed`) and reads each pane with
 * `agent.read`, source `visible`: the `recent` sources scroll an alternate-screen
 * pane to capture its history, which makes the user's view jump (herdrdev/herdr
 * #2793), and herdr refuses them while the agent works. That half only reads.
 *
 * Writing is a second, separate decision: `BRIDGE_HERDR_SEND=1`. Without it a
 * reply from the app is answered "Sending to herdr is off on this machine", and
 * a Stop press sends nothing.
 *
 * The wire protocol (herdr 0.9.5, protocol 22; see
 * research/herdr-rex-sessions-2026-12-18.md): one JSON object a line over a Unix
 * socket, one request a connection, and an answer of `{ id, result }` or
 * `{ id, error: { code, message } }`.
 */
import net from "node:net";
import os from "node:os";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { attachedSessionId, findSession, isAttachedConversation, screenTail, type AttachedReply, type AttachedSession, type AttachedSource, type AttachedTarget, type SourceState } from "./sessionSource.js";

/** herdr's own states for an agent. */
export type HerdrStatus = "idle" | "working" | "blocked" | "done" | "unknown";

/** One agent as the bridge keeps it (a row of `agent.list`). */
export interface HerdrAgent {
  paneId: string;
  workspaceId: string;
  status: HerdrStatus;
  /** herdr's key for the kind of agent, for example `pi`, `claude`, `codex`. */
  kind: string | null;
  /** A name the user gave the agent in herdr, when it has one. */
  name: string | null;
  /** herdr's own display name of the kind, when it has one. */
  display: string | null;
  cwd: string;
}

/** A bridge session for a herdr agent. */
export type HerdrSession = AttachedSession & { source: "herdr" };

/** An answer of herdr's that is an error, with its code (`timeout`, `agent_blocked`, `agent_not_running`, ...). */
export class HerdrError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "HerdrError";
  }
}

export interface HerdrClient {
  /** One request on a connection of its own. Rejects with HerdrError on an error answer, a closed socket or a timeout. */
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  /** Follows the events of `subscriptions` on a connection that stays open. `opened` settles with herdr's answer
   *  to the request (rejected on an error answer), `closed` resolves when herdr ends the connection. */
  follow(subscriptions: Array<Record<string, unknown>>, onEvent: (event: any) => void): { opened: Promise<void>; closed: Promise<void>; stop(): void };
}

/** The client of a real herdr: a Unix socket, and a connection per request, because herdr closes a connection after it answers. */
export function socketClient(socketPath: string): HerdrClient {
  return {
    call(method, params, timeoutMs = CALL_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        const id = `suprema-bridge-${++requestSeq}`;
        const socket = net.createConnection(socketPath);
        let buffer = "";
        let done = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (settle: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          socket.destroy();
          settle();
        };
        timer = setTimeout(() => finish(() => reject(new HerdrError("timeout", `herdr did not answer ${method} within ${timeoutMs} ms`))), timeoutMs);
        socket.setEncoding("utf8"); // a screen holds characters a chunk may cut in two
        const take = (line: string) => {
          let answer: any;
          try { answer = JSON.parse(line); }
          catch { return finish(() => reject(new HerdrError("bad_answer", `the answer to ${method} is not JSON`))); }
          if (answer?.error) return finish(() => reject(new HerdrError(String(answer.error.code ?? "error"), String(answer.error.message ?? `herdr refused ${method}`))));
          finish(() => resolve(answer?.result));
        };
        socket.once("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          const end = buffer.indexOf("\n");
          if (end >= 0) take(buffer.slice(0, end));
        });
        socket.once("error", (e) => finish(() => reject(new HerdrError("socket", e.message))));
        socket.once("end", () => {
          // An answer without its newline, when herdr is written that way, is still the answer.
          if (buffer.trim()) return take(buffer);
          finish(() => reject(new HerdrError("closed", `herdr closed the connection before it answered ${method}`)));
        });
      });
    },
    follow(subscriptions, onEvent) {
      let socket: net.Socket | undefined;
      let end: () => void = () => {};
      let buffered = "";
      let answered = false;
      let open!: () => void;
      let refuse!: (e: HerdrError) => void;
      const opened = new Promise<void>((resolve, reject) => { open = resolve; refuse = reject; });
      const closed = new Promise<void>((resolve) => {
        let ended = false;
        end = () => {
          if (ended) return;
          ended = true;
          socket?.destroy();
          refuse(new HerdrError("closed", "herdr closed the connection before it took the subscription"));
          resolve();
        };
        socket = net.createConnection(socketPath);
        socket.setEncoding("utf8");
        socket.once("connect", () => socket!.write(`${JSON.stringify({ id: `suprema-bridge-${++requestSeq}`, method: "events.subscribe", params: { subscriptions } })}\n`));
        socket.on("data", (chunk: string) => {
          buffered += chunk;
          for (let i = buffered.indexOf("\n"); i >= 0; i = buffered.indexOf("\n")) {
            const line = buffered.slice(0, i);
            buffered = buffered.slice(i + 1);
            if (!line.trim()) continue;
            let message: any;
            try { message = JSON.parse(line); } catch { continue; }
            // The first line is the answer to the request; each later line is an event herdr pushes.
            if (!answered) {
              answered = true;
              if (message?.error) refuse(new HerdrError(String(message.error.code ?? "error"), String(message.error.message ?? "herdr refused events.subscribe")));
              else open();
            } else if (message?.event) onEvent(message);
          }
        });
        socket.once("error", (e) => { refuse(new HerdrError("socket", e.message)); end(); });
        socket.once("end", end);
        socket.once("close", end);
      });
      return { opened, closed, stop: end };
    },
  };
}
let requestSeq = 0;

/** Where herdr's socket can be, best first: `HERDR_SOCKET_PATH` (set inside a herdr pane), the main socket, then one of a named session. */
export function herdrSocketPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const dir = join(home, ".config", "herdr");
  const out: string[] = [];
  if (env.HERDR_SOCKET_PATH) out.push(env.HERDR_SOCKET_PATH);
  out.push(join(dir, "herdr.sock"));
  try {
    for (const session of readdirSync(join(dir, "sessions")).sort()) {
      for (const file of readdirSync(join(dir, "sessions", session)).sort()) {
        if (file.endsWith(".sock")) out.push(join(dir, "sessions", session, file));
      }
    }
  } catch { /* no named session on this machine */ }
  return [...new Set(out)];
}

/** The first herdr socket that exists, or null: herdr does not run here, and nothing is attached. */
export function findHerdrSocket(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | null {
  return herdrSocketPaths(env, home).find((p) => {
    try { return statSync(p).isSocket(); } catch { return false; }
  }) ?? null;
}

/** `BRIDGE_HERDR_SEND=1` is the only way this bridge writes to a herdr pane. */
export function herdrSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRIDGE_HERDR_SEND === "1";
}

export const SEND_OFF = "Sending to herdr is off on this machine";
export const AGENT_GONE = "That herdr agent is no longer running, so the message was not sent";
export const NOT_ATTACHED = "herdr is not running on this machine, so the message was not sent";
/** The agent waits at a dialog in herdr: an approval or a question. */
const BLOCKED_NOTE = "The agent is waiting at a dialog in herdr. Screen text:";
const STALLED_NOTE = "herdr did not see the agent start working. Screen text:";

/** How long a reply waits for the agent to settle. Under the relay's task timeout, which the bridge's heartbeat keeps pushing back. */
export const DEFAULT_TURN_WAIT_MS = 240_000;
const CALL_TIMEOUT_MS = 5_000;
/** After a reply to a dialog, how long the dialog may take to close before the wait for a settled agent starts. */
const DIALOG_CLOSE_MS = 10_000;
/** A pane's screen is read again at most this often for the history push. */
const SCREEN_EVERY_MS = 15_000;
/** A subscription that closed without one event is not opened again at once. */
const RESUBSCRIBE_MS = 30_000;

const STATUSES: HerdrStatus[] = ["idle", "working", "blocked", "done", "unknown"];

export function stateOf(status: string): SourceState {
  if (status === "working" || status === "blocked") return status;
  return status === "idle" || status === "done" ? "idle" : "unknown";
}

/** The part of a herdr row the bridge keeps; null for a row without a pane. */
export function toAgent(row: any): HerdrAgent | null {
  if (typeof row?.pane_id !== "string" || !row.pane_id) return null;
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    paneId: row.pane_id,
    workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : "",
    status: STATUSES.includes(row.agent_status) ? row.agent_status : "unknown",
    kind: text(row.agent),
    name: text(row.name),
    display: text(row.display_agent),
    cwd: text(row.foreground_cwd) ?? text(row.cwd) ?? "",
  };
}

/** `pi`, `claude` and `codex` are the runtimes the bridge knows; any other kind (Cursor, OpenCode, ...) is `unknown` to it. */
function runtimeOf(kind: string | null): AttachedSession["runtime"] {
  return kind === "pi" || kind === "claude" || kind === "codex" ? kind : "unknown";
}

function labelOf(a: HerdrAgent): string {
  if (a.name) return a.name;
  if (a.display) return a.display;
  if (a.kind === "claude") return "Claude Code";
  return a.kind ? a.kind[0].toUpperCase() + a.kind.slice(1) : "Agent";
}

export interface HerdrSourceOptions {
  client: HerdrClient;
  /** BRIDGE_HERDR_SEND=1: the only way anything is written to a herdr pane. */
  canSend: boolean;
  /** Called when herdr pushes an event, so the session list goes out at once. */
  onChange?: () => void;
  turnWaitMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/** The herdr source: an attached source that keeps a subscription open. */
export type HerdrSource = AttachedSource & { stop(): void };

type Settled = { settled: HerdrStatus };
type Note = { note: string };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const statusIn = (result: any): HerdrStatus | null => (STATUSES.includes(result?.agent?.agent_status) ? result.agent.agent_status : null);

/** The herdr session source. Everything it does goes through `client`, so the tests run it against a fake socket server. */
export function createHerdrSource(o: HerdrSourceOptions): HerdrSource {
  const now = o.now ?? (() => Date.now());
  const turnWaitMs = o.turnWaitMs ?? DEFAULT_TURN_WAIT_MS;
  const seen = new Map<string, { agent: HerdrAgent; firstSeen: number; lastChange: number }>();
  const screens = new Map<string, { text: string; at: number; status: HerdrStatus }>();
  let listing: Promise<void> | null = null;
  let following: { opened: Promise<void>; closed: Promise<void>; stop(): void } | null = null;
  let followedFor = "";
  let closedWithoutEventAt = Number.NEGATIVE_INFINITY;

  async function list(): Promise<void> {
    try {
      const result = await o.client.call("agent.list", {});
      const fresh = new Map<string, { agent: HerdrAgent; firstSeen: number; lastChange: number }>();
      for (const row of Array.isArray(result?.agents) ? result.agents : []) {
        const agent = toAgent(row);
        if (!agent) continue;
        const before = seen.get(agent.paneId);
        fresh.set(agent.paneId, { agent, firstSeen: before?.firstSeen ?? now(), lastChange: before?.agent.status === agent.status ? before.lastChange : now() });
      }
      seen.clear();
      for (const [paneId, entry] of fresh) seen.set(paneId, entry);
    } catch (e) {
      // A socket that cannot be reached means herdr is gone, and with it every agent that ran in its panes.
      if (e instanceof HerdrError && (e.code === "socket" || e.code === "closed")) seen.clear();
      throw e;
    }
  }

  function refresh(): Promise<void> {
    if (!listing) {
      listing = list().finally(() => { listing = null; });
    }
    return listing;
  }

  function sessions(): AttachedSession[] {
    return [...seen.values()].map(({ agent: a, firstSeen, lastChange }) => {
      const state = stateOf(a.status);
      return {
        id: attachedSessionId("herdr", a.paneId),
        pid: 0,
        runtime: runtimeOf(a.kind),
        // The name is unique in one herdr (the pane id is), so the relay's list never drops one of two Pi panes.
        name: `${labelOf(a)} ${a.paneId}`,
        cwd: a.cwd,
        status: state === "working" ? "busy" : state === "idle" ? "idle" : "online",
        startedAt: firstSeen,
        lastActivity: lastChange,
        source: "herdr",
        paneId: a.paneId,
        agentState: state,
        agentKind: a.kind,
        canSend: o.canSend,
      };
    });
  }

  /** herdr wants the pane on a status subscription, so the subscription follows the panes that have an agent now. */
  async function followCurrent(): Promise<void> {
    const key = [...seen.keys()].sort().join("\n");
    if (following && followedFor === key) return;
    following?.stop();
    following = null;
    followedFor = key;
    if (now() - closedWithoutEventAt < RESUBSCRIBE_MS) return;
    const subscriptions: Array<Record<string, unknown>> = [...seen.keys()].sort().map((pane_id) => ({ type: "pane.agent_status_changed", pane_id }));
    // The events that change which panes have an agent, or where an agent is.
    subscriptions.push({ type: "pane.agent_detected" }, { type: "pane.created" }, { type: "pane.closed" }, { type: "pane.exited" });
    let events = 0;
    const handle = o.client.follow(subscriptions, (event) => {
      events++;
      o.log?.(`[herdr] ${String(event?.event ?? "event")}`);
      o.onChange?.();
    });
    following = handle;
    void handle.closed.then(() => {
      if (following !== handle) return;
      following = null;
      if (!events) closedWithoutEventAt = now();
    });
    // Until herdr took the subscription, a pushed event could be missed, so sync waits for the answer. A herdr
    // that refuses it changes nothing else: the list is read again on every session push.
    try { await handle.opened; }
    catch (e) {
      if (following === handle) following = null;
      closedWithoutEventAt = now(); // tried again after the pause
      o.log?.(`[herdr] events are not followed here (${e instanceof HerdrError ? `${e.code}: ${e.message}` : String(e)})`);
    }
  }

  async function read(paneId: string): Promise<string> {
    const result = await o.client.call("agent.read", { target: paneId, source: "visible", format: "text", strip_ansi: true });
    return typeof result?.read?.text === "string" ? result.read.text : "";
  }

  /** `agent.prompt`, which sends the text and waits for the agent to settle; a timeout or a stalled prompt answers with a note instead. */
  async function submit(paneId: string, text: string): Promise<Settled | Note> {
    try {
      const result = await o.client.call("agent.prompt", { target: paneId, text, wait: { timeout_ms: turnWaitMs } }, turnWaitMs + CALL_TIMEOUT_MS);
      const status = statusIn(result);
      return status ? { settled: status } : { note: "" };
    } catch (e) {
      if (e instanceof HerdrError && e.code === "agent_prompt_stalled") return { note: STALLED_NOTE };
      if (e instanceof HerdrError && e.code === "timeout") return { note: `The agent is still working in herdr after ${Math.round(turnWaitMs / 1000)} seconds. Screen text:` };
      throw e;
    }
  }

  /** The reply to an agent that waits at a dialog. herdr refuses `agent.prompt` there, so the text goes to the pane as typed, then Enter. */
  async function answerDialog(paneId: string, text: string): Promise<Settled | Note> {
    const started = Date.now();
    await o.client.call("pane.send_text", { pane_id: paneId, text });
    await o.client.call("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
    // The dialog takes a moment to close. Waiting for a settled state at once would return the `blocked` it is still in.
    const closesBy = started + DIALOG_CLOSE_MS;
    while (Date.now() < closesBy) {
      if (statusIn(await o.client.call("agent.get", { target: paneId })) !== "blocked") break;
      await sleep(500);
    }
    const remaining = Math.max(0, turnWaitMs - (Date.now() - started));
    try {
      const result = await o.client.call("agent.wait", { target: paneId, timeout_ms: remaining }, remaining + CALL_TIMEOUT_MS);
      const status = statusIn(result);
      return status ? { settled: status } : { note: "" };
    } catch (e) {
      if (e instanceof HerdrError && e.code === "timeout") return { note: `The agent is still working in herdr after ${Math.round(turnWaitMs / 1000)} seconds. Screen text:` };
      throw e;
    }
  }

  function refusal(e: unknown): AttachedReply {
    const detail = e instanceof HerdrError ? `${e.code}${e.message ? `: ${e.message}` : ""}` : e instanceof Error ? e.message : String(e);
    return { answer: "", error: `herdr did not take the message (${detail})` };
  }

  return {
    name: "herdr",
    canSend: o.canSend,

    async sync() {
      await refresh();
      await followCurrent();
    },

    sessions,

    owns(sessionName) {
      return typeof sessionName === "string" && sessions().some((s) => s.name === sessionName);
    },

    async screen(session, force = false) {
      const entry = seen.get(session.paneId);
      const cached = screens.get(session.paneId);
      if (!force && cached && now() - cached.at < SCREEN_EVERY_MS && cached.status === entry?.agent.status) return cached.text;
      try {
        const text = screenTail(await read(session.paneId));
        screens.set(session.paneId, { text, at: now(), status: entry?.agent.status ?? "unknown" });
        return text;
      } catch {
        // The pane may have closed, or the read was refused: the last screen is better than none, and it is not
        // tried again at once (the history push runs every few seconds).
        if (cached) screens.set(session.paneId, { ...cached, at: now() });
        return cached?.text ?? "";
      }
    },

    async reply(target, text) {
      // The second check, after the app's flag: this machine's own setting.
      if (!o.canSend) return { answer: "", error: SEND_OFF };
      const session = findSession(sessions(), target);
      if (!session) return { answer: "", error: AGENT_GONE };
      const paneId = session.paneId;
      let outcome: Settled | Note;
      try {
        outcome = session.agentState === "blocked" ? await answerDialog(paneId, text) : await submit(paneId, text);
      } catch (e) {
        // The agent reached a dialog between the list and the prompt: herdr refused the prompt before writing anything.
        if (!(e instanceof HerdrError && e.code === "agent_blocked")) return refusal(e);
        try { outcome = await answerDialog(paneId, text); } catch (again) { return refusal(again); }
      }
      const screen = screenTail(await read(paneId).catch(() => ""));
      const head = "settled" in outcome ? (outcome.settled === "blocked" ? BLOCKED_NOTE : "") : outcome.note;
      return { answer: [head, screen || "herdr shows no screen text for this agent."].filter(Boolean).join("\n\n") };
    },

    async interrupt(target) {
      if (!o.canSend) throw new Error(SEND_OFF);
      const session = findSession(sessions(), target);
      if (!session) throw new Error(AGENT_GONE);
      await o.client.call("agent.send_keys", { target: session.paneId, keys: ["esc"] });
    },

    stop() {
      following?.stop();
      following = null;
      followedFor = "";
    },
  };
}
