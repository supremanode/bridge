/**
 * Widgets v2 W12 — the bridge side of the tunnel.
 *
 * The frames are checked without a socket (`createSession`), and the socket
 * itself against a tiny WebSocket server with no dependency (`mini-ws.ts`): it
 * takes the upgrade, decodes the bridge's masked frames, and answers with
 * plain ones. The bridge uses Node's own WebSocket, exactly as it does in
 * production.
 */
import { describe, it, expect } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createSession, startTunnel, tunnelUrl, TUNNEL_CLOSE, TUNNEL_MAX_FRAME_BYTES, TUNNEL_SID_BYTES, type LocalStream } from "../tunnel.js";
import { startLoops, parsePollReply } from "../loops.js";
import { MiniWs } from "./mini-ws.js";

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

const SID = Buffer.alloc(TUNNEL_SID_BYTES, 0xab);
const HEX = SID.toString("hex");

function rig(handler?: (s: LocalStream) => void) {
  const out: (string | Uint8Array)[] = [];
  const streams: LocalStream[] = [];
  const session = createSession({ handler: handler || ((s) => streams.push(s)), send: (f) => out.push(f) });
  return {
    out, streams, session,
    texts: () => out.filter((f): f is string => typeof f === "string").map((f) => JSON.parse(f) as Record<string, any>),
    bins: () => out.filter((f): f is Uint8Array => typeof f !== "string"),
  };
}

describe("the tunnel: address", () => {
  it("turns the relay address into the tunnel address", () => {
    expect(tunnelUrl("https://relay.supremanode.com")).toBe("wss://relay.supremanode.com/v1/tunnel");
    expect(tunnelUrl("http://localhost:4000")).toBe("ws://localhost:4000/v1/tunnel");
    expect(tunnelUrl("https://example.com/somewhere/")).toBe("wss://example.com/v1/tunnel");
  });
});

describe("the tunnel: frames out", () => {
  it("an open frame hands the handler the recipe, the request and nothing about a port", () => {
    const r = rig();
    expect(r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "POST", path: "/api/generate", headers: { accept: "application/json" }, port: 9999 }))).toBe("ok");
    expect(r.streams.length).toBe(1);
    const s = r.streams[0];
    expect(s.recipeId).toBe("ollama");
    expect(s.method).toBe("POST");
    expect(s.path).toBe("/api/generate");
    expect(s.headers).toEqual({ accept: "application/json" });
    expect("port" in s).toBe(false);
    expect(r.session.count()).toBe(1);
  });

  it("head, data, end, close and fail take the shape the relay reads", () => {
    const r = rig();
    r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/", headers: {} }));
    const s = r.streams[0];
    s.head(200, { "content-type": ["application/json"] });
    s.send(Buffer.from("hel"));
    s.send(Buffer.from("lo"));
    expect(r.texts()).toEqual([{ t: "head", sid: HEX, status: 200, headers: { "content-type": ["application/json"] } }]);
    expect(r.bins().map((b) => Buffer.from(b).toString("hex"))).toEqual([Buffer.concat([SID, Buffer.from("hel")]).toString("hex"), Buffer.concat([SID, Buffer.from("lo")]).toString("hex")]);
    s.end();
    expect(r.texts().at(-1)).toEqual({ t: "end", sid: HEX });
    expect(r.session.count()).toBe(0); // the response is complete: the stream is over here too
    s.send(Buffer.from("late"));
    expect(r.bins().length).toBe(2); // nothing after the end

    r.session.handle(JSON.stringify({ t: "open", sid: "0102030405060708090a0b0c0d0e0f10", recipeId: "n8n", method: "GET", path: "/", headers: {} }));
    r.streams[1].close(1001, "going away");
    r.session.handle(JSON.stringify({ t: "open", sid: "1112131415161718191a1b1c1d1e1f20", recipeId: "comfyui", method: "GET", path: "/", headers: {} }));
    r.streams[2].fail("the app did not answer");
    expect(r.texts().slice(-2)).toEqual([
      { t: "close", sid: "0102030405060708090a0b0c0d0e0f10", code: 1001, reason: "going away" },
      { t: "error", sid: "1112131415161718191a1b1c1d1e1f20", error: "the app did not answer" },
    ]);
  });

  it("close and fail are one message each, and nothing follows them", () => {
    const r = rig();
    r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/", headers: {} }));
    const s = r.streams[0];
    s.close();
    s.fail("late");
    s.end();
    s.head(500, {});
    expect(r.texts()).toEqual([{ t: "close", sid: HEX }]);
    expect(r.session.count()).toBe(0);
  });
});

describe("the tunnel: frames in", () => {
  it("data, end and close from the relay reach the handler", () => {
    const r = rig();
    const got: string[] = [];
    const events: string[] = [];
    r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "POST", path: "/", headers: {} }));
    const s = r.streams[0];
    s.onData = (c) => got.push(c.toString());
    s.onEnd = () => events.push("end");
    s.onClose = (code, reason) => events.push(`close ${code} ${reason}`);
    expect(r.session.handle(Buffer.concat([SID, Buffer.from("body")])), "ok");
    expect(r.session.handle(Buffer.concat([SID, Buffer.from(" more")])), "ok");
    expect(r.session.handle(JSON.stringify({ t: "end", sid: HEX }))).toBe("ok");
    expect(r.session.handle(JSON.stringify({ t: "close", sid: HEX, code: 1000, reason: "done" }))).toBe("ok");
    expect(got).toEqual(["body", " more"]);
    expect(events).toEqual(["end", "close 1000 done"]);
    expect(r.session.count()).toBe(0);
  });

  it("a frame for a stream it does not have is answered with close, and nothing is given to a handler", () => {
    const r = rig();
    expect(r.session.handle(Buffer.concat([Buffer.alloc(TUNNEL_SID_BYTES, 1), Buffer.from("who")]))).toBe("ok");
    expect(r.session.handle(JSON.stringify({ t: "end", sid: "00000000000000000000000000000000" }))).toBe("ok");
    expect(r.texts()).toEqual([{ t: "close", sid: "01010101010101010101010101010101" }, { t: "close", sid: "00000000000000000000000000000000" }]);
    expect(r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/", headers: {} })));
    r.session.handle(JSON.stringify({ t: "close", sid: HEX }));
    // Closed on this side: later frames for it are answered the same way.
    r.session.handle(JSON.stringify({ t: "end", sid: HEX }));
    expect(r.texts().at(-1)).toEqual({ t: "close", sid: HEX });
  });

  it("ignores what it cannot read: not JSON, a short or odd id, an unknown kind, a frame under 16 bytes", () => {
    const r = rig();
    for (const bad of ["not json", "[]", "null", "42", JSON.stringify({ t: "open" }), JSON.stringify({ t: "open", sid: "abc" }), JSON.stringify({ t: "open", sid: "zz" + HEX.slice(2), recipeId: "x", method: "GET", path: "/" }), JSON.stringify({ t: "open", sid: HEX.toUpperCase(), recipeId: "x", method: "GET", path: "/" })]) {
      expect(r.session.handle(bad)).toBe("ignored");
    }
    expect(r.session.handle(Buffer.alloc(15, 1))).toBe("ignored");
    expect(r.out).toEqual([]);
    // A kind it does not know, for a stream it has: ignored, nothing sent.
    r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/", headers: {} }));
    r.out.length = 0;
    expect(r.session.handle(JSON.stringify({ t: "hello", sid: HEX }))).toBe("ignored");
    expect(r.out).toEqual([]);
    expect(r.session.count()).toBe(1);
  });

  it("an open frame without a request is closed, and the handler is not called", () => {
    const r = rig();
    expect(r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET" }))).toBe("ok");
    expect(r.texts()).toEqual([{ t: "close", sid: HEX }]);
    expect(r.streams).toEqual([]);
  });

  it("closes the socket on a frame over one megabyte", () => {
    const r = rig();
    expect(r.session.handle(new Uint8Array(TUNNEL_MAX_FRAME_BYTES + 1))).toBe("close-socket");
    // At the limit it is a normal frame (here: an id it does not have).
    expect(r.session.handle(new Uint8Array(TUNNEL_MAX_FRAME_BYTES))).toBe("ok");
  });

  it("a dropped socket tells every open stream, and nothing is sent afterwards", () => {
    const r = rig();
    r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/", headers: {} }));
    const events: string[] = [];
    r.streams[0].onClose = (code, reason) => events.push(`${code} ${reason}`);
    r.session.dropped("tunnel closed");
    expect(events).toEqual(["1006 tunnel closed"]);
    expect(r.session.count()).toBe(0);
    r.streams[0].send(Buffer.from("late"));
    expect(r.bins()).toEqual([]);
  });

  it("a handler that throws fails its stream with the message", () => {
    const r = rig(() => { throw new Error("no such recipe here"); });
    r.session.handle(JSON.stringify({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/", headers: {} }));
    expect(r.texts()).toEqual([{ t: "error", sid: HEX, error: "no such recipe here" }]);
    expect(r.session.count()).toBe(0);
  });
});

describe("the tunnel: the socket", () => {
  it("connects with the bridge's headers and carries a whole stream", async () => {
    const server = new MiniWs();
    await server.listen();
    const streams: LocalStream[] = [];
    const tunnel = startTunnel({ relayUrl: server.url, headers: () => ({ "x-bridge-id": "b1", authorization: "cap token-1" }), handler: (s) => streams.push(s), log: () => {} });
    try {
      await sleep(150);
      expect(server.headers.authorization).toBe("cap token-1");
      expect(server.headers["x-bridge-id"]).toBe("b1");
      expect(tunnel.open).toBe(true);
      server.json({ t: "open", sid: HEX, recipeId: "ollama", method: "GET", path: "/api/tags", headers: {} });
      await sleep(100);
      expect(streams.length).toBe(1);
      expect(streams[0].path).toBe("/api/tags");
      expect(tunnel.streams()).toBe(1);
      const got: string[] = [];
      streams[0].onData = (c) => got.push(c.toString());
      server.binary(Buffer.concat([SID, Buffer.from("ping")]));
      await sleep(50); // the data reaches the handler before the response ends
      expect(got).toEqual(["ping"]);
      streams[0].head(200, { "content-type": ["text/plain"] });
      streams[0].send(Buffer.from("pong"));
      streams[0].end();
      await sleep(100);
      expect(got).toEqual(["ping"]);
      expect(server.texts()).toEqual([{ t: "head", sid: HEX, status: 200, headers: { "content-type": ["text/plain"] } }, { t: "end", sid: HEX }]);
      expect(server.binaries().map((b) => b.toString())).toEqual([Buffer.concat([SID, Buffer.from("pong")]).toString()]);
      expect(tunnel.streams()).toBe(0);
    } finally { tunnel.stop(1000, "test done"); await sleep(100); await server.stop(); }
    expect(await tunnel.done).toEqual({ code: 1000, reason: "test done" });
    expect(tunnel.open).toBe(false);
  });

  it("closes itself after the idle time, but not while a stream is open", async () => {
    const quiet = new MiniWs();
    await quiet.listen();
    const idle = startTunnel({ relayUrl: quiet.url, headers: () => ({ authorization: "cap t" }), handler: () => {}, log: () => {}, idleMs: 150, idleCheckMs: 20 });
    await sleep(500);
    expect(quiet.closes).toEqual([{ code: TUNNEL_CLOSE.idle, reason: "idle" }]);
    expect(await idle.done).toEqual({ code: TUNNEL_CLOSE.idle, reason: "idle" });
    await quiet.stop();

    const busy = new MiniWs();
    await busy.listen();
    const streams: LocalStream[] = [];
    const kept = startTunnel({ relayUrl: busy.url, headers: () => ({ authorization: "cap t" }), handler: (s) => streams.push(s), log: () => {}, idleMs: 150, idleCheckMs: 20 });
    await sleep(150);
    busy.json({ t: "open", sid: HEX, recipeId: "comfyui", method: "GET", path: "/ws", headers: {} });
    await sleep(500);
    expect(streams.length).toBe(1);
    expect(kept.open).toBe(true); // an open WebSocket to an app is never idle
    expect(busy.closes).toEqual([]);
    kept.stop();
    await sleep(100);
    expect(busy.closes).toEqual([{ code: 1000, reason: "stopped" }]);
    await busy.stop();
  });

  it("a frame over the limit closes the socket with 4001", async () => {
    const server = new MiniWs();
    await server.listen();
    const tunnel = startTunnel({ relayUrl: server.url, headers: () => ({}), handler: () => {}, log: () => {}, idleMs: 10_000 });
    await sleep(150);
    server.binary(Buffer.alloc(TUNNEL_MAX_FRAME_BYTES + 1));
    await sleep(300);
    expect(server.closes).toEqual([{ code: TUNNEL_CLOSE.limit, reason: "frame too large" }]);
    expect(await tunnel.done).toMatchObject({ code: TUNNEL_CLOSE.limit });
    await server.stop();
  });

  it("a refused socket is reported and is never 'open'", async () => {
    const plain = http.createServer((req, res) => { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"invalid_bridge_token"}'); });
    await new Promise<void>((ok) => plain.listen(0, "127.0.0.1", () => ok()));
    const logs: string[] = [];
    const tunnel = startTunnel({ relayUrl: `http://127.0.0.1:${(plain.address() as AddressInfo).port}`, headers: () => ({}), handler: () => {}, log: (m) => logs.push(m) });
    const gone = await tunnel.done;
    expect([1006, 1008]).toContain(gone.code);
    expect(tunnel.open).toBe(false);
    expect(logs.some((l) => l.startsWith("tunnel: error"))).toBe(true);
    await new Promise<void>((ok) => plain.close(() => ok()));
  }, 20_000);
});

describe("the tunnel: the poll asks for it", () => {
  it("reads tunnelWanted only when it is true", () => {
    expect(parsePollReply({ tunnelWanted: true }, "1")?.tunnelWanted).toBe(true);
    expect(parsePollReply({ tunnelWanted: "yes" }, "1")?.tunnelWanted).toBeUndefined();
    expect(parsePollReply({}, "1")?.tunnelWanted).toBeUndefined();
    // With a task in the same answer.
    expect(parsePollReply({ id: "t1", harness: "claude", prompt: "x", tunnelWanted: true }, "1")).toMatchObject({ task: { id: "t1" }, tunnelWanted: true });
  });

  it("the task loop opens the tunnel before it runs the task", async () => {
    const order: string[] = [];
    let calls = 0;
    const loops = startLoops({
      poll: async () => { calls++; return calls === 1 ? { task: { id: "t1" }, interrupts: [], capable: true, tunnelWanted: true } : null; },
      runTask: async () => { order.push("task"); },
      interrupt: async () => {},
      interruptPoll: async () => [],
      interruptsInPoll: () => true,
      legacyPollMs: () => 40,
      isBusy: () => false,
      pushSessions: async () => {},
      pushHistory: async () => {},
      openTunnel: () => { order.push("tunnel"); },
      timings: { longPoll: false, pollIntervalMs: 15, errorBackoffMs: 15 },
    });
    await sleep(250);
    loops.stop();
    expect(order).toEqual(["tunnel", "task"]);
  });

  it("without an openTunnel the loop runs as before", async () => {
    const ran: string[] = [];
    let calls = 0;
    const loops = startLoops({
      poll: async () => { calls++; return calls === 1 ? { task: { id: "t2" }, interrupts: [], capable: true, tunnelWanted: true } : null; },
      runTask: async (t) => { ran.push(t.id); },
      interrupt: async () => {},
      interruptPoll: async () => [],
      interruptsInPoll: () => true,
      legacyPollMs: () => 40,
      isBusy: () => false,
      pushSessions: async () => {},
      pushHistory: async () => {},
      timings: { longPoll: false, pollIntervalMs: 15, errorBackoffMs: 15 },
    });
    await sleep(150);
    loops.stop();
    expect(ran).toEqual(["t2"]);
  });
});
