// v4 Block I02: Rex's agents as bridge sessions. Rex is not installed where
// this was built, so a fake `rex` on PATH (fake-rex.mjs) stands in for it: the
// bridge runs the real command line, the way it will on a machine with Rex.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_GONE, DEFAULT_TURN_WAIT_MS, NOT_ATTACHED, SEND_OFF, blocksOf, cliRunner, createRexSource, localServerOnly, overUnixSocket, probeRex,
  recordsOf, rexSendEnabled, sessionsOf, statusOf, windowBlocksOf, type RexRun,
} from "../rexSource.js";

const WHOAMI = "you: uid 1000 over unix, acting as admin\nendpoint: unix:///run/user/1000/rex\nlistener: unix:///run/user/1000/rex (unix, peer_credentials, primary)\npid: 91398\nversion: 0.1.0-preview.25\napi: revision 24 (supports 0 to 24)\nexit-empty: false\nsessions: 2\ntailscale: disabled\n";
const block = (id: string, records: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) => ({ block_id: id, label: "cli", cwd: "/srv/app", records, screen: "Rex 0.1.0\n> hello\n\nHello. Two files changed.\n", ...over });
const session = (id: string, label: string, blocks: unknown[]) => ({ session_id: id, label, windows: [{ label: "tab", blocks }] });
// The last six hex characters of a block id are what the session's name ends in, so the tails differ here.
const B1 = "block:01a22b80-4043-7130-8d34-b107fc669b60";
const B2 = "block:98e116ab-aaaa-7130-8d34-b107fc6690f2";
const B4 = "block:5f5f5f00-1111-7130-8d34-b107fc66a1b2";
const SCREEN = "Rex 0.1.0\n> hello\n\nHello. Two files changed.";

let clock = 1_000_000;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); clock = 1_000_000; });

/** The fake Rex on PATH: its state, its log of calls, and the environment a bridge would run it in. */
function fakeRex(over: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "rex-fake-"));
  cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  mkdirSync(bin);
  const rex = join(bin, "rex");
  writeFileSync(rex, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fake-rex.mjs", import.meta.url))}" "$@"\n`);
  chmodSync(rex, 0o755);
  const state: Record<string, any> = { whoami: WHOAMI, lsBlocks: true, sessions: [] as any[], settle: { to: "idle", afterMs: 60 }, ...structuredClone(over) };
  const save = () => writeFileSync(join(home, "state.json"), JSON.stringify(state));
  save();
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_REX_HOME: home };
  return {
    env, state, save, rex,
    calls: (): string[][] => {
      try { return readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
    },
  };
}
type Fake = ReturnType<typeof fakeRex>;

function source(f: Fake, over: { canSend?: boolean; turnWaitMs?: number; pollMs?: number } = {}) {
  return createRexSource({ run: cliRunner(f.env), canSend: false, now: () => clock, pollMs: 20, ...over });
}
const idle = (app: string) => [{ state: "idle", app }];

describe("what the bridge reads before it attaches (I02)", () => {
  it("only a local server: REX_SERVER unset, or a Unix socket", () => {
    expect(localServerOnly({})).toBe(true);
    expect(localServerOnly({ REX_SERVER: "unix:///run/user/1000/rex" })).toBe(true);
    expect(localServerOnly({ REX_SERVER: "/run/rex/server.sock" })).toBe(true);
    expect(localServerOnly({ REX_SERVER: "ssh://user@host" })).toBe(false);
    expect(localServerOnly({ REX_SERVER: "tcp://10.0.0.5:7297" })).toBe(false);
  });

  it("only BRIDGE_REX_SEND=1 lets this bridge write to a block", () => {
    expect(rexSendEnabled({})).toBe(false);
    expect(rexSendEnabled({ BRIDGE_REX_SEND: "true" })).toBe(false);
    expect(rexSendEnabled({ BRIDGE_REX_SEND: "1" })).toBe(true);
  });

  it("`rex whoami` says how the server is reached, as text or as JSON", () => {
    expect(overUnixSocket(WHOAMI)).toBe(true);
    expect(overUnixSocket('{"endpoint":"unix:///run/rex/server.sock"}')).toBe(true);
    expect(overUnixSocket("you: uid 501 over tcp\nendpoint: tcp://10.0.0.5:7297\n")).toBe(false);
    expect(overUnixSocket("you: uid 501 over ssh\nendpoint: ssh://user@host")).toBe(false);
    expect(overUnixSocket("{not json")).toBe(false);
    expect(overUnixSocket("")).toBe(false);
  });

  it("the shapes of the command line: sessions, blocks in the listing or window by window, records, and what they say", () => {
    const ls = JSON.stringify({ sessions: [session("session:aaaa", "work", [block(B1, [])]), { session_id: "session:bbbb" }] });
    expect(sessionsOf(ls).map((s) => [s.sessionId, s.label, s.blocks.length])).toEqual([["session:aaaa", "work", 1], ["session:bbbb", "session:bbbb", 0]]);
    expect(sessionsOf("not json")).toEqual([]);
    expect(blocksOf({ blocks: [{ id: "block:x", cwd: "/srv" }, { label: "no id" }] }, "s", "w")).toEqual([{ sessionId: "s", sessionLabel: "w", blockId: "block:x", label: null, cwd: "/srv" }]);
    expect(windowBlocksOf(JSON.stringify({ windows: [{ blocks: [{ block_id: "block:y", label: "tests" }] }] }), "s", "w")).toEqual([{ sessionId: "s", sessionLabel: "w", blockId: "block:y", label: "tests", cwd: "" }]);
    expect(recordsOf(JSON.stringify({ records: [{ state: "blocked", kind: "permission", app: "terraform", msg: "Apply?" }] }))).toEqual([{ state: "blocked", kind: "permission", app: "terraform", effective_app: null, msg: "Apply?" }]);
    expect(recordsOf(JSON.stringify([{ state: "idle" }]))).toEqual([{ state: "idle", kind: null, app: null, effective_app: null, msg: null }]);
    expect(recordsOf("nope")).toEqual([]);
    expect(statusOf([])).toBeNull();
    expect(statusOf([{ state: "clear" }])).toEqual({ state: "unknown", app: null, message: null });
    expect(statusOf([{ state: "idle" }, { state: "working" }])).toEqual({ state: "working", app: null, message: null });
    expect(statusOf([{ state: "done", app: "claude" }, { state: "blocked", kind: "question", effective_app: "codex", app: "wrapper", msg: "Which?" }])).toEqual({ state: "blocked", app: "codex", message: "Which?" });
    expect(statusOf([{ state: "error", app: "pi" }])).toEqual({ state: "idle", app: "pi", message: null });
    expect(statusOf([{ state: "done", app: "claude" }])?.state).toBe("idle");
  });
});

describe("the command line (I02)", () => {
  it("runs the rex on PATH and answers its exit code and output; without a rex it says so", async () => {
    const f = fakeRex();
    expect(await cliRunner(f.env)(["whoami"])).toEqual({ code: 0, stdout: WHOAMI, stderr: "" });
    expect(f.calls()).toEqual([["whoami"]]);
    const empty = mkdtempSync(join(tmpdir(), "rex-empty-"));
    cleanups.push(async () => rmSync(empty, { recursive: true, force: true }));
    await expect(cliRunner({ ...f.env, PATH: empty })(["whoami"])).rejects.toMatchObject({ code: "no_rex" });
  });

  it("a command killed at its timeout counts as Rex's own 1 (failure or timeout)", async () => {
    const f = fakeRex();
    const started = Date.now();
    expect(await cliRunner(f.env)(["hang"], 200)).toMatchObject({ code: 1 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it("the probe before attaching: the endpoint when the server is local, the reason when it is not", async () => {
    const f = fakeRex();
    expect(await probeRex(cliRunner(f.env))).toEqual({ ok: true, endpoint: "unix:///run/user/1000/rex" });
    const remote = fakeRex({ whoami: "you: uid 501 over tcp\nendpoint: tcp://10.0.0.5:7297\n" });
    const r = await probeRex(cliRunner(remote.env));
    expect(r.ok).toBe(false);
    expect(r.problem).toContain("not the local one");
    const run: RexRun = async () => ({ code: 4, stdout: "", stderr: "server unreachable" });
    expect(await probeRex(run)).toEqual({ ok: false, problem: "rex whoami exited with 4: server unreachable" });
  });
});

describe("the session list (I02)", () => {
  it("each block that reported a state is one session: its state, folder, the app, and a name that ends in a short id", async () => {
    const f = fakeRex({ sessions: [
      session("session:aaaa", "work", [
        block(B1, [{ state: "working", app: "claude" }]),
        block(B2, [{ state: "blocked", kind: "permission", app: "codex", msg: "Allow?" }], { label: "tests", cwd: "/srv/tests" }),
        block("block:00000000-0000-0000-0000-000000000000", []), // a shell: no record, so not an agent
      ]),
      session("session:bbbb", "other", [block(B4, [{ state: "done" }], { label: "build" })]),
    ] });
    const s = source(f);
    await s.sync();
    expect(s.sessions().map((x) => [x.id, x.name, x.agentState, x.status, x.runtime, x.cwd, x.paneId, x.agentKind])).toEqual([
      ["rex-block-01a22b80-4043-7130-8d34-b107fc669b60", "Claude Code 669b60", "working", "busy", "claude", "/srv/app", B1, "claude"],
      ["rex-block-98e116ab-aaaa-7130-8d34-b107fc6690f2", "Codex 6690f2", "blocked", "online", "codex", "/srv/tests", B2, "codex"],
      ["rex-block-5f5f5f00-1111-7130-8d34-b107fc66a1b2", "build 66a1b2", "idle", "idle", "unknown", "/srv/app", B4, null],
    ]);
    expect(s.sessions()[0]).toMatchObject({ pid: 0, source: "rex", canSend: false, startedAt: clock, lastActivity: clock });
    expect(f.calls()[0]).toEqual(["ls", "--json"]);
    expect(f.calls().filter((c) => c[0] === "block" && c.includes("program_status"))).toHaveLength(4);
    expect(f.calls().some((c) => c[0] === "window")).toBe(false);
    // A change of state moves lastActivity; the same state does not.
    clock += 10_000;
    f.state.sessions[0].windows[0].blocks[0].records = idle("claude");
    f.save();
    await s.sync();
    expect(s.sessions()[0]).toMatchObject({ agentState: "idle", status: "idle", startedAt: 1_000_000, lastActivity: 1_010_000 });
    expect(s.sessions()[2].lastActivity).toBe(1_000_000);
  });

  it("when `rex ls --json` carries no blocks, they are read window by window", async () => {
    const f = fakeRex({ lsBlocks: false, sessions: [session("session:aaaa", "work", [block(B1, idle("pi"))])] });
    const s = source(f);
    await s.sync();
    expect(s.sessions().map((x) => [x.name, x.agentState, x.runtime])).toEqual([["Pi 669b60", "idle", "pi"]]);
    expect(f.calls().filter((c) => c[0] === "window")).toEqual([["window", "ls", "-s", "session:aaaa", "--json"]]);
  });

  it("a block that is gone between the listing and the question is left out, and two syncs at once list once", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi")), block(B2, idle("pi"), { exits: { call: 3 } })])] });
    const s = source(f);
    await Promise.all([s.sync(), s.sync()]);
    expect(s.sessions().map((x) => x.paneId)).toEqual([B1]);
    expect(f.calls().filter((c) => c[0] === "ls")).toHaveLength(1);
  });

  it("without a rex any more, or with a server that cannot be reached, the agents it knew are gone", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"))])] });
    const s = source(f);
    await s.sync();
    expect(s.sessions()).toHaveLength(1);
    unlinkSync(f.rex);
    await expect(s.sync()).rejects.toMatchObject({ code: "no_rex" });
    expect(s.sessions()).toEqual([]);
    const g = fakeRex({ sessions: [] });
    const run: RexRun = async () => ({ code: 4, stdout: "", stderr: "server unreachable" });
    const gone = createRexSource({ run, canSend: false });
    await expect(gone.sync()).rejects.toMatchObject({ code: "exit_4" });
    expect(gone.sessions()).toEqual([]);
  });
});

describe("the screen in the history push (I02)", () => {
  it("is read with `rex capture --trim`, kept for a while, and read again when the agent changed state", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"))])] });
    const s = source(f);
    await s.sync();
    const session0 = s.sessions()[0];
    expect(await s.screen(session0)).toBe(SCREEN);
    expect(f.calls().find((c) => c[0] === "capture")).toEqual(["capture", "-s", "session:aaaa", "-b", B1, "--trim"]);
    expect(await s.screen(session0)).toBe(SCREEN);
    expect(f.calls().filter((c) => c[0] === "capture")).toHaveLength(1);
    expect(await s.screen(session0, true)).toBe(SCREEN);
    expect(f.calls().filter((c) => c[0] === "capture")).toHaveLength(2);
    clock += 16_000;
    f.state.sessions[0].windows[0].blocks[0].screen = "later";
    f.save();
    expect(await s.screen(s.sessions()[0])).toBe("later");
    clock += 1_000;
    f.state.sessions[0].windows[0].blocks[0].records = [{ state: "blocked", kind: "permission", app: "pi", msg: "Run the tests?" }];
    f.save();
    await s.sync();
    f.state.sessions[0].windows[0].blocks[0].screen = "Run the tests? y/n";
    f.save();
    expect(await s.screen(s.sessions()[0])).toBe("Run the tests? y/n");
    expect(DEFAULT_TURN_WAIT_MS).toBe(240_000);
  });
});

describe("a reply from the app (I02)", () => {
  it("is refused while sending is off, and nothing is sent", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"))])] });
    const s = source(f);
    await s.sync();
    expect(s.canSend).toBe(false);
    expect(await s.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello")).toEqual({ answer: "", error: SEND_OFF });
    expect(SEND_OFF).toBe("Sending to Rex is off on this machine");
    await expect(s.interrupt({ sessionName: "Pi 669b60" })).rejects.toThrow(SEND_OFF);
    expect(f.calls().some((c) => c[0] === "send" || c[0] === "send-key")).toBe(false);
    expect(NOT_ATTACHED).toContain("not running on this machine");
  });

  it("goes out as `rex send`, then `rex send-key enter`, waits until the block stops working, and answers with its screen", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"))])], settle: { to: "idle", afterMs: 250 } });
    const s = source(f, { canSend: true, turnWaitMs: 5_000 });
    await s.sync();
    expect(s.owns("Pi 669b60")).toBe(true);
    expect(s.owns("Pi 000000")).toBe(false);
    const r = await s.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello");
    expect(r).toEqual({ answer: SCREEN });
    const after = f.calls().slice(f.calls().findIndex((c) => c[0] === "send"));
    expect(after[0]).toEqual(["send", "-s", "session:aaaa", "-b", B1, "hello"]);
    expect(after[1]).toEqual(["send-key", "-s", "session:aaaa", "-b", B1, "enter"]);
    expect(after.filter((c) => c[0] === "block").length).toBeGreaterThanOrEqual(2); // asked again while it worked, then settled
    expect(after.at(-1)).toEqual(["capture", "-s", "session:aaaa", "-b", B1, "--trim"]);
    expect(f.calls().filter((c) => c[0] === "send")).toHaveLength(1);
  });

  it("finds the agent by its session name too, and refuses one that is gone without sending", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"))])] });
    const s = source(f, { canSend: true });
    await s.sync();
    f.state.sessions = [];
    f.save();
    await s.sync();
    expect(await s.reply({ sessionName: "Pi 669b60" }, "hello")).toEqual({ answer: "", error: AGENT_GONE });
    expect(await s.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello")).toEqual({ answer: "", error: AGENT_GONE });
    expect(f.calls().some((c) => c[0] === "send")).toBe(false);
  });

  it("to an agent at a dialog: the dialog closes, the agent works, and at its next dialog the answer says it is waiting (under a second)", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, [{ state: "blocked", kind: "permission", app: "pi", msg: "Run the tests?" }])])], settle: { to: "blocked", afterMs: 400 } });
    const s = source(f, { canSend: true, turnWaitMs: 5_000 });
    await s.sync();
    const r = await s.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "y");
    expect(r).toEqual({ answer: `The agent is waiting at a dialog in Rex. Screen text:\n\n${SCREEN}` });
    expect(f.calls().filter((c) => c[0] === "send" || c[0] === "send-key").map((c) => [c[0], c.at(-1)])).toEqual([["send", "y"], ["send-key", "enter"]]);
  });

  it("an agent still working when the wait ends: its screen goes out with a note", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, [{ state: "working", app: "pi" }])])], settle: null });
    const s = source(f, { canSend: true, turnWaitMs: 400 });
    await s.sync();
    const r = await s.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello");
    expect(r).toEqual({ answer: `The agent is still working in Rex. Screen text:\n\n${SCREEN}` });
    const asks = f.calls().filter((c) => c[0] === "block").length;
    expect(asks).toBeGreaterThanOrEqual(5); // asked again while it worked
  });

  it("a block whose screen cannot be read: said so, after the message went out", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"), { exits: { capture: 4 } })])], settle: null });
    const s = source(f, { canSend: true });
    await s.sync();
    expect(await s.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello")).toEqual({ answer: "Rex shows no screen text for this agent." });
  });

  it("Rex refusing the send: a block that is gone, and any other failure with its exit code; nothing is sent twice", async () => {
    const gone = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"), { exits: { send: 3 } })])] });
    const a = source(gone, { canSend: true });
    await a.sync();
    expect(await a.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello")).toEqual({ answer: "", error: AGENT_GONE });
    expect(gone.calls().filter((c) => c[0] === "send")).toHaveLength(1);
    const failed = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, idle("pi"), { exits: { send: 1 } })])] });
    const b = source(failed, { canSend: true });
    await b.sync();
    expect(await b.reply({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" }, "hello")).toEqual({ answer: "", error: "Rex did not take the message (exit_1: send: send failed)" });
    expect(failed.calls().some((c) => c[0] === "send-key")).toBe(false);
  });

  it("Stop sends Escape to the block, once sending is on", async () => {
    const f = fakeRex({ sessions: [session("session:aaaa", "work", [block(B1, [{ state: "working", app: "pi" }])])] });
    const s = source(f, { canSend: true });
    await s.sync();
    await s.interrupt({ conversationId: "agent-rex-block-01a22b80-4043-7130-8d34-b107fc669b60" });
    expect(f.calls().at(-1)).toEqual(["send-key", "-s", "session:aaaa", "-b", B1, "esc"]);
    await expect(s.interrupt({ sessionName: "no such session" })).rejects.toThrow(AGENT_GONE);
  });
});

describe("the wiring (I02)", () => {
  it("the bridge attaches Rex only to a local server, after `rex whoami`, and treats its sessions like herdr's", () => {
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index).toContain('if (!localServerOnly(process.env)) {');
    expect(index).toContain("const probe = await probeRex(run);");
    expect(index).toContain("const rex = createRexSource({ run, canSend: rexSendEnabled(), log: (m) => console.log(m) });");
    expect(index).toContain("const attached = await syncAttached();");
    expect(index).toContain("if (attached || isAttachedConversation(task.conversationId)) {");
    expect(index).toContain("if (source) return source.interrupt({ sessionName: name });");
    expect(index).toContain("entries.push(screenEntry(name, text, plan.ts));");
  });
});
