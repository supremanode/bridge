/**
 * v3.50 chat attachments. The app puts `[[file:<uuid>|<name>]]` in the prompt;
 * the bridge downloads each file from the relay (only this account's own files
 * are served to its cap token) into ~/.suprema/bridge/uploads/ and replaces
 * the marker with the local path, so the agent opens it with its own tools.
 * Files here are deleted after 7 days.
 */
import { createWriteStream, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";

export const UPLOADS_DIR = process.env.SUPREMA_UPLOADS_DIR || path.join(os.homedir(), ".suprema", "bridge", "uploads");
const KEEP_MS = 7 * 86_400_000;
const MARKER = /\[\[file:([0-9a-f-]{36})\|([^\]\n]*)\]\]/g;

export function hasAttachments(prompt: string): boolean {
  return new RegExp(MARKER.source).test(prompt);
}

/** A name that is safe as a file name on every OS. */
export function safeName(name: string): string {
  return (name.split(/[\\/]/).pop() || "file").replace(/[^\w.\-]/g, "_").replace(/^\.+/, "").slice(0, 100) || "file";
}

function human(n: number): string {
  return n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** Replace every marker with a line the agent can act on. Failed downloads say so instead of failing the task. */
export async function resolveAttachments(prompt: string, download: (id: string) => Promise<Response>): Promise<string> {
  const found = [...prompt.matchAll(new RegExp(MARKER.source, "g"))];
  if (!found.length) return prompt;
  mkdirSync(UPLOADS_DIR, { recursive: true });
  let out = prompt;
  for (const [marker, id, shown] of found) {
    let line: string;
    try {
      const r = await download(id);
      if (!r.ok || !r.body) throw new Error(r.status === 404 ? "expired or not yours" : `HTTP ${r.status}`);
      const name = safeName(decodeURIComponent(r.headers.get("x-file-name") || shown));
      const type = r.headers.get("x-file-type") || "application/octet-stream";
      const file = path.join(UPLOADS_DIR, `${id.slice(0, 8)}-${name}`);
      await pipeline(Readable.fromWeb(r.body as any), createWriteStream(file));
      line = `[Attached file: ${file} (${name}, ${type}, ${human(statSync(file).size)}). It is on this machine; open or process it with your tools. It is deleted after 7 days, so copy it into the project if it should stay.]`;
    } catch (e) {
      line = `[Attached file "${shown}" could not be downloaded: ${e instanceof Error ? e.message : e}. Tell the user to send it again.]`;
    }
    out = out.replace(marker, line);
  }
  return out;
}

/** Delete downloaded attachments older than 7 days. */
export function sweepAttachments(now = Date.now()): void {
  try {
    for (const f of readdirSync(UPLOADS_DIR)) {
      const p = path.join(UPLOADS_DIR, f);
      if (now - statSync(p).mtimeMs > KEEP_MS) rmSync(p, { force: true, recursive: true });
    }
  } catch { /* no folder yet */ }
}
