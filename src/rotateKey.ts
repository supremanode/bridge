/**
 * `rotate-key` (v4 T61): replace this machine's bridge key from the machine
 * itself, without the web app.
 *
 * The old key authenticates the request; the relay revokes it and returns a
 * new key for the same account once. This module writes that key into the
 * bridge's .env and says how to restart. Nothing else changes: the machine
 * keeps its label, and its next registration is a new bridge as after any
 * restart.
 */
import { readFileSync, writeFileSync, renameSync, chmodSync, existsSync } from "node:fs";

export const ROTATE_HELP = `Usage: suprema rotate-key [--relay <url>] [--env <file>]

Replaces the bridge key of this machine (BRIDGE_KEY in the bridge's .env).
The old key stops working at once; the bridge service must be restarted to use the new one.`;

/** Replaces the BRIDGE_KEY line of a .env file's text, or appends one. Pure, for tests. */
export function rewriteEnvKey(envText: string, newKey: string): string {
  const line = `BRIDGE_KEY=${newKey}`;
  const lines = envText.split("\n");
  const at = lines.findIndex((l) => /^(\s*export\s+)?BRIDGE_KEY\s*=/.test(l));
  if (at === -1) {
    const out = lines.map((l) => l.replace(/\r$/, ""));
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    return (out.length ? out.join("\n") + "\n" : "") + line + "\n";
  }
  lines[at] = lines[at].endsWith("\r") ? `${line}\r` : line;
  return lines.join("\n");
}

/** True when a poll answer may carry a fresh token: the current one is past half its life. */
export function tokenNeedsRefresh(token: string, nowMs = Date.now(), halfLifeSec = 12 * 3600): boolean {
  try {
    const payloadB64 = token.split(".")[0];
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    return typeof payload.iat === "number" && (payload.exp ?? payload.iat) - payload.iat > 0
      && nowMs / 1000 - payload.iat > Math.min(halfLifeSec, (payload.exp - payload.iat) / 2);
  } catch { return false; }
}

export interface RotateOptions {
  relayUrl: string;
  oldKey: string;
  envPath: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/** Returns the process exit code. 0 = the key was replaced. */
export async function rotateKey(o: RotateOptions): Promise<number> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (!o.oldKey.startsWith("skb_")) {
    log("rotate-key: this machine has no bridge key to rotate (BRIDGE_KEY is not set).");
    return 1;
  }
  const doFetch = o.fetch ?? fetch;
  let r: Response;
  try {
    r = await doFetch(`${o.relayUrl}/v1/bridge-key/rotate`, { method: "POST", headers: { Authorization: `Bearer ${o.oldKey}` } });
  } catch (e) {
    log(`rotate-key: relay unreachable (${e instanceof Error ? e.message : String(e)}). Nothing was changed.`);
    return 1;
  }
  if (r.status === 401) {
    log("rotate-key: the relay no longer knows this key (it was revoked, or this machine was removed). Create a new key in Settings > Security and pair the machine again. Nothing was changed.");
    return 1;
  }
  if (!r.ok) {
    log(`rotate-key: the relay answered HTTP ${r.status}. Nothing was changed.`);
    return 1;
  }
  const body = (await r.json().catch(() => null)) as { key?: unknown } | null;
  const newKey = typeof body?.key === "string" ? body.key : "";
  if (!newKey.startsWith("skb_")) {
    log("rotate-key: the relay sent no new key. Nothing was changed.");
    return 1;
  }
  const before = existsSync(o.envPath) ? readFileSync(o.envPath, "utf8") : "";
  const after = rewriteEnvKey(before, newKey);
  const tmp = `${o.envPath}.tmp`;
  writeFileSync(tmp, after, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* mode on create is enough where chmod is refused */ }
  renameSync(tmp, o.envPath);
  log(`rotate-key: done. The old key is revoked; the new key is in ${o.envPath}.`);
  log("rotate-key: restart the bridge so it registers with the new key:");
  log("  systemctl --user restart suprema-bridge");
  return 0;
}
