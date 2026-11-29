/**
 * Widgets: install, update and remove Hermes and OpenClaw on this machine.
 * Running them for a task lives in widgetAgent.ts. Only the fixed recipes
 * below ever run; the relay sends a widget id and an action name, never a
 * command. Commands were checked against Hermes 2026.9.24 and OpenClaw
 * 2026.11.10 on 26 Nov 2026 (question channels re-checked on 29 Nov 2026).
 *
 * Nothing here starts a gateway or opens a port. Two optional steps make the
 * agents able to ask in the app: Hermes gets its ACP add-on, and a FRESH
 * OpenClaw install gets the "cautious" exec policy (an existing policy is
 * never changed). No third-party skills are installed.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
const run = promisify(execFile);

export type WidgetId = "hermes" | "openclaw";
export type WidgetAction = "status" | "install" | "update" | "remove";
export const WIDGET_IDS: WidgetId[] = ["hermes", "openclaw"];
const ACTIONS: WidgetAction[] = ["status", "install", "update", "remove"];
const OPENCLAW_VERSION = "2026.11.10"; // installed version; "update" moves to latest stable

/** The binary, also when the bridge's PATH lacks ~/.local/bin (Hermes puts it there). */
export function widgetBin(id: WidgetId): string | null {
  const local = join(homedir(), ".local", "bin", id);
  for (const dir of (process.env.PATH ?? "").split(":")) if (dir && existsSync(join(dir, id))) return join(dir, id);
  return existsSync(local) ? local : null;
}

/** [command, args, optional?]: an optional step may fail without failing the action. */
type Step = [cmd: string, args: string[], optional?: boolean];

/** Hermes' question channel (ACP) is an extra of its own venv; without it Hermes can only run one-shot. */
const HERMES_ACP: Step = ["bash", ["-c", 'cd "$HOME/.hermes/hermes-agent" && ./venv/bin/python -c "import pm; pm.sync_venv([\"acp\"], explicit=True)"'], true];

/** OpenClaw's exec policy that asks before a command it does not allow by itself (needs the gateway running to ask). */
const OPENCLAW_CAUTIOUS: Step = ["openclaw", ["exec-policy", "preset", "cautious"], true];

function recipe(id: WidgetId, action: Exclude<WidgetAction, "status">, bin: string | null, fresh: boolean): Step[] {
  if (id === "hermes") {
    if (action === "install") return [["bash", ["-c", "set -o pipefail; curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --non-interactive --skip-browser --skip-computer-use"]], HERMES_ACP];
    if (!bin) return [];
    return action === "update" ? [[bin, ["update", "--yes"]], HERMES_ACP] : [[bin, ["uninstall", "--yes"]]]; // keeps ~/.hermes data
  }
  if (action === "install") return [["npm", ["install", "-g", `openclaw@${OPENCLAW_VERSION}`, "--no-audit", "--no-fund"]], ["openclaw", ["setup", "--baseline"]], ...(fresh ? [OPENCLAW_CAUTIOUS] : [])];
  if (!bin) return [];
  return action === "update"
    ? [[bin, ["update", "--yes", "--no-restart"]]]
    : [[bin, ["uninstall", "--all", "--yes", "--non-interactive"]], ["npm", ["rm", "-g", "openclaw"]]];
}

export interface WidgetResult { widget: WidgetId; installed: boolean; version: string | null; log: string; ok: boolean }

async function version(id: WidgetId): Promise<string | null> {
  const bin = widgetBin(id);
  if (!bin) return null;
  try {
    const { stdout } = await run(bin, ["--version"], { timeout: 20_000, env: { ...process.env, TERM: "dumb" } });
    return stdout.trim().split("\n")[0].slice(0, 120) || null;
  } catch { return null; }
}

/** Run one widget action. Never throws; the log goes back to the app. */
export async function runWidget(widget: string, action: string): Promise<WidgetResult> {
  const id = widget as WidgetId;
  if (!WIDGET_IDS.includes(id) || !ACTIONS.includes(action as WidgetAction)) {
    return { widget: id, installed: false, version: null, log: `unknown widget or action: ${widget} ${action}`, ok: false };
  }
  let log = "";
  let ok = true;
  if (action !== "status") {
    const fresh = id === "openclaw" && !existsSync(join(homedir(), ".openclaw", "openclaw.json"));
    const steps = recipe(id, action as Exclude<WidgetAction, "status">, widgetBin(id), fresh);
    if (!steps.length) { log = `${id} is not installed.`; ok = false; }
    for (const [cmd, args, optional] of steps) {
      try {
        const { stdout, stderr } = await run(cmd, args, { timeout: 15 * 60_000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, TERM: "dumb", CI: "1" } });
        log += `$ ${cmd} ${args.join(" ")}\n${stdout}${stderr}`;
      } catch (e: any) {
        log += `$ ${cmd} ${args.join(" ")}\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`;
        if (optional) { log += "\n(optional step failed; the agent still works, but it may not be able to ask in the app)\n"; continue; }
        ok = false;
        break;
      }
    }
  }
  const v = await version(id);
  return { widget: id, installed: v !== null, version: v, log: log.slice(-6000), ok };
}
