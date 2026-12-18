/** Keeps an idle bridge quiet: about 4 relay requests a minute (v4 T59), was
 *  about 9, and about 55 before that. */
import { createHash } from "node:crypto";

/** Says whether a payload is worth sending: it changed, or the last copy is old. */
export class SendGate {
  private last = "";
  private at = 0;
  private hash(payload: string) { return createHash("sha1").update(payload).digest("hex"); }
  shouldSend(payload: string, maxAgeMs: number, now = Date.now()): boolean {
    return now - this.at >= maxAgeMs || this.hash(payload) !== this.last;
  }
  /** Call only after the relay accepted it, so a failure is retried. */
  sent(payload: string, now = Date.now()): void { this.last = this.hash(payload); this.at = now; }
  reset(): void { this.last = ""; this.at = 0; }
}

/** Session list without the part that changes every second. */
export function sessionSignature(sessions: Array<{ lastActivity?: number }>): string {
  return JSON.stringify(sessions.map((s) => ({ ...s, lastActivity: Math.floor((s.lastActivity ?? 0) / 60_000) })));
}

/** How often to ask for a Stop press while the relay does not return Stop
 *  requests with the task poll (a relay without v4 T59). */
export function interruptInterval(activeTasks: number, lastTaskAt: number, now: number): number {
  return activeTasks > 0 || now - lastTaskAt < 5 * 60_000 ? 1_500 : 15_000;
}
