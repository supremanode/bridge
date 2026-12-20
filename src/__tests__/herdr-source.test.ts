// v4 Block I01: herdr's agents as bridge sessions. A fake herdr stands in for
// the real one: a Unix socket server that speaks the wire protocol of herdr
// 0.9.5 (one JSON object a line, a request a connection), so nothing here
// talks to the herdr on the machine that runs the tests.
import { createServer, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_GONE, DEFAULT_TURN_WAIT_MS, HerdrError, NOT_ATTACHED, SEND_OFF, createHerdrSource, findHerdrSocket, herdrSendEnabled,
  herdrSocketPaths, socketClient, stateOf, toAgent,
  type HerdrClient, type HerdrStatus,
} from "../herdrSource.js";
import { ScreenSync, attachedSessionId, isAttachedConversation, screenEntry, screenTail } from "../sessionSource.js";

type Row = Record<string, unknown> & { pane_id: string; agent_status: HerdrStatus };
type Answer = { result?: unknown; error?: { code: string; message: string } };
type Handler = (params: any) => Answer | Promise<Answer>;

/** The fake: rows of `agent.list`, a screen per pane, the calls it got, and the connections that follow events. */
async function fakeHerdr() {
  const dir = mkdtempSync(join(tmpdir(), "herdr-fake-"));
  const path = join(dir, "herdr.sock");
  const rows = new Map<string, Row>();
  const screens = new Map<string, string>();
  const calls: Array<{ method: string; params: any }> = [];
  const handlers = new Map<string, Handler>();
  let followers: Socket[] = [];
  let connections = 0;
  let closeSubscriptionsAtOnce = false;
  const row = (pane: string) => rows.get(pane) ?? null;
  const defaults: Record<string, Handler> = {
    "agent.list": () => ({ result: { type: "agent_list", agents: [...rows.values()] } }),
    "agent.get": (p) => (row(p.target) ? { result: { type: "agent_info", agent: row(p.target) } } : { error: { code: "agent_not_running", message: "agent is no longer running in the target pane" } }),
    "agent.wait": (p) => defaults["agent.get"](p),
    "agent.read": (p) => ({ result: { type: "pane_read", read: { pane_id: p.target, workspace_id: "w1", tab_id: "w1:t1", source: p.source, format: "text", text: screens.get(p.target) ?? "", revision: 1, truncated: false } } }),
    "agent.prompt": (p) => { rows.set(p.target, { ...row(p.target)!, agent_status: "idle" }); return { result: { type: "agent_prompted", agent: row(p.target) } }; },
    "pane.send_text": () => ({ result: { type: "ok" } }),
    "pane.send_keys": () => ({ result: { type: "ok" } }),
    "agent.send_keys": () => ({ result: { type: "ok" } }),
  };
  const server = createServer((socket) => {
    connections++;
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      calls.push({ method: request.method, params: request.params });
      if (request.method === "events.subscribe" && handlers.has("events.subscribe")) {
        void Promise.resolve(handlers.get("events.subscribe")!(request.params)).then((answer) => {
          socket.write(`${JSON.stringify({ id: request.id, ...answer })}\n`);
          socket.end();
        });
        return;
      }
      if (request.method === "events.subscribe") {
        socket.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
        if (closeSubscriptionsAtOnce) { socket.end(); return; }
        followers.push(socket);
        socket.once("close", () => { followers = followers.filter((s) => s !== socket); });
        return;
      }
      void (async () => {
        const answer = await (handlers.get(request.method) ?? defaults[request.method] ?? (() => ({ error: { code: "unknown_method", message: request.method } })))(request.params);
        socket.write(`${JSON.stringify(answer.error ? { id: request.id, error: answer.error } : { id: request.id, result: answer.result })}\n`);
        socket.end(); // herdr closes a connection after it answers
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    path, calls, rows, screens,
    /** What a method answers from now on; the default answers stand in for the rest. */
    on(method: string, handler: Handler) { handlers.set(method, handler); },
    set(r: Row) { rows.set(r.pane_id, r); },
    remove(pane: string) { rows.delete(pane); },
    push(event: unknown) { for (const s of followers) s.write(`${JSON.stringify(event)}\n`); },
    closeSubscriptionsAtOnce() { closeSubscriptionsAtOnce = true; for (const s of followers) s.end(); },
    followerCount: () => followers.length,
    connections: () => connections,
    methods: () => calls.map((c) => c.method),
    async close() { for (const s of followers) s.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); },
  };
}
type Fake = Awaited<ReturnType<typeof fakeHerdr>>;

const HOME = "/home/ada";
const row = (pane: string, status: HerdrStatus, over: Record<string, unknown> = {}): Row => ({ pane_id: pane, workspace_id: "w1", tab_id: "w1:t1", terminal_id: "t1", focused: false, revision: 3, agent: "pi", agent_status: status, cwd: "/home/ada/code", ...over });

let clock = 1_000_000;
const now = () => clock;
function source(client: HerdrClient, over: { canSend?: boolean; onChange?: () => void; turnWaitMs?: number } = {}) {
  return createHerdrSource({ client, canSend: false, now, ...over });
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); clock = 1_000_000; });
async function fake() { const f = await fakeHerdr(); cleanups.push(() => f.close()); return f; }

describe("where herdr's socket is looked for (I01)", () => {
  it("HERDR_SOCKET_PATH first, then the main socket, then the socket of a named session; nothing repeats", () => {
    const home = mkdtempSync(join(tmpdir(), "herdr-home-"));
    cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, ".config/herdr/sessions/alpha"), { recursive: true });
    mkdirSync(join(home, ".config/herdr/sessions/beta"), { recursive: true });
    writeFileSync(join(home, ".config/herdr/sessions/alpha/herdr.sock"), "");
    writeFileSync(join(home, ".config/herdr/sessions/beta/other.sock"), "");
    expect(herdrSocketPaths({}, home)).toEqual([join(home, ".config/herdr/herdr.sock"), join(home, ".config/herdr/sessions/alpha/herdr.sock"), join(home, ".config/herdr/sessions/beta/other.sock")]);
    expect(herdrSocketPaths({ HERDR_SOCKET_PATH: "/elsewhere/herdr.sock" }, home).slice(0, 2)).toEqual(["/elsewhere/herdr.sock", join(home, ".config/herdr/herdr.sock")]);
    expect(herdrSocketPaths({ HERDR_SOCKET_PATH: "/elsewhere/herdr.sock" }, "/home/nobody")).toEqual(["/elsewhere/herdr.sock", "/home/nobody/.config/herdr/herdr.sock"]);
  });

  it("nothing is attached without a socket, and a file that is not a socket does not count", async () => {
    expect(findHerdrSocket({}, "/home/nobody")).toBeNull();
    const home = mkdtempSync(join(tmpdir(), "herdr-home-"));
    cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, ".config/herdr"), { recursive: true });
    writeFileSync(join(home, ".config/herdr/herdr.sock"), "left behind by a crash");
    expect(findHerdrSocket({}, home)).toBeNull();
    unlinkSync(join(home, ".config/herdr/herdr.sock")); // a socket cannot be made over a file
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(home, ".config/herdr/herdr.sock"), resolve));
    cleanups.push(async () => new Promise<void>((resolve) => server.close(() => resolve())));
    expect(findHerdrSocket({}, home)).toBe(join(home, ".config/herdr/herdr.sock"));
    expect(findHerdrSocket({ HERDR_SOCKET_PATH: join(home, ".config/herdr/herdr.sock") }, "/home/nobody")).toBe(join(home, ".config/herdr/herdr.sock"));
  });

  it("only BRIDGE_HERDR_SEND=1 lets this bridge write to a pane", () => {
    expect(herdrSendEnabled({})).toBe(false);
    expect(herdrSendEnabled({ BRIDGE_HERDR_SEND: "true" })).toBe(false);
    expect(herdrSendEnabled({ BRIDGE_HERDR_SEND: "0" })).toBe(false);
    expect(herdrSendEnabled({ BRIDGE_HERDR_SEND: "1" })).toBe(true);
  });
});

describe("the session list (I01)", () => {
  it("each herdr agent is one session with its state, its folder and its pane; done counts as idle", async () => {
    const f = await fake();
    f.set(row("w1:p5", "working"));
    f.set(row("wA:p1", "blocked", { agent: "claude", cwd: "/srv/site", foreground_cwd: "/srv/site/app" }));
    f.set(row("w2:p1", "done", { agent: "codex" }));
    f.set(row("w2:p2", "unknown", { agent: "cursor" }));
    f.set(row("w3:p1", "idle", { agent: "pi", name: "reviewer", cwd: "/srv/review" }));
    const s = source(socketClient(f.path));
    await s.sync();
    const all = s.sessions();
    expect(all.map((x) => [x.id, x.name, x.agentState, x.status, x.runtime, x.cwd, x.paneId])).toEqual([
      ["herdr-w1-p5", "Pi w1:p5", "working", "busy", "pi", "/home/ada/code", "w1:p5"],
      ["herdr-wA-p1", "Claude Code wA:p1", "blocked", "online", "claude", "/srv/site/app", "wA:p1"],
      ["herdr-w2-p1", "Codex w2:p1", "idle", "idle", "codex", "/home/ada/code", "w2:p1"],
      ["herdr-w2-p2", "Cursor w2:p2", "unknown", "online", "unknown", "/home/ada/code", "w2:p2"],
      ["herdr-w3-p1", "reviewer w3:p1", "idle", "idle", "pi", "/srv/review", "w3:p1"],
    ]);
    expect(all[0]).toMatchObject({ pid: 0, source: "herdr", agentKind: "pi", canSend: false, startedAt: 1_000_000, lastActivity: 1_000_000 });
    // A change of state moves lastActivity; the same state does not.
    clock += 10_000;
    f.set(row("w1:p5", "idle"));
    await s.sync();
    expect(s.sessions()[0]).toMatchObject({ agentState: "idle", status: "idle", startedAt: 1_000_000, lastActivity: 1_010_000 });
    expect(s.sessions()[2].lastActivity).toBe(1_000_000);
  });

  it("lists again with one agent.list a time, drops an agent that is gone, and skips a row without a pane", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    const s = source(socketClient(f.path));
    await Promise.all([s.sync(), s.sync()]);
    expect(f.methods().filter((m) => m === "agent.list")).toHaveLength(1);
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(1);
    f.remove("w1:p5");
    await s.sync();
    expect(s.sessions()).toEqual([]);
    f.set({ ...row("w1:p9", "idle"), pane_id: "" });
    await s.sync();
    expect(s.sessions()).toEqual([]);
  });

  it("a herdr that cannot be reached has no agents any more", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    const s = source(socketClient(f.path));
    await s.sync();
    expect(s.sessions()).toHaveLength(1);
    await f.close();
    cleanups.pop();
    await expect(s.sync()).rejects.toBeInstanceOf(HerdrError);
    expect(s.sessions()).toEqual([]);
  });

  it("the pure pieces: state, ids, conversation ids, rows and the screen's tail", () => {
    expect([stateOf("working"), stateOf("blocked"), stateOf("idle"), stateOf("done"), stateOf("unknown"), stateOf("nonsense")]).toEqual(["working", "blocked", "idle", "idle", "unknown", "unknown"]);
    expect(attachedSessionId("herdr", "w1:p5")).toBe("herdr-w1-p5");
    expect(attachedSessionId("rex", "block:01a2-9")).toBe("rex-block-01a2-9");
    expect(isAttachedConversation("agent-herdr-w1-p5")).toBe(true);
    expect(isAttachedConversation("agent-rex-block-01a2-9")).toBe(true);
    expect(isAttachedConversation("agent-pi-4242")).toBe(false);
    expect(isAttachedConversation(undefined)).toBe(false);
    expect(toAgent({ agent_status: "working" })).toBeNull();
    expect(toAgent(row("w1:p5", "working", { agent_status: "later-version-state" }))).toMatchObject({ paneId: "w1:p5", status: "unknown", kind: "pi", cwd: "/home/ada/code" });
    expect(toAgent({ pane_id: "w1:p5", agent_status: "idle", cwd: null, foreground_cwd: null })).toMatchObject({ cwd: "", kind: null, name: null, display: null });
    expect(screenTail("\n\n  done  \n\n")).toBe("done");
    expect(screenTail("x".repeat(5_000))).toHaveLength(4_000);
  });
});

describe("following the state (I01)", () => {
  it("subscribes once per agent pane, re-subscribes when a pane comes or goes, and pushes a new list on an event", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    let changes = 0;
    const s = source(socketClient(f.path), { onChange: () => { changes++; } });
    await s.sync();
    await s.sync();
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(1);
    const subscriptions = f.calls.find((c) => c.method === "events.subscribe")!.params.subscriptions;
    expect(subscriptions).toEqual([{ type: "pane.agent_status_changed", pane_id: "w1:p5" }, { type: "pane.agent_detected" }, { type: "pane.created" }, { type: "pane.closed" }, { type: "pane.exited" }]);
    // herdr pushes the change; the bridge lists again, which is what it trusts.
    f.set(row("w1:p5", "blocked"));
    f.push({ event: "pane.agent_status_changed", data: { pane_id: "w1:p5", workspace_id: "w1", agent_status: "blocked" } });
    for (let i = 0; i < 20 && changes < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(changes).toBe(1);
    await s.sync();
    expect(s.sessions()[0].agentState).toBe("blocked");
    f.set(row("w1:p6", "working"));
    await s.sync();
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(2);
    expect(f.calls.filter((c) => c.method === "events.subscribe").at(-1)!.params.subscriptions.slice(0, 2)).toEqual([{ type: "pane.agent_status_changed", pane_id: "w1:p5" }, { type: "pane.agent_status_changed", pane_id: "w1:p6" }]);
    expect(f.followerCount()).toBe(1);
    s.stop();
    for (let i = 0; i < 50 && f.followerCount() > 0; i++) await new Promise((r) => setTimeout(r, 10)); // the fake sees the close a tick later
    expect(f.followerCount()).toBe(0);
  });

  it("a herdr that closes the subscription at once is not asked again for half a minute; the list still keeps the state current", async () => {
    const f = await fake();
    f.closeSubscriptionsAtOnce();
    f.set(row("w1:p5", "idle"));
    const s = source(socketClient(f.path));
    await s.sync();
    await new Promise((r) => setTimeout(r, 30)); // herdr's close of the connection arrives just after its answer
    expect(f.followerCount()).toBe(0);
    await s.sync();
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(1);
    clock += 31_000;
    await s.sync();
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(2);
    f.set(row("w1:p5", "working"));
    await s.sync();
    expect(s.sessions()[0].agentState).toBe("working");
  });

  it("a herdr that refuses the subscription: it is said once, the list still keeps the state, and it is asked again after the pause", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    f.on("events.subscribe", () => ({ error: { code: "unknown_method", message: "unknown method: events.subscribe" } }));
    const logs: string[] = [];
    const s = createHerdrSource({ client: socketClient(f.path), canSend: false, now, log: (m) => logs.push(m) });
    await s.sync();
    expect(s.sessions()).toHaveLength(1);
    expect(logs).toEqual(["[herdr] events are not followed here (unknown_method: unknown method: events.subscribe)"]);
    await s.sync();
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(1);
    clock += 31_000;
    f.set(row("w1:p5", "working"));
    await s.sync();
    expect(f.methods().filter((m) => m === "events.subscribe")).toHaveLength(2);
    expect(s.sessions()[0].agentState).toBe("working");
  });
});

describe("reading a pane (I01)", () => {
  it("reads the visible screen as plain text, and keeps it for a while unless the agent changed state", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    f.screens.set("w1:p5", "answer line 1\nanswer line 2\n\n");
    const s = source(socketClient(f.path));
    await s.sync();
    const session = s.sessions()[0];
    expect(await s.screen(session)).toBe("answer line 1\nanswer line 2");
    expect(f.calls.find((c) => c.method === "agent.read")!.params).toEqual({ target: "w1:p5", source: "visible", format: "text", strip_ansi: true });
    f.screens.set("w1:p5", "changed");
    expect(await s.screen(session)).toBe("answer line 1\nanswer line 2");
    expect(await s.screen(session, true)).toBe("changed");
    clock += 16_000;
    f.screens.set("w1:p5", "later");
    expect(await s.screen(session)).toBe("later");
    f.screens.set("w1:p5", "after the change");
    clock += 1_000;
    f.set(row("w1:p5", "blocked"));
    await s.sync();
    expect(await s.screen(s.sessions()[0])).toBe("after the change");
    f.on("agent.read", () => ({ error: { code: "agent_not_running", message: "gone" } }));
    expect(await s.screen(s.sessions()[0], true)).toBe("after the change");
    // A refused read is not retried on the next round: only after the screen pause, or when the agent changes state.
    const reads = () => f.methods().filter((m) => m === "agent.read").length;
    const before = reads();
    expect(await s.screen(s.sessions()[0])).toBe("after the change");
    expect(reads()).toBe(before);
    clock += 16_000;
    expect(await s.screen(s.sessions()[0])).toBe("after the change");
    expect(reads()).toBe(before + 1);
  });
});

describe("a reply from the app (I01)", () => {
  it("is refused while sending is off, and nothing is written to herdr", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    const s = source(socketClient(f.path));
    await s.sync();
    expect(s.canSend).toBe(false);
    expect(await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello")).toEqual({ answer: "", error: SEND_OFF });
    expect(SEND_OFF).toBe("Sending to herdr is off on this machine");
    expect(f.methods().some((m) => m === "agent.prompt" || m.startsWith("pane.send"))).toBe(false);
    await expect(s.interrupt({ sessionName: "Pi w1:p5" })).rejects.toThrow(SEND_OFF);
    expect(f.methods()).not.toContain("agent.send_keys");
  });

  it("goes through agent.prompt, which waits for the agent to settle, and answers with the pane's screen", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    f.screens.set("w1:p5", "Pi\n> hello\n\nHello. Two files changed.\n");
    const s = source(socketClient(f.path), { canSend: true, turnWaitMs: 1_000 });
    await s.sync();
    const r = await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello");
    expect(r).toEqual({ answer: "Pi\n> hello\n\nHello. Two files changed." });
    expect(f.calls.find((c) => c.method === "agent.prompt")!.params).toEqual({ target: "w1:p5", text: "hello", wait: { timeout_ms: 1_000 } });
    expect(f.methods()).toEqual(["agent.list", "events.subscribe", "agent.prompt", "agent.read"]);
    expect(DEFAULT_TURN_WAIT_MS).toBe(240_000);
  });

  it("finds the agent by its session name too, and refuses one that is gone", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    const s = source(socketClient(f.path), { canSend: true });
    await s.sync();
    expect(s.owns("Pi w1:p5")).toBe(true);
    expect(s.owns("Pi w1:p6")).toBe(false);
    expect(s.owns(undefined)).toBe(false);
    f.remove("w1:p5");
    await s.sync();
    expect(await s.reply({ sessionName: "Pi w1:p5" }, "hello")).toEqual({ answer: "", error: AGENT_GONE });
    expect(await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello")).toEqual({ answer: "", error: AGENT_GONE });
    expect(f.methods()).not.toContain("agent.prompt");
  });

  it("to an agent at a dialog: the text goes to the pane as typed, then Enter, then the wait for the agent to settle", async () => {
    const f = await fake();
    f.set(row("wA:p1", "blocked", { agent: "claude" }));
    f.screens.set("wA:p1", "Do you want to proceed?\n❯ 1. Yes\n  2. No");
    f.on("pane.send_keys", (p) => {
      expect(p).toEqual({ pane_id: "wA:p1", keys: ["enter"] });
      f.set(row("wA:p1", "idle", { agent: "claude" }));
      f.screens.set("wA:p1", "Proceeding.\nDone.");
      return { result: { type: "ok" } };
    });
    const s = source(socketClient(f.path), { canSend: true, turnWaitMs: 5_000 });
    await s.sync();
    const r = await s.reply({ conversationId: "agent-herdr-wA-p1" }, "1");
    expect(r).toEqual({ answer: "Proceeding.\nDone." });
    expect(f.calls.filter((c) => c.method.startsWith("pane.send")).map((c) => [c.method, c.params])).toEqual([["pane.send_text", { pane_id: "wA:p1", text: "1" }], ["pane.send_keys", { pane_id: "wA:p1", keys: ["enter"] }]]);
    expect(f.methods()).not.toContain("agent.prompt");
    expect(f.methods().slice(-3)).toEqual(["agent.get", "agent.wait", "agent.read"]);
    expect(f.calls.find((c) => c.method === "agent.wait")!.params.target).toBe("wA:p1");
  });

  it("an agent that comes to its next dialog before the wait ends: the answer says it is waiting, with its screen", async () => {
    const f = await fake();
    f.set(row("wA:p1", "blocked", { agent: "claude" }));
    f.screens.set("wA:p1", "Allow this edit?");
    f.on("agent.get", () => ({ result: { type: "agent_info", agent: row("wA:p1", "idle", { agent: "claude" }) } })); // the first dialog closed
    f.on("agent.wait", () => ({ result: { type: "agent_info", agent: row("wA:p1", "blocked", { agent: "claude" }) } })); // and the agent came to its next
    const s = source(socketClient(f.path), { canSend: true });
    await s.sync();
    const r = await s.reply({ sessionName: "Claude Code wA:p1" }, "yes");
    expect(r).toEqual({ answer: "The agent is waiting at a dialog in herdr. Screen text:\n\nAllow this edit?" });
  });

  it("an agent that reached a dialog between the list and the prompt: herdr refuses the prompt, so the pane path takes it", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    f.on("agent.prompt", () => ({ error: { code: "agent_blocked", message: "agent is blocked" } }));
    f.on("pane.send_keys", () => { f.set(row("w1:p5", "blocked")); f.screens.set("w1:p5", "Proceed? 1. Yes  2. No"); return { result: { type: "ok" } }; });
    // The dialog closes half a second later: the bridge looks again until it did.
    let looks = 0;
    f.on("agent.get", () => { if (++looks > 1) f.set(row("w1:p5", "idle")); return { result: { type: "agent_info", agent: f.rows.get("w1:p5") } }; });
    const s = source(socketClient(f.path), { canSend: true });
    await s.sync();
    const r = await s.reply({ conversationId: "agent-herdr-w1-p5" }, "yes");
    expect(r).toEqual({ answer: "Proceed? 1. Yes  2. No" });
    expect(f.calls.filter((c) => c.method.startsWith("pane.send")).map((c) => c.method)).toEqual(["pane.send_text", "pane.send_keys"]);
    expect(f.methods().filter((m) => m === "agent.prompt")).toHaveLength(1);
    expect(f.methods().filter((m) => m === "agent.get")).toHaveLength(2);
  });

  it("a prompt herdr did not see start, or an agent still working when the wait ends: the screen goes out with a note", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    f.screens.set("w1:p5", "screen now");
    f.on("agent.prompt", () => ({ error: { code: "agent_prompt_stalled", message: "no activity" } }));
    let s = source(socketClient(f.path), { canSend: true });
    await s.sync();
    expect(await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello")).toEqual({ answer: "herdr did not see the agent start working. Screen text:\n\nscreen now" });
    f.on("agent.prompt", () => ({ error: { code: "timeout", message: "timed out waiting for agent status" } }));
    s = source(socketClient(f.path), { canSend: true, turnWaitMs: 240_000 });
    await s.sync();
    expect(await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello")).toEqual({ answer: "The agent is still working in herdr after 240 seconds. Screen text:\n\nscreen now" });
    f.on("agent.read", () => ({ result: { type: "pane_read", read: { text: "" } } }));
    expect((await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello")).answer).toContain("herdr shows no screen text for this agent.");
  });

  it("another refusal of herdr's is passed on with its code, and nothing is retried", async () => {
    const f = await fake();
    f.set(row("w1:p5", "idle"));
    f.on("agent.prompt", () => ({ error: { code: "agent_not_running", message: "agent is no longer running in the target pane" } }));
    const s = source(socketClient(f.path), { canSend: true });
    await s.sync();
    expect(await s.reply({ conversationId: "agent-herdr-w1-p5" }, "hello")).toEqual({ answer: "", error: "herdr did not take the message (agent_not_running: agent is no longer running in the target pane)" });
    expect(f.methods().filter((m) => m === "agent.prompt")).toHaveLength(1);
  });

  it("Stop sends Escape to the agent's pane, once sending is on", async () => {
    const f = await fake();
    f.set(row("w1:p5", "working"));
    const s = source(socketClient(f.path), { canSend: true });
    await s.sync();
    await s.interrupt({ conversationId: "agent-herdr-w1-p5" });
    expect(f.calls.find((c) => c.method === "agent.send_keys")!.params).toEqual({ target: "w1:p5", keys: ["esc"] });
    await expect(s.interrupt({ sessionName: "no such session" })).rejects.toThrow(AGENT_GONE);
  });
});

describe("the wire (I01)", () => {
  it("one request a connection, one JSON object a line, the id echoed; an error answer rejects with its code", async () => {
    const f = await fake();
    f.on("ping", () => ({ error: { code: "server_unavailable", message: "herdr is shutting down" } }));
    const client = socketClient(f.path);
    expect(await client.call("agent.list", {})).toEqual({ type: "agent_list", agents: [] });
    await expect(client.call("ping", {})).rejects.toMatchObject({ code: "server_unavailable", message: "herdr is shutting down" });
    await expect(client.call("no.such_method", { a: 1 })).rejects.toMatchObject({ code: "unknown_method" });
    expect(f.connections()).toBe(3);
    await expect(socketClient(`${f.path}.missing`).call("agent.list", {})).rejects.toMatchObject({ code: "socket" });
  });

  it("a herdr that never answers is given up after the timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-mute-"));
    const path = join(dir, "herdr.sock");
    const server = createServer((socket) => { socket.on("data", () => {}); /* takes the request and says nothing */ });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
    const started = Date.now();
    await expect(socketClient(path).call("agent.list", {}, 200)).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });
});

describe("the screen in the history push (I01)", () => {
  it("goes out when the text changed, then as a keep-alive once a minute, with the time of its last change", () => {
    const sync = new ScreenSync(now);
    expect(sync.plan("Pi w1:p5", "one", 60_000)).toEqual({ kind: "push", ts: clock });
    sync.accepted("Pi w1:p5", "one");
    expect(sync.plan("Pi w1:p5", "one", 60_000)).toEqual({ kind: "skip", ts: clock });
    clock += 60_000;
    expect(sync.plan("Pi w1:p5", "one", 60_000)).toEqual({ kind: "keep-alive", ts: 1_000_000 });
    clock += 1_000;
    expect(sync.plan("Pi w1:p5", "two", 60_000)).toEqual({ kind: "push", ts: clock });
    sync.keepOnly([]);
    expect(sync.plan("Pi w1:p5", "two", 60_000)).toEqual({ kind: "push", ts: clock });
    expect(screenEntry("Pi w1:p5", "two", clock)).toEqual({ sessionName: "Pi w1:p5", messages: [{ role: "assistant", text: "two", ts: clock }] });
  });

  it("the bridge pushes attached sessions with the others, their screens as history, and routes their replies and Stops away from the native paths", async () => {
    const { readFileSync } = await import("node:fs");
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index).toContain("attachSources();");
    expect(index).toContain("const attached = await syncAttached();");
    expect(index).toContain("body: JSON.stringify({ sessions: all, tailnet, agentModels: models }),");
    expect(index).toContain("canSend: herdrSendEnabled()");
    expect(index).toContain("if (attached || isAttachedConversation(task.conversationId)) {");
    expect(index).toContain("const reply = attached ? await attached.reply(task, String(task.prompt ?? \"\")) : { answer: \"\", error: notAttached(task.conversationId) };");
    expect(index).toContain("if (source) return source.interrupt({ sessionName: name });");
    expect(index).toContain("entries.push(screenEntry(name, text, plan.ts));");
    expect(index).toContain("for (const source of attachedSources) source.stop?.();");
    expect(NOT_ATTACHED).toContain("not running on this machine");
  });
});
