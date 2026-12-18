/**
 * History sync — what to send of each live session, and what the relay has
 * accepted so far (v4 T59).
 *
 * The relay holds each session's messages up to a byte offset of the session
 * file. The bridge sends the file's tail once, then only what the file gained
 * since that offset, and a small keep-alive for a session that stays quiet
 * (the relay forgets a silent session after two minutes).
 *
 * Pure: no file reads and no HTTP here, so this runs in the unit tests.
 */

export type PushKind = "full" | "delta" | "keep-alive" | "skip";

export class HistorySync {
  /** sessionName → the file offset the relay last accepted, and when. */
  private acks = new Map<string, { bytes: number; at: number }>();
  /** True once the relay said it splices increments. Until then, and with an
   *  older relay, every push is a whole tail. */
  private offsets = false;

  constructor(private now: () => number = () => Date.now()) {}

  /** What the last /v1/bridge-history answer said about the relay. */
  supportsOffsets(yes: boolean): void { this.offsets = yes; }

  /** What to send for a session whose file is `size` bytes long and whose last
   *  complete line ends at `lineOffset`. */
  plan(sessionName: string, size: number, lineOffset: number, keepAliveAfterMs: number): PushKind {
    const a = this.acks.get(sessionName);
    if (!a || size < a.bytes) return "full"; // never sent, or a shorter file replaced the old one
    if (lineOffset > a.bytes) return this.offsets ? "delta" : "full";
    if (this.now() - a.at >= keepAliveAfterMs) return this.offsets ? "keep-alive" : "full";
    return "skip";
  }

  /** The file offset the next increment of this session starts from. */
  offset(sessionName: string): number { return this.acks.get(sessionName)?.bytes ?? 0; }

  /** The relay accepted a push of this session up to file offset `bytes`. */
  accepted(sessionName: string, bytes: number): void { this.acks.set(sessionName, { bytes, at: this.now() }); }

  /** The relay could not splice an increment: the next push is the whole tail. */
  invalidate(sessionName: string): void { this.acks.delete(sessionName); }

  reset(): void { this.acks.clear(); }

  /** Forgets sessions that are no longer live. */
  keepOnly(live: Iterable<string>): void {
    const keep = new Set(live);
    for (const name of [...this.acks.keys()]) if (!keep.has(name)) this.acks.delete(name);
  }
}

export type PushEntry = { sessionName: string; messages: any[]; truncated?: boolean; from?: number; bytes?: number };

/** Groups entries into request bodies of at most `maxBytes` each. One entry
 *  that is larger on its own is sent alone. */
export function packPushes(entries: PushEntry[], maxBytes: number): PushEntry[][] {
  // fitHistoryBody wraps the pack in an object; leave room for that and for
  // a few bytes of JSON escaping, so a pack that fits here fits on the wire.
  maxBytes = Math.max(1_000, maxBytes - 64);
  const out: PushEntry[][] = [];
  let body: PushEntry[] = [];
  let size = 2; // the brackets of the JSON array
  for (const e of entries) {
    const need = Buffer.byteLength(JSON.stringify(e)) + 1;
    if (body.length && size + need > maxBytes) { out.push(body); body = []; size = 2; }
    body.push(e);
    size += need;
  }
  if (body.length) out.push(body);
  return out;
}
