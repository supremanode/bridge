/**
 * v4 Block I: session sources the bridge attaches to, instead of finding agents
 * as processes on this machine.
 *
 * herdr (I01) and Rex (I02) each list the agents running in their panes. Every
 * agent becomes one bridge session: what `discoverSessions` returns, plus the
 * fields below. Both sources only read, unless their own bridge setting says
 * this machine may write to the panes: `BRIDGE_HERDR_SEND=1`, `BRIDGE_REX_SEND=1`.
 */
import type { AgentSession } from "./sessionDiscovery.js";
import type { PushEntry } from "./historySync.js";

export type SourceName = "herdr" | "rex";
/** The state the app needs of an attached agent. `done` counts as `idle`: both mean the agent is ready for input. */
export type SourceState = "working" | "blocked" | "idle" | "unknown";

export type AttachedSession = AgentSession & {
  source: SourceName;
  paneId: string;
  agentState: SourceState;
  agentKind: string | null;
  canSend: boolean;
};

export interface AttachedReply {
  answer: string;
  error?: string;
}

/** What the bridge asks of an attached session: by the conversation id an app made from it, or by its name. */
export type AttachedTarget = { conversationId?: unknown; sessionName?: unknown };

export interface AttachedSource {
  readonly name: SourceName;
  readonly canSend: boolean;
  /** Lists the agents again (the truth for `sessions()`) and keeps whatever it follows current. */
  sync(): Promise<void>;
  sessions(): AttachedSession[];
  /** The recent output of a pane as plain text, read again when it is stale or the agent changed state. */
  screen(session: AttachedSession, force?: boolean): Promise<string>;
  /** True when `sessionName` is one of this source's sessions, so a task for it never takes a native path. */
  owns(sessionName: unknown): boolean;
  /** Sends a reply from the app to an attached agent, when this bridge may, and answers with the pane's screen. */
  reply(target: AttachedTarget, text: string): Promise<AttachedReply>;
  /** Stop: Escape to the agent's pane, when this bridge may. */
  interrupt(target: AttachedTarget): Promise<void>;
  /** Closes what the source keeps open, when the bridge exits. */
  stop?(): void;
}

const PREFIX: Record<SourceName, string> = { herdr: "herdr-", rex: "rex-" };
const SCREEN_MAX_CHARS = 4_000;

/** The bridge session id of one pane of a source: the source's prefix, then the pane's own id with nothing a conversation id should not carry. */
export function attachedSessionId(source: SourceName, paneId: string): string {
  return `${PREFIX[source]}${paneId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

/** True for a conversation id an app made from an attached session (`agent-` and the session id). */
export function isAttachedConversation(conversationId: unknown): boolean {
  return typeof conversationId === "string" && (conversationId.startsWith(`agent-${PREFIX.herdr}`) || conversationId.startsWith(`agent-${PREFIX.rex}`));
}

/** The end of a pane's screen without the blank lines around it, and never longer than the app needs. */
export function screenTail(text: string): string {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length <= SCREEN_MAX_CHARS) return trimmed;
  return trimmed.slice(-SCREEN_MAX_CHARS);
}

export type ScreenPlan = { kind: "push" | "keep-alive" | "skip"; ts: number };

/** What to push of each attached pane's screen: when it changed, and a keep-alive now and then (the relay forgets a silent session after two minutes). */
export class ScreenSync {
  private last = new Map<string, { text: string; at: number; changedAt: number }>();

  constructor(private now: () => number = () => Date.now()) {}

  /** `ts` is the time the text last changed, so the app re-renders only for a real change. */
  plan(sessionName: string, text: string, keepAliveAfterMs: number): ScreenPlan {
    const l = this.last.get(sessionName);
    if (!l || l.text !== text) return { kind: "push", ts: this.now() };
    return { kind: this.now() - l.at >= keepAliveAfterMs ? "keep-alive" : "skip", ts: l.changedAt };
  }

  /** The relay took a push of this screen. */
  accepted(sessionName: string, text: string): void {
    const l = this.last.get(sessionName);
    const now = this.now();
    this.last.set(sessionName, { text, at: now, changedAt: l?.text === text ? l.changedAt : now });
  }

  /** Forgets panes that no longer have an agent. */
  keepOnly(live: Iterable<string>): void {
    const keep = new Set(live);
    for (const name of [...this.last.keys()]) if (!keep.has(name)) this.last.delete(name);
  }
}

/** One attached pane's screen as the history the app shows: a message from the agent, at the time it last changed. */
export function screenEntry(sessionName: string, text: string, ts: number): PushEntry {
  return { sessionName, messages: [{ role: "assistant", text, ts }] };
}

/** Finds an attached session by the conversation id an app made from it, else by its name. */
export function findSession(all: AttachedSession[], target: AttachedTarget): AttachedSession | undefined {
  if (isAttachedConversation(target.conversationId)) {
    const id = String(target.conversationId).slice("agent-".length);
    const byId = all.find((s) => s.id === id);
    if (byId) return byId;
  }
  return typeof target.sessionName === "string" ? all.find((s) => s.name === target.sessionName) : undefined;
}
