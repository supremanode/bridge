#!/usr/bin/env node
/**
 * Auto-install the suprema-bridge-endpoint pi extension so live sessions can
 * receive web-app messages. Runs on `npm install` / build of the bridge (via
 * apps/bridge/package.json).
 *
 * It COPIES apps/bridge/extension/suprema-bridge-endpoint into the bridge's own
 * install dir (~/.suprema/bridge/extension/) and symlinks
 * ~/.pi/agent/extensions/suprema-bridge-endpoint to that copy. pi therefore
 * never loads straight from a source checkout (which may be a moving worktree);
 * re-running this script is how a new version is rolled out. A legacy
 * `suprema-direct` link/copy from earlier versions is removed. Idempotent and
 * never fails the install.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "suprema-bridge-endpoint";
const LEGACY = "suprema-direct";

const __dirname = process.env.INIT_CWD && existsSync(join(process.env.INIT_CWD, "extension"))
  ? process.env.INIT_CWD
  : join(fileURLToPath(import.meta.url), "..", "..");

const src = resolve(__dirname, "extension", NAME);
const installDir = join(homedir(), ".suprema", "bridge", "extension", NAME);
const piDir = join(homedir(), ".pi", "agent", "extensions");
const link = join(piDir, NAME);

const lstatOrNull = (p) => { try { return lstatSync(p); } catch { return null; } };

try {
  if (!existsSync(src)) process.exit(0); // bridge not fully present (fresh clone mid-install) — skip

  // 1. Refresh the installed copy. Built inside ~/.suprema/bridge (what install.sh does), the source IS the
  //    installed copy: removing it first would delete the add-on, so there is nothing to copy then.
  if (realpathSync(src) !== (existsSync(installDir) ? realpathSync(installDir) : resolve(installDir))) {
    rmSync(installDir, { recursive: true, force: true });
    mkdirSync(join(installDir, ".."), { recursive: true });
    cpSync(src, installDir, { recursive: true });
  }

  // 2. Point pi at it (replace any stale entry).
  mkdirSync(piDir, { recursive: true });
  const cur = lstatOrNull(link);
  if (!(cur?.isSymbolicLink() && readlinkSync(link) === installDir)) {
    if (cur) rmSync(link, { recursive: true, force: true });
    symlinkSync(installDir, link, "dir");
  }

  // 3. Drop the legacy name so the old extension doesn't register a second time.
  const legacyLink = join(piDir, LEGACY);
  if (lstatOrNull(legacyLink)) rmSync(legacyLink, { recursive: true, force: true });
  rmSync(join(homedir(), ".suprema", "bridge", "extension", LEGACY), { recursive: true, force: true });

  console.log(`  ${NAME}: installed → ${installDir} (linked from ${link})`);
} catch (e) {
  // Non-fatal: if we can't write to ~/.pi or ~/.suprema, the user falls back to
  // direct/headless delivery for this run. Don't break the install.
  console.warn(`  ${NAME}: install skipped (${e instanceof Error ? e.message : e}) — direct mode will be used.`);
}
