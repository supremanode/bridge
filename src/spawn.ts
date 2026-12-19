/**
 * v4 Block M02: a `spawn` control message (M01) starts an agent on this machine
 * through the same path a task uses. A native agent becomes a conversation that
 * later turns continue (sendToAgent); an `acp:<preset>` agent runs through
 * runAcpTask, which hands back its session id; optionally on a branch of its own
 * (openWorktree). The bridge refuses what it was not set up for: a folder
 * outside its workspace roots, an agent that is not installed here, and an
 * agent that only runs tasks one at a time (it has no session to start).
 */
import os from "node:os";
import path from "node:path";

export type ApprovalMode = "ask" | "machine" | "all";

export interface SpawnPayload {
  machineId?: string;
  harness: string;
  folder: string;
  model?: string;
  firstMessage?: string;
  worktree?: boolean;
}

export interface SpawnedSession {
  conversationId?: string;
  harness: string;
  cwd: string;
  sessionId?: string;
  sessionName?: string;
  worktree?: { branch: string; path: string; repo: string };
}

export type SpawnError = "folder_outside_roots" | "harness_not_detected" | "not_a_session_agent" | "first_message_needed" | "worktree_failed" | "spawn_failed";
/** The refusals that depend on the agent or the folder alone. */
export type AgentProblem = Exclude<SpawnError, "worktree_failed" | "spawn_failed">;

export interface SpawnOutcome {
  ok: boolean;
  error?: SpawnError;
  message?: string;
  session?: SpawnedSession;
}

export interface SpawnDeps {
  home: string;
  /** The folders this bridge may work in (workspaceRoots). */
  roots: string[];
  /** Native agent ids found on this machine. */
  detected: string[];
  /** ACP presets on this machine that answered. */
  acpAgents: string[];
  /** One turn of a native agent (sendToAgent): starts or continues its conversation. */
  send: (o: { conversationId: string; message: string; cwd: string; harness: string; model?: string; approvals: ApprovalMode; taskId?: string }) => Promise<{ answer: string; sessionId?: string; error?: string }>;
  conversationOf: (conversationId: string) => { sessionId?: string; sessionName?: string } | undefined;
  /** A conversation without a first turn (startConversation). */
  startConversation: (o: { conversationId: string; harness: string; cwd: string }) => void;
  /** One turn of an ACP agent (runAcpTask). */
  runAcp: (o: { id: string; harness: string; prompt: string; cwd: string; approvals: ApprovalMode }) => Promise<{ answer: string; error?: string; sessionId?: string }>;
  openWorktree: (o: { taskId: string; repo: string }) => Promise<{ ok: true; branch: string; path: string } | { ok: false; error: string }>;
}

/** The native agents that keep a session between turns (the agents sendToAgent knows). The others run one task at a time. */
export const SESSION_HARNESSES = new Set(["claude-code", "codex", "pi", "hermes", "openclaw"]);

/** The preset of an `acp:<preset>` agent id, or null for a native agent. */
export function acpPresetId(harness: string): string | null {
  return harness.startsWith("acp:") && harness.length > 4 ? harness.slice(4) : null;
}

export function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") || p.startsWith("~\\") ? path.join(home, p.slice(2)) : p;
}

/**
 * The folders this bridge may work in: BRIDGE_WORKSPACE_ROOTS (paths separated
 * by the platform's path delimiter, `~` allowed), or the home folder when unset.
 * A spawn may only use a folder inside them.
 */
export function workspaceRoots(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const raw = (env.BRIDGE_WORKSPACE_ROOTS ?? "").split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  return (raw.length ? raw : [home]).map((r) => path.resolve(expandHome(r, home)));
}

/** True when `folder` is one of the roots or lies under one of them (a sibling with the same prefix is not). */
export function insideRoots(folder: string, roots: string[], home: string = os.homedir()): boolean {
  const f = path.resolve(expandHome(folder, home));
  return roots.some((r) => {
    const root = path.resolve(expandHome(r, home));
    return f === root || f.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  });
}

/** Why this machine cannot start `harness`, or null when it can. */
export function harnessProblem(harness: string, detected: string[], acpAgents: string[]): AgentProblem | null {
  const preset = acpPresetId(harness);
  if (preset) return acpAgents.includes(preset) ? null : "harness_not_detected";
  if (!detected.includes(harness)) return "harness_not_detected";
  return SESSION_HARNESSES.has(harness) ? null : "not_a_session_agent";
}

const PROBLEM_TEXT: Record<AgentProblem, (harness: string) => string> = {
  folder_outside_roots: () => "That folder is outside the folders this bridge may work in.",
  harness_not_detected: (h) => `${h} is not installed on this machine.`,
  not_a_session_agent: (h) => `${h} runs one task at a time and cannot be started as a session.`,
  first_message_needed: (h) => `${h} needs a first message to start.`,
};

/** Runs one spawn control. `payload` is what the relay sent (read field by field; it is not trusted). Never throws: every refusal is an outcome the app shows. */
export async function runSpawn(controlId: string, payload: Record<string, unknown>, d: SpawnDeps): Promise<SpawnOutcome> {
  const home = d.home;
  const harness = String(payload.harness ?? "");
  const folder = path.resolve(expandHome(String(payload.folder ?? "").trim(), home));
  if (!insideRoots(folder, d.roots, home)) {
    return { ok: false, error: "folder_outside_roots", message: `${PROBLEM_TEXT.folder_outside_roots(harness)} ${folder}` };
  }
  const problem = harnessProblem(harness, d.detected, d.acpAgents);
  if (problem) return { ok: false, error: problem, message: PROBLEM_TEXT[problem](harness) };
  const model = typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : undefined;
  const firstMessage = typeof payload.firstMessage === "string" && payload.firstMessage.trim() ? payload.firstMessage.trim() : "";
  // The relay sends the machine owner's Approvals setting ("ask" for a teammate); anything else asks.
  const approvals: ApprovalMode = payload.approvals === "all" || payload.approvals === "machine" ? payload.approvals : "ask";
  // In ask mode the relay sends a task of its own for the first turn, so the agent's approval cards have somewhere to go.
  // It ends up in a temp file name and a command line, so only an id-shaped value is taken.
  const taskId = typeof payload.taskId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(payload.taskId) ? payload.taskId : undefined;
  const conversationId = `spawn:${controlId}`;
  let cwd = folder;
  let worktree: SpawnedSession["worktree"];
  if (payload.worktree === true) {
    const opened = await d.openWorktree({ taskId: `spawn-${controlId}`, repo: folder });
    if (!opened.ok) return { ok: false, error: "worktree_failed", message: opened.error };
    cwd = opened.path;
    worktree = { branch: opened.branch, path: opened.path, repo: folder };
  }
  const extra = worktree ? { worktree } : {};
  if (acpPresetId(harness)) {
    if (!firstMessage) return { ok: false, error: "first_message_needed", message: PROBLEM_TEXT.first_message_needed(harness) };
    const r = await d.runAcp({ id: taskId ?? `spawn-${controlId}`, harness, prompt: firstMessage, cwd, approvals });
    if (r.error || !r.sessionId) return { ok: false, error: "spawn_failed", message: r.error || "The agent did not start." };
    return { ok: true, session: { harness, cwd, sessionId: r.sessionId, ...extra } };
  }
  if (firstMessage) {
    const r = await d.send({ conversationId, message: firstMessage, cwd, harness, ...(model ? { model } : {}), approvals, ...(taskId ? { taskId } : {}) });
    if (r.error) return { ok: false, error: "spawn_failed", message: r.error };
  } else {
    d.startConversation({ conversationId, harness, cwd });
  }
  const conv = d.conversationOf(conversationId);
  return { ok: true, session: { conversationId, harness, cwd, ...(conv?.sessionId ? { sessionId: conv.sessionId } : {}), ...(conv?.sessionName ? { sessionName: conv.sessionName } : {}), ...extra } };
}
