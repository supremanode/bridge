/**
 * v4 Block M05: the bridge's answer to `bridge.stop` and `bridge.restart`, sent
 * from the app by the machine's owner.
 *
 *  - stop: while tasks run the bridge asks first, through the approval card the
 *    app already has (the relay names the task that carries the question); then
 *    it stops what it can of the running agents, reports "stopped", and exits
 *    with code 0. The service manager leaves a clean exit down.
 *  - restart: reports and exits with code 75. Under systemd's `Restart=on-failure`
 *    a non-zero exit is a failure, so the bridge comes back; see install.sh.
 */
import { openSync } from "node:fs";
import { spawn } from "node:child_process";
import type { BridgeControlMessage } from "./loops.js";

export const STOP_EXIT = 0;
export const RESTART_EXIT = 75;

/**
 * Who brings the bridge back after a restart from the app. Under a service
 * manager (systemd sets INVOCATION_ID; another can be named with
 * BRIDGE_SERVICE_MANAGER) exit 75 does it; started by hand (`suprema start`,
 * the installer's background start-up, macOS today) nothing would, so the
 * bridge starts its own replacement before it exits.
 */
export function restartMode(env: NodeJS.ProcessEnv = process.env): "service" | "respawn" {
  return env.INVOCATION_ID || (env.BRIDGE_SERVICE_MANAGER && env.BRIDGE_SERVICE_MANAGER !== "none") ? "service" : "respawn";
}

/** Starts a bridge in the background the way the installer's fallback does; true when the process could be spawned. */
export function startDetached(execPath: string, args: string[], cwd: string, logPath: string): boolean {
  try {
    const out = openSync(logPath, "a");
    const child = spawn(execPath, args, { cwd, detached: true, stdio: ["ignore", out, out] });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
export const STOP_QUESTION =
  "Tasks are running on this machine. Stop the bridge anyway? Approve stops it and the tasks with it. Deny keeps it running.";

export interface BridgeControlDeps {
  /** Asks the user through the approval card of `taskId` (approve, always, deny or timeout). */
  ask?: (question: string, taskId: string) => Promise<string>;
  report: (id: string, result: Record<string, unknown>) => Promise<boolean>;
  /** Stops the live agents of the running tasks, as far as they can be stopped. */
  interrupt: () => Promise<void>;
  exit: (code: number) => void;
  log?: (m: string) => void;
}

/** Answers one stop or restart control. Never throws: what cannot be done is reported. */
export async function handleBridgeControl(c: BridgeControlMessage, d: BridgeControlDeps): Promise<void> {
  if (c.kind === "bridge.restart") {
    await d.report(c.id, { ok: true, restarted: true });
    d.exit(RESTART_EXIT);
    return;
  }
  if (c.kind !== "bridge.stop") return;
  const taskId = typeof c.payload.taskId === "string" ? c.payload.taskId : "";
  if (taskId) {
    let answer = "timeout";
    try {
      answer = (await d.ask?.(STOP_QUESTION, taskId)) ?? "timeout";
    } catch (e) {
      d.log?.(`[bridge] the stop could not be asked: ${e instanceof Error ? e.message : e}`);
      answer = "error";
    }
    if (answer !== "approve" && answer !== "always") {
      await d.report(c.id, {
        ok: false,
        error: "kept_running",
        message: answer === "error" ? "The bridge could not ask, so it keeps running." : answer === "timeout" ? "Nobody answered, so the bridge keeps running." : "The bridge keeps running.",
      });
      return;
    }
  }
  await d.interrupt();
  await d.report(c.id, { ok: true, stopped: true });
  d.exit(STOP_EXIT);
}
