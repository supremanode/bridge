/**
 * Widgets v2 W13 — the bridge's proxy: a stream is one request to
 * `127.0.0.1:<recipe.port>` and nothing else.
 *
 * "The relay" is a `MiniWs` server whose frames go straight into a session;
 * "the app" is an HTTP server (and, for WebSocket streams, a `MiniWs` in echo
 * mode) on the port a recipe in a temporary home declares.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyHandler, createSession, proxyRequestHeaders, PROXY_CHUNK_BYTES, TUNNEL_SID_BYTES } from "../tunnel.js";
import { MiniWs } from "./mini-ws.js";

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
const seen: Seen[] = [];
let app: http.Server;
let appPort: number;
let deadPort: number;
let home: string;
const sidOf = (n: number) => Buffer.alloc(TUNNEL_SID_BYTES, n).toString("hex");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "suprema-proxy-"));
  const probe = http.createServer();
  await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
  deadPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((ok) => probe.close(() => ok()));

  app = http.createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (c: Buffer) => body.push(c));
    req.on("end", () => {
      const url = String(req.url);
      seen.push({ method: String(req.method), url, headers: req.headers, body: Buffer.concat(body).toString() });
      const path = url.split("?")[0];
      if (path === "/page") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<h1>Hello</h1>"); return; }
      if (path === "/echo") { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(Buffer.concat(body)); return; }
      if (path === "/redirect") { res.writeHead(302, { location: "/page" }); res.end(); return; }
      if (path === "/cookies") { res.writeHead(200, { "set-cookie": ["a=1; Path=/", "b=2; Path=/"], "content-type": "application/json" }); res.end("{}"); return; }
      if (path === "/big") { res.writeHead(200, { "content-type": "text/plain" }); res.end("y".repeat(200_000)); return; }
      if (path === "/slow") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first");
        setTimeout(() => { if (!res.writableEnded) res.end("second"); }, 250);
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
  appPort = (app.address() as AddressInfo).port;

  mkdirSync(join(home, ".suprema", "widgets"), { recursive: true });
  writeRecipe("app", { name: "My app", port: appPort, fullApp: { path: "/" } });
  writeRecipe("tool", { name: "Small tool", port: appPort });
  writeRecipe("gone", { name: "Old app", port: deadPort, fullApp: { path: "/" } });
});

/** A valid recipe file in the temporary home. */
function writeRecipe(id: string, extra: Record<string, unknown>) {
  const action = { id: "status", label: "Status", fields: [], request: { method: "GET", path: "/" }, result: { type: "status" } };
  writeFileSync(join(home, ".suprema", "widgets", `${id}.json`), JSON.stringify({ schema: 1, id, homepage: "https://example.com", maintainer: "test", actions: [action], ...extra }));
}

afterAll(async () => {
  app.closeAllConnections();
  await new Promise<void>((ok) => app.close(() => ok()));
  rmSync(home, { recursive: true, force: true });
});

/** A relay (MiniWs) wired to a session whose handler is the proxy. */
function rig(o: { maxRequestBytes?: number } = {}) {
  const relay = new MiniWs();
  const session = createSession({
    handler: createProxyHandler({ home, log: (m) => console.log("      [proxy]", m), ...o }),
    send: (f) => {
      if (typeof f === "string") relay.json(JSON.parse(f));
      else relay.binary(Buffer.from(f));
    },
  });
  relay.onFrame = (op, data) => session.handle(op === 1 ? data.toString() : data); // as the bridge's socket would
  return { relay, session };
}

const until = async (ok: () => boolean, ms = 20_000) => { // a loaded CI runner needs longer than 3 s
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out waiting for the relay");
    await sleep(10);
  }
};
const sid = (n: number) => Buffer.alloc(TUNNEL_SID_BYTES, n);
function replies(relay: MiniWs, n: number) {
  const hex = sidOf(n);
  return {
    controls: () => relay.texts().filter((m) => m.sid === hex),
    data: () => relay.binaries().filter((b) => b.subarray(0, TUNNEL_SID_BYTES).equals(sid(n))).map((b) => b.subarray(TUNNEL_SID_BYTES)),
  };
}
/** Opens stream `n` as an HTTP request and ends its (maybe empty) body at once. */
function openHttp(relay: MiniWs, n: number, m: Record<string, unknown>, body?: Buffer) {
  relay.onFrame?.(1, Buffer.from(JSON.stringify({ t: "open", sid: sidOf(n), recipeId: "app", method: "GET", path: "/page", headers: {}, ...m })));
  if (body) for (let at = 0; at < body.length; at += 8) relay.onFrame?.(2, Buffer.concat([sid(n), body.subarray(at, at + 8)]));
  relay.onFrame?.(1, Buffer.from(JSON.stringify({ t: "end", sid: sidOf(n) })));
}

describe("the proxy: headers", () => {
  it("drops the session's headers and the ones a proxy writes itself, and names the machine", () => {
    const h = proxyRequestHeaders(11434, { Cookie: "sid=x", authorization: "Bearer y", Host: "app.w.example.com", Connection: "keep-alive", Accept: "text/html", "X-Keep": "1", "sec-websocket-key": "k" });
    expect(h).toEqual({ accept: "text/html", "x-keep": "1", host: "127.0.0.1:11434" });
  });
});

describe("the proxy: HTTP", () => {
  it("GET a page: the app sees the recipe's port, the method, the path and none of the session's headers", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 1);
    openHttp(relay, 1, { method: "GET", path: "/page?x=1", headers: { cookie: "sid=x", authorization: "Bearer y", host: "app.w.example.com", accept: "text/html", "x-keep": "1" } });
    await until(() => r.controls().some((m) => m.t === "end" || m.t === "error"));
    expect(r.controls().map((m) => m.t)).toEqual(["head", "end"]);
    expect(r.controls()[0].status).toBe(200);
    expect(r.controls()[0].headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(Buffer.concat(r.data()).toString()).toBe("<h1>Hello</h1>");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "GET", url: "/page?x=1", body: "" });
    expect(seen[0].headers.host).toBe(`127.0.0.1:${appPort}`);
    expect(seen[0].headers.accept).toBe("text/html");
    expect(seen[0].headers["x-keep"]).toBe("1");
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers.authorization).toBeUndefined();
    await relay.stop();
  });

  it("POST with a body: the body arrives whole, and the answer carries the app's own headers", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 2);
    const body = Buffer.from("hello ".repeat(2_000)); // several 8-byte frames
    openHttp(relay, 2, { method: "POST", path: "/echo", headers: { "content-type": "application/octet-stream", "content-length": String(body.length) } }, body);
    await until(() => r.controls().some((m) => m.t === "end" || m.t === "error"));
    expect(r.controls().map((m) => m.t)).toEqual(["head", "end"]);
    expect(Buffer.concat(r.data()).equals(body)).toBe(true);
    expect(seen[0].body.length).toBe(body.length);
    // Node answers with chunked encoding, which a tunnel frame does not need: the header is dropped.
    expect(r.controls()[0].headers["content-type"]).toBe("application/octet-stream");
    expect(r.controls()[0].headers["transfer-encoding"]).toBeUndefined();
    await relay.stop();
  });

  it("a request for another port is impossible: a port in the frames is never read", async () => {
    seen.length = 0;
    const other = http.createServer((req, res) => { seen.push({ method: "OTHER", url: String(req.url), headers: req.headers, body: "" }); res.end("other"); });
    await new Promise<void>((ok) => other.listen(0, "127.0.0.1", ok));
    const otherPort = (other.address() as AddressInfo).port;
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 3);
    openHttp(relay, 3, { port: otherPort, recipeId: "app", path: "/page", headers: { host: `127.0.0.1:${otherPort}`, "x-target-port": String(otherPort) } });
    await until(() => r.controls().some((m) => m.t === "end" || m.t === "error"));
    expect(r.controls().map((m) => m.t)).toEqual(["head", "end"]);
    expect(seen.map((s) => s.method)).toEqual(["GET"]);
    expect(seen[0].headers.host).toBe(`127.0.0.1:${appPort}`);
    expect(seen[0].headers["x-target-port"]).toBe(String(otherPort)); // a header, not an address
    other.closeAllConnections();
    await new Promise<void>((ok) => other.close(() => ok()));
    await relay.stop();
  });

  it("a path that would name another host is refused, and the app is never asked", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    for (const [i, path] of ["//evil.com/x", "/\\evil.com/x", "/a\u0000b"].entries()) {
      const r = replies(relay, 10 + i);
      openHttp(relay, 10 + i, { path });
      await until(() => r.controls().length > 0);
      expect(r.controls()[0].t).toBe("error"); // the `end` that follows is for a stream already closed
    }
    expect(seen).toHaveLength(0);
    await relay.stop();
  });

  it("only a recipe with fullApp is reached; an unknown recipe is not on the machine", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const tool = replies(relay, 20);
    openHttp(relay, 20, { recipeId: "tool" });
    await until(() => tool.controls().length > 0);
    expect(tool.controls()[0]).toMatchObject({ t: "error", error: "Small tool cannot be opened as a full app" });
    const unknown = replies(relay, 21);
    openHttp(relay, 21, { recipeId: "nope" });
    await until(() => unknown.controls().length > 0);
    expect(unknown.controls()[0]).toMatchObject({ t: "error", error: "nope is not on this machine" });
    expect(seen).toHaveLength(0);
    await relay.stop();
  });

  it("a redirect is passed on, not followed; each set-cookie line stays its own", async () => {
    const { relay } = rig();
    await relay.listen();
    const red = replies(relay, 30);
    openHttp(relay, 30, { path: "/redirect" });
    await until(() => red.controls().some((m) => m.t === "end"));
    expect(red.controls()[0]).toMatchObject({ t: "head", status: 302 });
    expect(red.controls()[0].headers.location).toBe("/page");
    const cook = replies(relay, 31);
    openHttp(relay, 31, { path: "/cookies" });
    await until(() => cook.controls().some((m) => m.t === "end"));
    expect(cook.controls()[0].headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    await relay.stop();
  });

  it("a big answer comes in pieces well under the frame limit", async () => {
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 40);
    openHttp(relay, 40, { path: "/big" });
    await until(() => r.controls().some((m) => m.t === "end"));
    const pieces = r.data();
    expect(pieces.length).toBeGreaterThanOrEqual(4);
    expect(pieces.every((p) => p.length <= PROXY_CHUNK_BYTES)).toBe(true);
    expect(Buffer.concat(pieces).toString()).toBe("y".repeat(200_000));
    await relay.stop();
  });

  it("an app that is not running is named, with its port", async () => {
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 50);
    openHttp(relay, 50, { recipeId: "gone" });
    await until(() => r.controls().length > 0);
    expect(r.controls()[0]).toMatchObject({ t: "error", error: `Old app is not running (nothing answers on port ${deadPort})` });
    await relay.stop();
  });

  it("a request body over the limit fails before the app is asked", async () => {
    seen.length = 0;
    const { relay } = rig({ maxRequestBytes: 10 });
    await relay.listen();
    const r = replies(relay, 60);
    openHttp(relay, 60, { method: "POST", path: "/echo", headers: {} }, Buffer.from("0123456789x"));
    await until(() => r.controls().length > 0);
    expect(r.controls()[0]).toMatchObject({ t: "error" });
    expect(String(r.controls()[0].error)).toContain("over 0 MB");
    await sleep(100);
    expect(seen).toHaveLength(0);
    await relay.stop();
  });

  it("a stream the client closes stops the download", async () => {
    const { relay, session } = rig();
    await relay.listen();
    const r = replies(relay, 70);
    openHttp(relay, 70, { path: "/slow" });
    await until(() => r.data().length === 1);
    session.handle(JSON.stringify({ t: "close", sid: sidOf(70) }));
    await sleep(400); // the second piece would have come by now
    expect(r.data().length).toBe(1);
    expect(r.controls().map((m) => m.t)).toEqual(["head"]); // nothing more is said about a closed stream
    await relay.stop();
  });
});

describe("the proxy: WebSocket", () => {
  let chat: MiniWs;
  beforeAll(async () => {
    chat = new MiniWs();
    chat.echo = true;
    await chat.listen();
    writeRecipe("chat", { name: "Chat app", port: Number(chat.url.split(":")[2]), fullApp: { path: "/" } });
  });
  afterAll(async () => { await chat.stop(); });

  it("text and binary frames go both ways, each with its kind byte; a close reaches the app", async () => {
    chat.received.length = 0;
    chat.closes.length = 0;
    const { relay, session } = rig();
    await relay.listen();
    const r = replies(relay, 80);
    session.handle(JSON.stringify({ t: "open", sid: sidOf(80), recipeId: "chat", method: "GET", path: "/ws?token=1", headers: { cookie: "sid=x" }, ws: true }));
    session.handle(JSON.stringify({ t: "end", sid: sidOf(80) })); // a GET's empty body; nothing changes
    await until(() => r.controls().length > 0);
    expect(r.controls()).toEqual([{ t: "head", sid: sidOf(80), status: 101, headers: {} }]);
    expect(chat.url).toContain(":");
    expect(chat.headers.cookie).toBeUndefined();
    relay.onFrame?.(2, Buffer.concat([sid(80), Buffer.from([1]), Buffer.from("hi there")]));
    relay.onFrame?.(2, Buffer.concat([sid(80), Buffer.from([2]), Buffer.from([0, 1, 2, 255])]));
    await until(() => r.data().length >= 2);
    expect(chat.received.map((f) => [f.op, f.data.toString("hex")])).toEqual([[1, Buffer.from("hi there").toString("hex")], [2, "000102ff"]]);
    expect(r.data().map((p) => [p[0], p.subarray(1).toString("hex")])).toEqual([[1, Buffer.from("hi there").toString("hex")], [2, "000102ff"]]);
    session.handle(JSON.stringify({ t: "close", sid: sidOf(80), code: 1000, reason: "client went away" }));
    await until(() => chat.closes.length === 1);
    expect(chat.closes[0]).toEqual({ code: 1000, reason: "client went away" });
    await relay.stop();
  });

  it("an app that refuses the upgrade is reported, and nothing is streamed", async () => {
    const { relay, session } = rig();
    await relay.listen();
    const r = replies(relay, 81);
    session.handle(JSON.stringify({ t: "open", sid: sidOf(81), recipeId: "app", method: "GET", path: "/page", headers: {}, ws: true }));
    await until(() => r.controls().length > 0);
    expect(r.controls()[0]).toMatchObject({ t: "error" });
    expect(String(r.controls()[0].error)).toContain("My app refused the WebSocket connection");
    expect(r.data()).toEqual([]);
    await relay.stop();
  }, 20_000);
});
