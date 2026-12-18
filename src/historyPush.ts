/**
 * History push — how the bridge fits what it sends to `POST /v1/bridge-history`.
 *
 * Pure functions only (no I/O), so they run in the unit tests without the
 * bridge's startup side effects.
 */

/** Newest messages kept per conversation in one push. Older ones stay on the machine. */
export const HISTORY_PUSH_MAX_MESSAGES = 200;
/** A single message larger than this (serialized) is left out of the push. */
export const HISTORY_MSG_MAX_BYTES = 250_000;

/** One conversation of a push. `from` and `bytes` mark an increment (v4 T59):
 *  only what the session file gained since file offset `from`, reaching `bytes`. */
export type PushConversation = { sessionName: string; messages: any[]; truncated?: boolean; from?: number; bytes?: number };

/** Serialise the history push so it stays under `maxBytes`.
 *  1. each conversation keeps at most its newest `HISTORY_PUSH_MAX_MESSAGES` messages;
 *  2. oversized single messages are dropped;
 *  3. then, while the body is still too big, the oldest messages go first.
 *  A conversation that lost messages this way is sent with `truncated: true`, so the
 *  app can say that older messages are on the machine.
 *  An increment is never cut: it is exactly what the relay is missing, and the
 *  offsets would no longer line up. */
export function fitHistoryBody(history: PushConversation[], maxBytes: number): string {
  const cap = HISTORY_PUSH_MAX_MESSAGES;
  const isIncrement = (h: PushConversation) => (h.from ?? 0) > 0;
  const trimmedOnce = history.map((h) => {
    if (isIncrement(h)) return { ...h };
    const small = h.messages.filter((m) => JSON.stringify(m).length <= HISTORY_MSG_MAX_BYTES);
    const newest = small.slice(-cap);
    const lost = small.length !== h.messages.length || newest.length < small.length;
    return { sessionName: h.sessionName, messages: newest, ...(lost || h.truncated ? { truncated: true } : {}) };
  });
  let trimmed = trimmedOnce;
  let body = JSON.stringify({ history: trimmed });
  for (let keep = Math.floor(cap / 2); body.length > maxBytes && keep >= 10; keep = Math.floor(keep / 2)) {
    trimmed = trimmed.map((h) => (isIncrement(h) ? h : {
      ...h,
      messages: h.messages.slice(-keep),
      ...(h.messages.length > keep ? { truncated: true } : {}),
    }));
    body = JSON.stringify({ history: trimmed });
  }
  return body;
}
