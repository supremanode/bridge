/**
 * v4 T59 — what the bridge sends, and the loops that keep it quiet.
 *
 * HistorySync is pure; the loops run against a fake relay (node:http) with
 * timers scaled down, so "one minute" lasts a few seconds here.
 */
import { describe, it, expect } from "vitest";
import http from "node:http";
import { HistorySync, packPushes } from "../historySync.js";
import { startLoops, parsePollReply, parseInterruptReply, type LoopTimings } from "../loops.js";
import { fitHistoryBody } from "../historyPush.js";

describe("HistorySync", () => {
  const mk = () => { let t = 1_000; const s = new HistorySync(() => t); return { s, tick: (ms: number) => { t += ms; } }; };

  it("a new session, or a shorter file, is sent whole", () => {
    const { s } = mk();
    expect(s.plan("a", 500, 490, 60_000)).toBe("full");
    s.supportsOffsets(true);
    s.accepted("a", 490);
    expect(s.plan("a", 300, 290, 60_000)).toBe("full"); // the file was replaced by a shorter one
  });

  it("after a whole tail, what the file gained goes as an increment", () => {
    const { s } = mk();
    s.supportsOffsets(true);
    s.accepted("a", 490);
    expect(s.plan("a", 500, 490, 60_000)).toBe("skip"); // a line is still being written
    expect(s.plan("a", 500, 500, 60_000)).toBe("delta");
    expect(s.offset("a")).toBe(490);
  });

  it("a session that stays quiet sends a keep-alive once a minute, and nothing before", () => {
    const { s, tick } = mk();
    s.supportsOffsets(true);
    s.accepted("a", 500);
    tick(59_999);
    expect(s.plan("a", 500, 500, 60_000)).toBe("skip");
    tick(1);
    expect(s.plan("a", 500, 500, 60_000)).toBe("keep-alive");
    s.accepted("a", 500);
    expect(s.plan("a", 500, 500, 60_000)).toBe("skip");
  });

  it("without offsets every send is a whole tail, and invalidate forgets an offset", () => {
    const { s, tick } = mk();
    s.accepted("a", 500);
    expect(s.plan("a", 500, 500, 60_000)).toBe("skip"); // a keep-alive is only for offset relays
    tick(60_000);
    expect(s.plan("a", 500, 500, 60_000)).toBe("full");
    s.supportsOffsets(true);
    s.accepted("a", 500);
    s.invalidate("a");
    expect(s.plan("a", 500, 500, 60_000)).toBe("full");
  });

  it("keepOnly drops sessions that are no longer live", () => {
    const { s } = mk();
    s.accepted("a", 1);
    s.accepted("b", 1);
    s.keepOnly(["b"]);
    expect(s.plan("a", 5, 5, 60_000)).toBe("full");
    expect(s.plan("b", 1, 1, 60_000)).toBe("skip");
  });
});

describe("packPushes / fitHistoryBody", () => {
  it("packs entries under the byte limit and never cuts an increment", () => {
    const big = { text: "x".repeat(600) };
    const many = (n: number) => Array.from({ length: n }, () => big);
    const packs = packPushes(Array.from({ length: 10 }, (_, i) => ({ sessionName: `s${i}`, messages: many(3), bytes: 2_000 })), 4_000);
    expect(packs.length).toBeGreaterThan(1);
    for (const p of packs) expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(4_000);
    // three long tails and one increment: the tails are cut, the increment is not
    const tails = ["a", "b", "c"].map((n) => ({ sessionName: n, messages: Array.from({ length: 60 }, (_, i) => ({ text: `${n}${i}`.padEnd(100, ".") })), bytes: 9_000 }));
    const inc = { sessionName: "inc", messages: Array.from({ length: 20 }, (_, i) => ({ text: `inc ${i}` })), from: 10, bytes: 5_000 };
    const body = JSON.parse(fitHistoryBody([inc, ...tails], 4_000));
    expect(body.history.find((h: any) => h.sessionName === "inc").messages).toHaveLength(20); // untouched
    const cut = body.history.filter((h: any) => h.sessionName !== "inc");
    expect(cut.map((h: any) => h.messages.length)).toEqual([12, 12, 12]); // halved 100 → 50 → 25 → 12 until the body fit
    expect(cut.every((h: any) => h.truncated === true)).toBe(true);
    // with room to spare nothing is cut
    const whole = JSON.parse(fitHistoryBody([inc, ...tails], 60_000));
    expect(whole.history.map((h: any) => h.messages.length)).toEqual([20, 60, 60, 60]);
    expect(whole.history.some((h: any) => h.truncated)).toBe(false);
  });
});

describe("parse helpers", () => {
  it("reads a task, an interrupts-only answer, or nothing", () => {
    expect(parsePollReply(null, "1")).toBeNull();
    expect(parsePollReply(204, "1")).toBeNull();
    expect(parsePollReply({ id: "t1", prompt: "p" }, "1")).toEqual({ task: { id: "t1", prompt: "p" }, interrupts: [], capable: true });
    expect(parsePollReply({ interrupts: ["a", 5, "", "b"] }, "1")).toEqual({ task: null, interrupts: ["a", "b"], capable: true });
    expect(parsePollReply({ id: "" }, null)).toEqual({ task: null, interrupts: [], capable: false });
    expect(parseInterruptReply({ sessions: ["a", null, "b"] })).toEqual(["a", "b"]);
    expect(parseInterruptReply(null)).toEqual([]);
  });
});

/** A small relay: holds /v1/pending-question and /v1/pending-interrupt until a
 *  task or a Stop press arrives; counts every request; can play an old relay. */
function fakeRelay(opts: { pollWaitMs: number; legacy?: boolean }) {
  const counts = { poll: 0, interrupt: 0, other: 0, pollSince: 0, interruptSince: 0, otherSince: 0 };
  let mark = () => {};
  const marked = () => { const m = mark; mark = () => {}; m(); };
  const stops: string[] = [];
  let task: any = null;
  const waiters = new Set<() => void>();
  const wake = () => { for (const w of waiters) w(); waiters.clear(); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://x");
    if (u.pathname === "/v1/pending-question") {
      counts.poll++;
      const capable = !opts.legacy && u.searchParams.get("interrupts") === "1";
      if (capable) res.setHeader("x-relay-interrupts", "1");
      const finish = () => {
        if (res.writableEnded) return;
        if (task) { const t = task; task = null; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(capable ? { ...t, interrupts: stops.splice(0) } : t)); return; }
        if (capable && stops.length) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ interrupts: stops.splice(0) })); return; }
        res.statusCode = 204; res.end();
      };
      waiters.add(finish);
      req.on("close", () => waiters.delete(finish));
      const hold = Math.min(opts.pollWaitMs, Number(u.searchParams.get("wait") || 0) * 1000 || opts.pollWaitMs);
      setTimeout(finish, hold);
      return;
    }
    if (u.pathname === "/v1/pending-interrupt") {
      counts.interrupt++;
      const wait = Number(u.searchParams.get("wait") || 0) * 1000;
      const finish = () => { if (res.writableEnded) return; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ sessions: stops.splice(0) })); };
      if (wait > 0) { waiters.add(finish); req.on("close", () => waiters.delete(finish)); setTimeout(finish, wait); } else finish();
      return;
    }
    counts.other++;
    res.end("{}");
  });
  const timers = {
    pollGapMs: 5,
    sessionsEveryMs: opts.pollWaitMs * 2.4, // "once a minute" at this scale
    historyEveryMs: opts.pollWaitMs * 2.4,
    historyStartDelayMs: opts.pollWaitMs * 2.4,
    interruptWaitMs: opts.pollWaitMs * 0.8,
    interruptGapMs: 5,
    safetyPollMs: opts.pollWaitMs * 0.4,
    legacyPollMs: 40,
    idleCheckMs: 5,
  } as Partial<LoopTimings>;
  return {
    counts, timers, stops,
    get port() { return (server.address() as any).port; },
    postStop: (s: string) => { stops.push(s); wake(); },
    giveTask: (t: any) => { task = t; wake(); },
    startWindow: () => { counts.pollSince = counts.poll; counts.interruptSince = counts.interrupt; counts.otherSince = counts.other; },
    inWindow: () => counts.poll - counts.pollSince + counts.interrupt - counts.interruptSince + counts.other - counts.otherSince,
    listen: () => new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok())),
    close: () => new Promise<void>((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}

/** One GET to the fake relay; resolves with the response body ("" for a 204). */
const call = (port: number, path: string) => new Promise<string>((ok, fail) => {
  http.get({ host: "127.0.0.1", port, path }, (res) => {
    let b = ""; res.setEncoding("utf8"); res.on("data", (c) => b += c); res.on("end", () => ok(b));
  }).on("error", fail);
});
const post = (port: number, path: string) => call(port, path).then(() => undefined);

describe("the loops against a relay with T59", () => {
  const pollWaitMs = 500;

  it("an idle bridge makes about four relay requests a minute (long-poll, sessions, history)", async () => {
    const relay = fakeRelay({ pollWaitMs });
    await relay.listen();
    const port = relay.port;
    const loops = startLoops({
      poll: async () => { await post(port, "/v1/pending-question?wait=0.5&interrupts=1"); return parsePollReply(null, "1"); },
      runTask: async () => {},
      interrupt: async () => {},
      interruptPoll: async () => [],
      interruptsInPoll: () => true,
      legacyPollMs: () => 40,
      isBusy: () => false,
      pushSessions: async () => { await post(port, "/v1/bridge-sessions"); },
      pushHistory: async () => { await post(port, "/v1/bridge-history"); },
      timings: relay.timers,
    });
    await new Promise((r) => setTimeout(r, pollWaitMs * 2.5));
    relay.startWindow();
    await new Promise((r) => setTimeout(r, pollWaitMs * 2.4));
    const n = relay.inWindow();
    loops.stop();
    await relay.close();
    // one minute: ≈ 2.4 held polls (500 ms each) + sessions once + history once
    expect(n).toBeGreaterThanOrEqual(4);
    expect(n).toBeLessThanOrEqual(6);
  });

  it("a Stop press reaches the bridge while a task runs, within one held cycle", async () => {
    const relay = fakeRelay({ pollWaitMs });
    await relay.listen();
    const port = relay.port;
    const order: string[] = [];
    const loops = startLoops({
      poll: async () => { const body = await call(port, "/v1/pending-question?wait=0.5&interrupts=1"); return parsePollReply(body ? JSON.parse(body) : null, "1"); },
      runTask: async () => { order.push("task-start"); },
      interrupt: async (name) => { order.push(`stop:${name}`); },
      interruptPoll: async () => { const body = await call(port, "/v1/pending-interrupt?wait=0.4"); return parseInterruptReply(body ? JSON.parse(body) : null); },
      interruptsInPoll: () => true,
      legacyPollMs: () => 40,
      isBusy: () => true, // a task is running: the task poll is blocked
      pushSessions: async () => {},
      pushHistory: async () => {},
      timings: relay.timers,
    });
    await new Promise((r) => setTimeout(r, 100)); // the held Stop request is open now
    expect(relay.counts.interrupt).toBe(1);
    const t0 = Date.now();
    relay.postStop("sess-1");
    await new Promise((r) => setTimeout(r, 60));
    loops.stop();
    await relay.close();
    expect(order).toEqual(["stop:sess-1"]);
    expect(Date.now() - t0).toBeLessThan(400); // far inside the 400 ms hold
  });

  it("while idle, a Stop press comes back with the task poll and no separate Stop request is made", async () => {
    const relay = fakeRelay({ pollWaitMs });
    await relay.listen();
    const port = relay.port;
    const got: string[] = [];
    const held = { n: 0 };
    const loops = startLoops({
      poll: async () => {
        held.n++;
        const body = await call(port, "/v1/pending-question?wait=0.5&interrupts=1");
        return parsePollReply(body ? JSON.parse(body) : null, "1");
      },
      runTask: async () => {},
      interrupt: async (name) => { got.push(name); },
      interruptPoll: async () => { throw new Error("no separate Stop poll while idle"); },
      interruptsInPoll: () => true,
      legacyPollMs: () => 40,
      isBusy: () => false,
      pushSessions: async () => {},
      pushHistory: async () => {},
      timings: relay.timers,
    });
    await new Promise((r) => setTimeout(r, 30));
    relay.postStop("sess-2");
    await new Promise((r) => setTimeout(r, 80));
    loops.stop();
    await relay.close();
    expect(got).toEqual(["sess-2"]);
    expect(held.n).toBeGreaterThanOrEqual(1);
  });

  it("a relay without T59 keeps the separate Stop poll", async () => {
    const relay = fakeRelay({ pollWaitMs: 50, legacy: true });
    await relay.listen();
    const port = relay.port;
    const got: string[] = [];
    const loops = startLoops({
      poll: async () => null,
      runTask: async () => {},
      interrupt: async (name) => { got.push(name); },
      interruptPoll: async () => {
        const sessions = await new Promise<string[]>((ok) => {
          http.get({ host: "127.0.0.1", port, path: "/v1/pending-interrupt" }, (res) => {
            let b = ""; res.on("data", (c) => b += c); res.on("end", () => ok(JSON.parse(b).sessions));
          });
        });
        return sessions;
      },
      interruptsInPoll: () => false,
      legacyPollMs: () => 40,
      isBusy: () => false,
      pushSessions: async () => {},
      pushHistory: async () => {},
      timings: relay.timers,
    });
    await new Promise((r) => setTimeout(r, 30));
    relay.postStop("sess-3");
    await new Promise((r) => setTimeout(r, 120));
    loops.stop();
    await relay.close();
    expect(got).toEqual(["sess-3"]);
    expect(relay.counts.interrupt).toBeGreaterThanOrEqual(2);
  });
});
