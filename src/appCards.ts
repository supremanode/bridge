/**
 * My Apps (Block P01): a port card is a tiny local recipe that opens one web app
 * on this machine as a whole app. The file is `~/.suprema/widgets/app-<8 hex>.json`
 * (trust "yours"); the tunnel already opens a recipe with `fullApp`, so nothing
 * else is needed to show it.
 *
 * Security: the address is always 127.0.0.1 and the caller never names a host.
 * The port must pass the same rules a preview port does (1024 to 65535, never a
 * database's, never this bridge's own), and removal can only touch `app-<hex>` files.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PREVIEW_MAX_PORT, PREVIEW_MIN_PORT, blockedPreviewPorts } from "./tunnel.js";
import { recipeDirs } from "./recipes.js";

export const APP_ID = /^app-[0-9a-f]{8}$/;
export const MAX_APP_FILES = 200;
export const NAME_MAX = 40;

export type AppCardError = "bad_port" | "blocked_port" | "bad_name" | "too_many" | "write_failed";

export interface AppCardDeps {
  home?: string;
  /** The ports this bridge listens on itself (`ownBridgePorts`). */
  ownPorts?: readonly number[];
  blocked?: readonly number[];
}

/** A name for the card: trimmed, 1 to 40 characters, no control characters. Null when it is not one. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (!name || [...name].length > NAME_MAX) return null;
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name) ? null : name;
}

function appFiles(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => /^app-[0-9a-f]{8}\.json$/.test(n)); } catch { return []; }
}

export function addAppCard(input: { port: unknown; name: unknown }, deps: AppCardDeps = {}): { ok: true; recipeId: string } | { ok: false; error: AppCardError } {
  const port = input.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < PREVIEW_MIN_PORT || port > PREVIEW_MAX_PORT) return { ok: false, error: "bad_port" };
  if ((deps.blocked ?? blockedPreviewPorts()).includes(port) || (deps.ownPorts ?? []).includes(port)) return { ok: false, error: "blocked_port" };
  const name = cleanName(input.name);
  if (!name) return { ok: false, error: "bad_name" };
  const dir = recipeDirs(deps.home ?? homedir()).local;
  const existing = appFiles(dir);
  if (existing.length >= MAX_APP_FILES) return { ok: false, error: "too_many" };
  let recipeId = "";
  for (let i = 0; i < 8; i++) {
    const candidate = `app-${randomBytes(4).toString("hex")}`;
    if (!existing.includes(`${candidate}.json`)) { recipeId = candidate; break; }
  }
  if (!recipeId) return { ok: false, error: "write_failed" };
  const recipe = {
    schema: 1,
    id: recipeId,
    name,
    homepage: `http://127.0.0.1:${port}/`,
    maintainer: "You",
    port,
    fullApp: { path: "/" },
    actions: [],
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${recipeId}.json`);
    writeFileSync(file, JSON.stringify(recipe, null, 2), { mode: 0o600, flag: "wx" });
    chmodSync(file, 0o600);
  } catch {
    return { ok: false, error: "write_failed" };
  }
  return { ok: true, recipeId };
}

/** Removes one port card. Only an id of the form `app-<8 hex>` is ever turned into a path. */
export function removeAppCard(recipeId: unknown, deps: { home?: string } = {}): boolean {
  if (typeof recipeId !== "string" || !APP_ID.test(recipeId)) return false;
  const file = join(recipeDirs(deps.home ?? homedir()).local, `${recipeId}.json`);
  if (!existsSync(file)) return false;
  try { unlinkSync(file); return true; } catch { return false; }
}
