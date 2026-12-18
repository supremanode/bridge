/**
 * Block B02 — the bridge's preview proxy: a `preview:<port>` stream is one
 * request to `127.0.0.1:<port>` on this machine, and only when the port is one
 * a preview may use (1024 to 65535, not on the blocked list, not this bridge's
 * own). The relay names the port; no frame can name another one.
 *
 * "The relay" is a `MiniWs` server whose frames go straight into a session;
 * "the dev server" is an HTTP server (and, for a WebSocket stream, a `MiniWs`
 * in echo mode) on an ephemeral port.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blockedPreviewPorts,
  createProxyHandler,
  createSession,
  ownBridgePorts,
  PREVIEW_BLOCKED_PORTS,
  PREVIEW_BRIDGE_PORTS,
  previewPortOf,
  TUNNEL_SID_BYTES,
} from "../tunnel.js";
import { MiniWs } from "./mini-ws.js";

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
const seen: Seen[] = [];
let app: http.Server;
let appPort: number;
let deadPort: number;
let silentPort: number;
let home: string;
/** The ports this (pretend) bridge listens on itself. */
let ownPorts: number[];
const sidOf = (n: number) => Buffer.alloc(TUNNEL_SID_BYTES, n).toString("hex");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "suprema-preview-"));
  const probe = http.createServer();
  await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
  deadPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((ok) => probe.close(() => ok()));
  const probe2 = http.createServer();
  await new Promise<void>((ok) => probe2.listen(0, "127.0.0.1", ok));
  silentPort = (probe2.address() as AddressInfo).port;
  await new Promise<void>((ok) => probe2.close(() => ok()));

  app = http.createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (c: Buffer) => body.push(c));
    req.on("end", () => {
      const url = String(req.url);
      seen.push({ method: String(req.method), url, headers: req.headers, body: Buffer.concat(body).toString() });
      const path = url.split("?")[0];
      if (path === "/page") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<h1>Dev</h1>"); return; }
      if (path === "/echo") { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(Buffer.concat(body)); return; }
      if (path === "/cookies") { res.writeHead(200, { "set-cookie": ["a=1; Path=/", "b=2; Path=/"], "content-type": "application/json" }); res.end("{}"); return; }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
  appPort = (app.address() as AddressInfo).port;
  // As the bridge's own wiring reports it: the dead port stands in for the status port it listens on.
  ownPorts = ownBridgePorts(deadPort);
});

afterAll(async () => {
  app.closeAllConnections();
  await new Promise<void>((ok) => app.close(() => ok()));
  rmSync(home, { recursive: true, force: true });
});

/** A relay (MiniWs) wired to a session whose handler is the proxy, told which ports are its own. */
function rig(o: { maxRequestBytes?: number; own?: number[] } = {}) {
  const relay = new MiniWs();
  const session = createSession({
    handler: createProxyHandler({ home, log: () => {}, ownPorts: () => o.own ?? ownPorts }),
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
/** Opens stream `n` as an HTTP request to a port and ends its (maybe empty) body at once. */
function openHttp(relay: MiniWs, n: number, recipeId: string, m: Record<string, unknown>, body?: Buffer) {
  relay.onFrame?.(1, Buffer.from(JSON.stringify({ t: "open", sid: sidOf(n), recipeId, method: "GET", path: "/page", headers: {}, ...m })));
  if (body) for (let at = 0; at < body.length; at += 8) relay.onFrame?.(2, Buffer.concat([sid(n), body.subarray(at, at + 8)]));
  relay.onFrame?.(1, Buffer.from(JSON.stringify({ t: "end", sid: sidOf(n) })));
}

describe("the ports a preview may use", () => {
  it("is 1024 to 65535, by the name the relay gives the stream, and nothing else", () => {
    expect(previewPortOf("preview:3000")).toBe(3000);
    expect(previewPortOf("preview:1024")).toBe(1024);
    expect(previewPortOf("preview:65535")).toBe(65535);
    expect(previewPortOf("preview:80")).toBeNull();
    expect(previewPortOf("preview:1023")).toBeNull();
    expect(previewPortOf("preview:65536")).toBeNull();
    expect(previewPortOf("preview:3000.5")).toBeNull();
    expect(previewPortOf("preview:abc")).toBeNull();
    expect(previewPortOf("preview:")).toBeNull();
    expect(previewPortOf("ollama")).toBeNull();
    expect(previewPortOf("previewx3000")).toBeNull();
  });

  it("never a database port, by default", () => {
    expect(PREVIEW_BLOCKED_PORTS).toEqual([5432, 3306, 6379, 27017]);
    for (const port of PREVIEW_BLOCKED_PORTS) expect(previewPortOf(`preview:${port}`)).toBeNull();
    expect(previewPortOf("preview:5433")).toBe(5433); // the list is exact, not a range
  });

  it("is the operator's list: a replaced one, an empty one, or the default when nothing is set", () => {
    expect(blockedPreviewPorts({ BRIDGE_PREVIEW_BLOCKED_PORTS: "5432, 9766,,x" })).toEqual([5432, 9766]);
    expect(blockedPreviewPorts({ BRIDGE_PREVIEW_BLOCKED_PORTS: "=" })).toEqual([]);
    expect(blockedPreviewPorts({ BRIDGE_PREVIEW_BLOCKED_PORTS: "0, 70000" })).toEqual([]);
    expect(blockedPreviewPorts({})).toEqual([5432, 3306, 6379, 27017]);
    // An operator who emptied the list takes the database ports at their word.
    expect(previewPortOf("preview:5432", [], [])).toBe(5432);
  });

  it("is never this bridge's own: the status port, and the ports it may move to", () => {
    expect(ownBridgePorts(9765, [3000])).toEqual([3000, ...range(PREVIEW_BRIDGE_PORTS.from, PREVIEW_BRIDGE_PORTS.to), 9765]);
    expect(ownBridgePorts(null)).toEqual(range(PREVIEW_BRIDGE_PORTS.from, PREVIEW_BRIDGE_PORTS.to));
    expect(ownBridgePorts(null)).toContain(9775); // the tailnet check's port
    for (const port of [9765, 9775, 9799]) expect(previewPortOf(`preview:${port}`, ownBridgePorts(9765))).toBeNull();
    expect(previewPortOf("preview:9789", ownBridgePorts(null))).toBeNull();
    expect(previewPortOf("preview:3000", ownBridgePorts(9765, [3000]))).toBeNull();
    expect(previewPortOf("preview:3001", ownBridgePorts(9765, [3000]))).toBe(3001);
  });
});

function range(from: number, to: number) {
  const out: number[] = [];
  for (let p = from; p <= to; p++) out.push(p);
  return out;
}

describe("the preview proxy: HTTP", () => {
  it("a preview stream reaches the port it names, with the request's headers but none of the session's", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 1);
    openHttp(relay, 1, `preview:${appPort}`, { method: "GET", path: "/page?x=1", headers: { cookie: "sid=x", authorization: "Bearer y", host: "abc.p.widgets.example.com", accept: "text/html", "x-keep": "1" } });
    await until(() => r.controls().some((m) => m.t === "end" || m.t === "error"));
    expect(r.controls().map((m) => m.t)).toEqual(["head", "end"]);
    expect(r.controls()[0].status).toBe(200);
    expect(r.controls()[0].headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(Buffer.concat(r.data()).toString()).toBe("<h1>Dev</h1>");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "GET", url: "/page?x=1", body: "" });
    expect(seen[0].headers.host).toBe(`127.0.0.1:${appPort}`);
    expect(seen[0].headers.accept).toBe("text/html");
    expect(seen[0].headers["x-keep"]).toBe("1");
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers.authorization).toBeUndefined();
    await relay.stop();
  });

  it("a POST body arrives whole, and each of the dev server's set-cookie lines stays its own for the relay to scope", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const body = Buffer.from("hello ".repeat(2_000));
    const post = replies(relay, 2);
    openHttp(relay, 2, `preview:${appPort}`, { method: "POST", path: "/echo", headers: { "content-type": "application/octet-stream", "content-length": String(body.length) } }, body);
    await until(() => post.controls().some((m) => m.t === "end" || m.t === "error"));
    expect(post.controls().map((m) => m.t)).toEqual(["head", "end"]);
    expect(Buffer.concat(post.data()).equals(body)).toBe(true);
    expect(seen[0].body.length).toBe(body.length);
    const cook = replies(relay, 3);
    openHttp(relay, 3, `preview:${appPort}`, { path: "/cookies" });
    await until(() => cook.controls().some((m) => m.t === "end"));
    expect(cook.controls()[0].headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    await relay.stop();
  });

  it("a port nothing answers on is named, with its number", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 4);
    openHttp(relay, 4, `preview:${silentPort}`, {});
    await until(() => r.controls().length > 0);
    expect(r.controls()[0]).toMatchObject({ t: "error", error: `Port ${silentPort} is not running (nothing answers on port ${silentPort})` });
    expect(r.data()).toEqual([]);
    await relay.stop();
  });

  it("a port a preview may not use fails before anything on this machine is asked", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const refused = ["preview:5432", "preview:3306", "preview:6379", "preview:27017", `preview:${deadPort}`, "preview:9799", "preview:80", "preview:70000", "preview:abc", "preview:-1"];
    refused.forEach((recipeId, i) => openHttp(relay, 10 + i, recipeId, {}));
    await until(() => refused.every((_id, i) => replies(relay, 10 + i).controls().length > 0));
    refused.forEach((_id, i) => {
      const said = replies(relay, 10 + i).controls();
      expect(said.map((m) => m.t)).toEqual(["error", "close"]); // said once, then the stream is closed
      expect(said[0]).toMatchObject({ t: "error", error: `${refused[i]} is not a port a preview may use on this machine` });
    });
    await sleep(100);
    expect(seen).toHaveLength(0);
    await relay.stop();
  });

  it("a name that is not a preview's is looked up as before, among the recipes", async () => {
    seen.length = 0;
    const { relay } = rig();
    await relay.listen();
    const r = replies(relay, 30);
    openHttp(relay, 30, "app", {}); // no recipe named "app" exists in this home
    await until(() => r.controls().length > 0);
    expect(r.controls().map((m) => m.t)).toEqual(["error", "close"]);
    expect(r.controls()[0]).toMatchObject({ t: "error", error: "app is not on this machine" });
    await relay.stop();
  });
});

describe("the preview proxy: WebSocket (a dev server's live reload)", () => {
  let chat: MiniWs;
  beforeAll(async () => {
    chat = new MiniWs();
    chat.echo = true;
    await chat.listen();
  });
  afterAll(async () => { await chat.stop(); });

  it("text and binary frames go both ways, each with its kind byte; a close reaches the dev server", async () => {
    chat.received.length = 0;
    chat.closes.length = 0;
    const chatPort = Number(chat.url.split(":")[2]);
    const { relay, session } = rig();
    await relay.listen();
    const r = replies(relay, 80);
    session.handle(JSON.stringify({ t: "open", sid: sidOf(80), recipeId: `preview:${chatPort}`, method: "GET", path: "/ws?token=1", headers: { cookie: "sid=x" }, ws: true }));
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

  it("a dev server that refuses the upgrade is reported, and nothing is streamed", async () => {
    const { relay, session } = rig();
    await relay.listen();
    const r = replies(relay, 81);
    session.handle(JSON.stringify({ t: "open", sid: sidOf(81), recipeId: `preview:${appPort}`, method: "GET", path: "/page", headers: {}, ws: true }));
    await until(() => r.controls().length > 0);
    expect(r.controls()[0]).toMatchObject({ t: "error" });
    expect(String(r.controls()[0].error)).toContain(`Port ${appPort} refused the WebSocket connection`);
    expect(r.data()).toEqual([]);
    await relay.stop();
  }, 20_000);

  it("a refused port gets no WebSocket either", async () => {
    const { relay, session } = rig();
    await relay.listen();
    const r = replies(relay, 82);
    session.handle(JSON.stringify({ t: "open", sid: sidOf(82), recipeId: "preview:5432", method: "GET", path: "/", headers: {}, ws: true }));
    await until(() => r.controls().length > 0);
    expect(r.controls()[0]).toMatchObject({ t: "error", error: "preview:5432 is not a port a preview may use on this machine" });
    await relay.stop();
  });
});
