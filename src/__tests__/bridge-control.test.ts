// v4 Block M05: the bridge's answer to stop and restart from the app. A fake
// relay stands in for the real one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handleBridgeControl, RESTART_EXIT, STOP_EXIT, STOP_QUESTION, restartMode, type BridgeControlDeps } from "../bridgeControl.js";

function deps(over: Partial<BridgeControlDeps> = {}) {
  const calls: string[] = [];
  const d: BridgeControlDeps = {
    ask: async (question, taskId) => { calls.push(`ask:${taskId}:${question}`); return "approve"; },
    report: async (id, result) => { calls.push(`report:${id}:${JSON.stringify(result)}`); return true; },
    interrupt: async () => { calls.push("interrupt"); },
    exit: (code) => { calls.push(`exit:${code}`); },
    ...over,
  };
  return { d, calls };
}

const STOP = { id: "c1", kind: "bridge.stop", payload: {} };
const STOP_ASKING = { id: "c1", kind: "bridge.stop", payload: { taskId: "task-9", running: 2 } };
const RESTART = { id: "c2", kind: "bridge.restart", payload: {} };

describe("restart (M05)", () => {
  it("reports, then exits with 75 so the service manager starts the bridge again; nothing is asked or interrupted", async () => {
    const { d, calls } = deps();
    await handleBridgeControl(RESTART, d);
    expect(calls).toEqual([`report:c2:{"ok":true,"restarted":true}`, `exit:${RESTART_EXIT}`]);
    expect(RESTART_EXIT).toBe(75);
  });
});

describe("stop (M05)", () => {
  it("with no task running: nothing is asked, the live agents are stopped, it reports stopped, and it exits with 0", async () => {
    const { d, calls } = deps();
    await handleBridgeControl(STOP, d);
    expect(calls).toEqual(["interrupt", `report:c1:{"ok":true,"stopped":true}`, `exit:${STOP_EXIT}`]);
    expect(STOP_EXIT).toBe(0);
  });

  it("while tasks run: asks through the approval card of the task the relay named, and stops only on Approve", async () => {
    const { d, calls } = deps();
    await handleBridgeControl(STOP_ASKING, d);
    expect(calls).toEqual([`ask:task-9:${STOP_QUESTION}`, "interrupt", `report:c1:{"ok":true,"stopped":true}`, `exit:${STOP_EXIT}`]);
    expect(STOP_QUESTION).toContain("Approve");
    expect(STOP_QUESTION).toContain("Deny");
    const always = deps({ ask: async () => "always" });
    await handleBridgeControl(STOP_ASKING, always.d);
    expect(always.calls.at(-1)).toBe("exit:0");
  });

  it("on Deny: reports that it keeps running, and goes on", async () => {
    const asked: string[] = [];
    const { d, calls } = deps({ ask: async (question, taskId) => { asked.push(`${taskId}:${question}`); return "deny"; } });
    await handleBridgeControl(STOP_ASKING, d);
    expect(asked).toEqual([`task-9:${STOP_QUESTION}`]);
    expect(calls).toEqual([`report:c1:{"ok":false,"error":"kept_running","message":"The bridge keeps running."}`]);
  });

  it("when nobody answers, or the question cannot be asked: it keeps running", async () => {
    const quiet = deps({ ask: async () => "timeout" });
    await handleBridgeControl(STOP_ASKING, quiet.d);
    expect(quiet.calls[0]).toContain("Nobody answered, so the bridge keeps running.");
    const broken = deps({ ask: async () => { throw new Error("agent-question 404"); } });
    await handleBridgeControl(STOP_ASKING, broken.d);
    expect(broken.calls[0]).toContain("The bridge could not ask, so it keeps running.");
    const none = deps({ ask: undefined });
    await handleBridgeControl(STOP_ASKING, none.d);
    expect(none.calls[0]).toContain("Nobody answered");
    expect(none.calls.some((c) => c.startsWith("exit"))).toBe(false);
  });

  it("an unknown control does nothing", async () => {
    const { d, calls } = deps();
    await handleBridgeControl({ id: "x", kind: "bridge.ping", payload: {} }, d);
    expect(calls).toEqual([]);
  });
});

describe("the bridge and its installer (M05)", () => {
  it("wires the stop and restart to the relay's approval card, the running tasks, and the exit", () => {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(src).toContain("runningTasks.set(task.id, task);");
    expect(src).toContain("runningTasks.delete(task.id);");
    expect(src).toContain("ask: (question, taskId) => createAsk({ relayUrl: RELAY_URL, taskId, headers: authHeaders()");
    expect(src).toContain("for (const task of runningTasks.values()) if (task.sessionName) await forwardInterrupt(task.sessionName);");
    expect(src).toContain("process.exit(code);");
  });

  it("the systemd unit restarts the bridge only when it exits with a failure: exit 0 stays down, exit 75 comes back", () => {
    const sh = readFileSync(new URL("../../install.sh", import.meta.url), "utf8");
    expect(sh).toContain("Restart=on-failure");
    expect(sh).toContain("exits with code 0");
    expect(sh).toContain("exits with code 75");
  });
});

describe("who brings the bridge back (M05, 18 Dec)", () => {
  it("under systemd, or with a manager named, exit 75 is left to the manager", () => {
    expect(restartMode({ INVOCATION_ID: "abc" })).toBe("service");
    expect(restartMode({ BRIDGE_SERVICE_MANAGER: "launchd" })).toBe("service");
  });
  it("started by hand there is nobody to restart it, so the bridge starts its own replacement", () => {
    expect(restartMode({})).toBe("respawn");
    expect(restartMode({ BRIDGE_SERVICE_MANAGER: "none" })).toBe("respawn");
  });
  it("the installer's `suprema` command offers `start`, and a restart without a manager starts the replacement before exiting", () => {
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index).toContain('if (arg[0] === "start")');
    expect(index).toContain('restartMode() === "respawn"');
    expect(index).toContain("startDetached(process.execPath, process.argv.slice(1)");
  });
});
