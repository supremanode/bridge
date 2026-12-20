/**
 * Block N02: one turn of an agent's own session in a group room.
 *
 * The relay names the session (`room:<roomId>:<agentKey>`) and says whether this turn starts it afresh. The bridge keeps
 * the conversation between turns (instead of forgetting it after each task), so Claude Code, Codex and pi resume the same
 * session, with the files they read and their own reasoning. Two turns for one session never run at the same moment.
 */

export interface RoomSessionRef { conversationId: string; fresh: boolean }

/** The session a task names, or null when it names none or a malformed one (the task then runs as a one-shot). */
export function roomSessionOf(task: unknown): RoomSessionRef | null {
  const rs = (task as { roomSession?: unknown } | null)?.roomSession;
  if (!rs || typeof rs !== "object") return null;
  const id = (rs as { conversationId?: unknown }).conversationId;
  if (typeof id !== "string" || !/^room:[A-Za-z0-9_.:-]{1,300}$/.test(id)) return null;
  return { conversationId: id, fresh: (rs as { fresh?: unknown }).fresh === true };
}

/** What the tools say when the session they were asked to resume is gone. */
const RESUME_LOST = /no conversation found|session[^.\n]{0,40}not found|could not (?:be )?resume|can'?t resume|no such session|invalid session|unknown session/i;

/** True when a failed turn failed because the session could not be resumed (so a fresh start is worth trying). */
export function resumeLost(error: string | undefined | null): boolean {
  return !!error && RESUME_LOST.test(error);
}

const chains = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier turn of the same session has finished. Different sessions run side by side. */
export async function inOrder<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = chains.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(fn);
  chains.set(key, mine);
  try { return await mine; } finally { if (chains.get(key) === mine) chains.delete(key); }
}
