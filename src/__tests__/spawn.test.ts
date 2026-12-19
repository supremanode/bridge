// v4 Block M02: a spawn control message starts an agent on this machine through
// the same path a task uses, in a folder the bridge may work in, and reports the
// new session back. A fake harness stands in for the real one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startLoops, parseControls, parsePollReply } from "../loops.js";
import { acpPresetId, harnessProblem, insideRoots, runSpawn, SESSION_HARNESSES, workspaceRoots, type SpawnDeps } from "../spawn.js";

const HOME = "/home/ada";
const ROOTS = [HOME, "/srv/work"];

function deps(over: Partial<SpawnDeps> = {}): SpawnDeps & { sent: unknown[]; started: unknown[]; acp: unknown[]; opened: unknown[] } {
  const calls = { sent: [] as unknown[], started: [] as unknown[], acp: [] as unknown[], opened: [] as unknown[] };
  return {
    home: HOME,
    roots: ROOTS,
    detected: ["claude-code", "codex", "opencode", "pi"],
    acpAgents: ["qwen", "opencode"],
    send: async (o) => { calls.sent.push(o); return { answer: "ok", sessionId: "s-1", sessionName: "spawned" }; },
    conversationOf: () => ({ sessionId: "s-1", sessionName: "spawned" }),
    startConversation: (o) => { calls.started.push(o); },
    runAcp: async (o) => { calls.acp.push(o); return { answer: "ok", sessionId: "acp-1" }; },
    openWorktree: async (o) => { calls.opened.push(o); const id = o.taskId.replace("spawn-", ""); const path = `/srv/work/site/.suprema/wt/${id}`; return { ok: true, branch: `suprema/${o.taskId}`, path }; },
    ...over,
    ...calls,
  };
}

describe("the workspace roots (M02)", () => {
  it("come from BRIDGE_WORKSPACE_ROOTS, with ~ expanded; the home folder when unset", () => {
    expect(workspaceRoots({ BRIDGE_WORKSPACE_ROOTS: `~/code${pathDelim()} /srv/work ` }, HOME)).toEqual([`${HOME}/code`, "/srv/work"]);
    expect(workspaceRoots({}, HOME)).toEqual([HOME]);
    expect(workspaceRoots({ BRIDGE_WORKSPACE_ROOTS: "  " }, HOME)).toEqual([HOME]);
  });

  it("a folder inside a root is allowed: the root itself, a tilde path, a deep child; a sibling with the same prefix is not", () => {
    expect(insideRoots("~", ROOTS, HOME)).toBe(true);
    expect(insideRoots("~/code/app", ROOTS, HOME)).toBe(true);
    expect(insideRoots("/srv/work", ROOTS, HOME)).toBe(true);
    expect(insideRoots("/srv/work/a/b", ROOTS, HOME)).toBe(true);
    expect(insideRoots("/srv/workflow", ROOTS, HOME)).toBe(false);
    expect(insideRoots("/etc", ROOTS, HOME)).toBe(false);
    expect(insideRoots("/srv/work/../etc", ROOTS, HOME)).toBe(false);
  });
});

function pathDelim(): string {
  return process.platform === "win32" ? ";" : ":";
}

describe("which agents this machine can start (M02)", () => {
  it("an agent that is not detected here is refused, and so is one that only runs tasks one at a time", () => {
    expect(harnessProblem("claude-code", ["claude-code"], [])).toBeNull();
    expect(harnessProblem("gpt", ["claude-code"], [])).toBe("harness_not_detected");
    expect(harnessProblem("opencode", ["opencode"], [])).toBe("not_a_session_agent");
    expect(SESSION_HARNESSES.has("opencode")).toBe(false);
  });

  it("an acp agent is started through its preset, which must have answered on this machine", () => {
    expect(acpPresetId("acp:qwen")).toBe("qwen");
    expect(acpPresetId("claude-code")).toBeNull();
    expect(harnessProblem("acp:qwen", [], ["qwen"])).toBeNull();
    expect(harnessProblem("acp:goose", ["claude-code"], ["qwen"])).toBe("harness_not_detected");
  });
});

describe("runSpawn (M02)", () => {
  it("refuses a folder outside the roots before anything starts", async () => {
    const d = deps();
    const r = await runSpawn("c1", { harness: "claude-code", folder: "/etc/passwd" }, d);
    expect(r).toMatchObject({ ok: false, error: "folder_outside_roots" });
    expect(d.sent).toEqual([]);
    expect(d.acp).toEqual([]);
    expect(d.opened).toEqual([]);
  });

  it("refuses an agent that is not detected on this machine", async () => {
    const d = deps();
    const r = await runSpawn("c1", { harness: "aider", folder: "~/code" }, d);
    expect(r).toEqual({ ok: false, error: "harness_not_detected", message: "aider is not installed on this machine." });
    expect(d.sent).toEqual([]);
  });

  it("starts a native agent through sendToAgent in its own conversation, with the folder, the model and the first message", async () => {
    const d = deps();
    const r = await runSpawn("c1", { harness: "codex", folder: "~/code/site", model: "gpt-5", firstMessage: " List the tests ", approvals: "all" }, d);
    expect(r).toEqual({
      ok: true,
      session: { conversationId: "spawn:c1", harness: "codex", cwd: `${HOME}/code/site`, sessionId: "s-1", sessionName: "spawned" },
    });
    expect(d.sent).toEqual([{ conversationId: "spawn:c1", message: "List the tests", cwd: `${HOME}/code/site`, harness: "codex", model: "gpt-5", approvals: "all" }]);
    expect(d.started).toEqual([]);
  });

  it("runs with the Approvals mode the relay sent; a missing or unknown mode asks (audit 18 Dec)", async () => {
    for (const [sent, used] of [[undefined, "ask"], ["bogus", "ask"], ["machine", "machine"], ["all", "all"]] as const) {
      const d = deps();
      await runSpawn("c1", { harness: "codex", folder: "~/code", firstMessage: "hi", ...(sent ? { approvals: sent } : {}) }, d);
      expect((d.sent[0] as { approvals: string }).approvals).toBe(used);
      const a = deps();
      await runSpawn("c1", { harness: "acp:qwen", folder: "~/code", firstMessage: "hi", ...(sent ? { approvals: sent } : {}) }, a);
      expect((a.acp[0] as { approvals: string }).approvals).toBe(used);
    }
  });

  it("the relay's task for the first turn goes to the agent, so its approval cards have somewhere to go (ask mode)", async () => {
    const d = deps();
    await runSpawn("c1", { harness: "claude-code", folder: "~/code", firstMessage: "hi", approvals: "ask", taskId: "carrier-1" }, d);
    expect(d.sent).toEqual([{ conversationId: "spawn:c1", message: "hi", cwd: `${HOME}/code`, harness: "claude-code", approvals: "ask", taskId: "carrier-1" }]);
    const a = deps();
    await runSpawn("c2", { harness: "acp:qwen", folder: "~/code", firstMessage: "hi", approvals: "ask", taskId: "carrier-2" }, a);
    expect(a.acp).toEqual([{ id: "carrier-2", harness: "acp:qwen", prompt: "hi", cwd: `${HOME}/code`, approvals: "ask" }]);
    // Anything but a non-empty string is no task.
    const n = deps();
    await runSpawn("c3", { harness: "codex", folder: "~/code", firstMessage: "hi", taskId: 7 }, n);
    await runSpawn("c4", { harness: "codex", folder: "~/code", firstMessage: "hi", taskId: "../../home/x/.bashrc" }, n);
    expect(n.sent[0]).not.toHaveProperty("taskId");
    expect(n.sent[1]).not.toHaveProperty("taskId");
  });

  it("without a first message the conversation is opened and nothing runs", async () => {
    const d = deps();
    const r = await runSpawn("c2", { harness: "claude-code", folder: "/srv/work" }, d);
    expect(r).toMatchObject({ ok: true, session: { conversationId: "spawn:c2", harness: "claude-code", cwd: "/srv/work" } });
    expect(d.sent).toEqual([]);
    expect(d.started).toEqual([{ conversationId: "spawn:c2", harness: "claude-code", cwd: "/srv/work" }]);
  });

  it("on a new worktree the agent runs on the branch, and the branch is reported", async () => {
    const d = deps();
    const r = await runSpawn("c3", { harness: "pi", folder: "/srv/work/site", firstMessage: "hi", worktree: true }, d);
    const worktree = { branch: "suprema/spawn-c3", path: "/srv/work/site/.suprema/wt/c3", repo: "/srv/work/site" };
    expect(r).toMatchObject({ ok: true, session: { cwd: worktree.path, worktree } });
    expect(d.opened).toEqual([{ taskId: "spawn-c3", repo: "/srv/work/site" }]);
    expect((d.sent[0] as { cwd: string }).cwd).toBe(worktree.path);
  });

  it("a worktree that cannot be opened refuses the spawn", async () => {
    const d = deps({ openWorktree: async () => ({ ok: false, error: "not a git repo" }) });
    const r = await runSpawn("c4", { harness: "pi", folder: "/srv/work/site", firstMessage: "hi", worktree: true }, d);
    expect(r).toEqual({ ok: false, error: "worktree_failed", message: "not a git repo" });
    expect(d.sent).toEqual([]);
  });

  it("an acp agent runs through runAcpTask and reports its session id; it needs a first message", async () => {
    const d = deps();
    const r = await runSpawn("c5", { harness: "acp:qwen", folder: "~/code", firstMessage: "hello" }, d);
    expect(r).toEqual({ ok: true, session: { harness: "acp:qwen", cwd: `${HOME}/code`, sessionId: "acp-1" } });
    expect(d.acp).toEqual([{ id: "spawn-c5", harness: "acp:qwen", prompt: "hello", cwd: `${HOME}/code`, approvals: "ask" }]);
    expect(d.sent).toEqual([]);
    const none = await runSpawn("c6", { harness: "acp:qwen", folder: "~/code" }, d);
    expect(none).toEqual({ ok: false, error: "first_message_needed", message: "acp:qwen needs a first message to start." });
  });

  it("a harness that fails is reported, not thrown", async () => {
    const d = deps({ send: async () => ({ answer: "", error: "claude: command not found" }) });
    const r = await runSpawn("c7", { harness: "claude-code", folder: "~/code", firstMessage: "hi" }, d);
    expect(r).toEqual({ ok: false, error: "spawn_failed", message: "claude: command not found" });
  });
});

describe("control messages on the poll loop (M02)", () => {
  it("parsePollReply keeps the controls that have an id and a kind", () => {
    expect(parseControls({ controls: [{ id: "a", kind: "spawn", payload: { harness: "codex" } }, { id: "", kind: "spawn" }, "junk", { id: "b", kind: "bridge.stop" }] })).toEqual([
      { id: "a", kind: "spawn", payload: { harness: "codex" } },
      { id: "b", kind: "bridge.stop", payload: {} },
    ]);
    expect(parseControls({})).toEqual([]);
    expect(parseControls(null)).toEqual([]);
    const r = parsePollReply({ id: "t1", controls: [{ id: "a", kind: "spawn" }] }, "1");
    expect(r?.task.id).toBe("t1");
    expect(r?.controls).toEqual([{ id: "a", kind: "spawn", payload: {} }]);
  });

  it("goes to control() before the task of the same answer, and a control that throws does not stop the loop", async () => {
    const order: string[] = [];
    const replies = [
      parsePollReply({ id: "t1", controls: [{ id: "a", kind: "spawn" }, { id: "b", kind: "bridge.restart" }] }, "1"),
      parsePollReply({ id: "t2" }, "1"),
    ];
    const loops = startLoops({
      poll: async () => replies.shift() ?? null,
      runTask: async (t: any) => { order.push(`task:${t.id}`); if (t.id === "t2") loops.stop(); },
      interrupt: async () => {},
      interruptPoll: async () => [],
      interruptsInPoll: () => true,
      legacyPollMs: () => 1_000,
      isBusy: () => false,
      pushSessions: async () => {},
      pushHistory: async () => {},
      control: async (c) => { order.push(`control:${c.id}`); if (c.id === "a") throw new Error("relay gone"); },
      timings: { pollGapMs: 5, sessionsEveryMs: 10_000, historyEveryMs: 10_000, historyStartDelayMs: 10_000 },
    });
    await new Promise((r) => setTimeout(r, 400));
    loops.stop();
    expect(order).toEqual(["control:a", "control:b", "task:t1", "task:t2"]);
  });

  it("the bridge wires the spawn to its own agent paths and tells the relay its workspace roots", () => {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(src).toContain("control: handleControl,");
    expect(src).toContain("runAcp: (o) => runAcpTask({ id: o.id, harness: o.harness, prompt: o.prompt, approvals: o.approvals }, o.cwd)");
    expect(src).toContain("send: (o) => sendToAgent({ ...o, relayUrl: RELAY_URL, authHeaders: authHeaders() })");
    expect(src).toContain("workspaceRoots: workspaceRoots(),");
    expect(src).toContain("/api/machines/control-result");
  });
});
