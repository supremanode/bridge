/**
 * Bridge side of the relay tunnel (Widgets v2 W12).
 *
 * The bridge can only reach out, so the relay asks for this channel in the
 * task poll (`tunnelWanted: true`) and the bridge opens one WebSocket to
 * `/v1/tunnel` with the token its poll uses. Every request or WebSocket of a
 * full-app session is one stream inside it. The frames are the ones the
 * relay's `tunnel.ts` describes:
 *
 *  - JSON text for control. Relay → bridge: `{t:"open", sid, recipeId, method,
 *    path, headers, ws?}`, `{t:"end", sid}` (the request body is complete),
 *    `{t:"close", sid, code?, reason?}` (the client went away). Bridge → relay:
 *    `{t:"head", sid, status, headers}`, `{t:"end", sid}` (the response is
 *    complete), `{t:"close", sid, code?, reason?}`, `{t:"error", sid, error}`.
 *  - Binary for data in both directions: the 16-byte stream id, then the
 *    payload. In a WebSocket stream (`ws: true`) one kind byte follows the id:
 *    1 for a text frame (UTF-8), 2 for a binary frame.
 *
 * Limits: 1 MB per frame (a frame over it closes the socket with 4001), and
 * the socket is closed after ten minutes with no traffic and no open stream.
 * A newer relay replaces an older socket, so a close is never retried here:
 * the relay asks again through the poll.
 *
 * Security: the relay names a recipe and never a port. The proxy handler below
 * (W13) looks the recipe up on this machine and talks to
 * `127.0.0.1:<recipe.port>` only; nothing a frame says about a port is ever
 * read here. Only a recipe with `fullApp` is reached at all.
 *
 * Block B02 adds the one exception, and it is not a frame's say-so either: a
 * stream named `preview:<port>` is a dev server the user picked in the app's
 * preview panel, and the handler below opens `127.0.0.1:<port>` for it only
 * when the port is one a preview may use: 1024 to 65535, never a database's
 * (`PREVIEW_BLOCKED_PORTS`), never this bridge's own ports (`ownPorts`).
 */

import type { WidgetRecipe } from "./widgetRecipe.js";
import { findRecipe, loadRecipes } from "./recipes.js";

export const TUNNEL_PATH = "/v1/tunnel";
export const TUNNEL_MAX_FRAME_BYTES = 1024 * 1024;
export const TUNNEL_IDLE_MS = 10 * 60_000;
export const TUNNEL_IDLE_CHECK_MS = 20_000;
export const TUNNEL_SID_BYTES = 16;

/** Close codes shared with the relay (4000–4999 are free for use; the browser API refuses 1009 as an argument). */
export const TUNNEL_CLOSE = {
  gone: 4000,
  limit: 4001,
  idle: 4002,
} as const;

export type FrameHeaders = Record<string, string | string[]>;
/** What a WebSocket frame carries. */
export type WsKind = "text" | "binary";
const WS_TEXT = 1;
const WS_BINARY = 2;

const kindByte = (kind?: WsKind): number => (kind === "text" ? WS_TEXT : WS_BINARY);

/** A stream id as the relay writes it: 16 bytes in lowercase hex. */
const SID_HEX = /^[0-9a-f]{32}$/;

/**
 * One stream as the relay opened it. The handler sets `onData`, `onEnd` and
 * `onClose` (where the relay's request body goes, and when the client goes
 * away), then answers through `head`, `send`, `end`, `close` or `fail`.
 */
export interface LocalStream {
  /** 16 bytes. */
  readonly sid: Buffer;
  /** The recipe the relay named; the handler decides what it may reach. */
  readonly recipeId: string;
  readonly method: string;
  readonly path: string;
  readonly headers: FrameHeaders;
  /** True when the stream is a WebSocket to the app (W13), not an HTTP request. */
  readonly ws: boolean;
  /** A chunk of the request body, or of a client's WebSocket frame (then with its kind). */
  onData(chunk: Buffer, kind?: WsKind): void;
  /** The request body is complete (the response may still come). */
  onEnd(): void;
  /** The client went away, or the tunnel dropped. Nothing more can be sent. */
  onClose(code?: number, reason?: string): void;
  /** The app's status and headers, before any data. */
  head(status: number, headers: FrameHeaders): void;
  /** A chunk of the app's response, or an app's WebSocket frame (then with its kind). */
  send(chunk: Buffer, kind?: WsKind): void;
  /** The response is complete. */
  end(): void;
  /** The app's WebSocket closed. */
  close(code?: number, reason?: string): void;
  /** The app could not be reached or refused; the relay ends the stream with this reason. */
  fail(error: string): void;
}

/** Runs one stream. Called at once with the stream; owns nothing else. */
export type TunnelHandler = (stream: LocalStream) => void;

/** The smallest WebSocket surface this module uses (Node's built-in one has it). */
export interface TunnelSocket {
  readonly readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}
export type TunnelSocketCtor = new (url: string, init: { headers: Record<string, string> }) => TunnelSocket;

export interface SessionOptions {
  handler: TunnelHandler;
  /** Sends one frame to the relay: a string (control) or bytes (16-byte sid + payload). */
  send(frame: string | Uint8Array): void;
  log?: (message: string) => void;
}

interface Local {
  stream: LocalStream;
  done: boolean;
}

/** `close-socket`: the frame was over the limit and the socket must go. */
export type FrameVerdict = "ok" | "close-socket" | "ignored";

/**
 * The stream bookkeeping of one socket, without the socket: frames in, frames
 * out. `startTunnel` below owns the socket and the idle clock.
 */
export function createSession(o: SessionOptions) {
  const streams = new Map<string, Local>();
  const control = (frame: Record<string, unknown>) => o.send(JSON.stringify(frame));

  const finish = (l: Local, code?: number, reason?: string) => {
    if (l.done) return;
    l.done = true;
    streams.delete(l.stream.sid.toString("hex"));
    try { l.stream.onClose(code, reason); } catch (e) { o.log?.(`tunnel: a stream handler threw on close (${e instanceof Error ? e.message : String(e)})`); }
  };

  const open = (m: Record<string, unknown>) => {
    const sidHex = m.sid as string;
    if (streams.has(sidHex)) { control({ t: "close", sid: sidHex }); return; } // the relay already has this one open
    const sid = Buffer.from(sidHex, "hex");
    const l: Local = { done: false, stream: null as unknown as LocalStream };
    const live = () => !l.done;
    const h = m.headers;
    l.stream = {
      sid,
      recipeId: String(m.recipeId),
      method: String(m.method),
      path: String(m.path),
      headers: h && typeof h === "object" && !Array.isArray(h) ? (h as FrameHeaders) : {},
      ws: m.ws === true,
      onData: () => {},
      onEnd: () => {},
      onClose: () => {},
      head: (status, headers) => { if (live()) control({ t: "head", sid: sidHex, status, headers }); },
      send: (chunk, kind) => {
        if (!live()) return;
        if (!l.stream.ws) { o.send(Buffer.concat([sid, chunk])); return; }
        o.send(Buffer.concat([sid, Buffer.from([kindByte(kind)]), chunk]));
      },
      end: () => {
        // "The response is complete": the relay closes its side of the stream on this.
        if (!live()) return;
        l.done = true;
        streams.delete(sidHex);
        control({ t: "end", sid: sidHex });
      },
      close: (code, reason) => {
        if (!live()) return;
        l.done = true;
        streams.delete(sidHex);
        control({ t: "close", sid: sidHex, ...(code !== undefined ? { code } : {}), ...(reason ? { reason: String(reason).slice(0, 200) } : {}) });
      },
      fail: (error) => {
        if (!live()) return;
        l.done = true;
        streams.delete(sidHex);
        control({ t: "error", sid: sidHex, error: String(error).slice(0, 500) });
      },
    };
    streams.set(sidHex, l);
    try { o.handler(l.stream); } catch (e) { l.stream.fail(e instanceof Error ? e.message : String(e)); }
  };

  const text = (data: string): FrameVerdict => {
    let m: Record<string, unknown>;
    try { m = JSON.parse(data); } catch { return "ignored"; }
    if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.sid !== "string" || !SID_HEX.test(m.sid)) return "ignored";
    if (m.t === "open") {
      if (typeof m.recipeId !== "string" || !m.recipeId || typeof m.method !== "string" || typeof m.path !== "string") { control({ t: "close", sid: m.sid }); return "ok"; }
      open(m);
      return "ok";
    }
    const l = streams.get(m.sid);
    if (!l) { control({ t: "close", sid: m.sid }); return "ok"; }
    if (m.t === "end") { try { l.stream.onEnd(); } catch (e) { o.log?.(`tunnel: a stream handler threw (${e instanceof Error ? e.message : String(e)})`); } }
    else if (m.t === "close") finish(l, Number.isInteger(m.code) ? (m.code as number) : undefined, typeof m.reason === "string" ? m.reason : undefined);
    else return "ignored";
    return "ok";
  };

  const binary = (bytes: Uint8Array): FrameVerdict => {
    if (bytes.byteLength < TUNNEL_SID_BYTES) return "ignored"; // not a stream frame
    const sidHex = Buffer.from(bytes.subarray(0, TUNNEL_SID_BYTES)).toString("hex");
    const l = streams.get(sidHex);
    if (!l) { control({ t: "close", sid: sidHex }); return "ok"; }
    if (l.done) return "ok";
    const payload = Buffer.from(bytes.subarray(TUNNEL_SID_BYTES));
    if (l.stream.ws) {
      if (payload.length < 1) return "ok"; // a WebSocket frame without its kind byte
      try { l.stream.onData(payload.subarray(1), payload[0] === WS_TEXT ? "text" : "binary"); } catch (e) { o.log?.(`tunnel: a stream handler threw (${e instanceof Error ? e.message : String(e)})`); }
      return "ok";
    }
    try { l.stream.onData(payload); } catch (e) { o.log?.(`tunnel: a stream handler threw (${e instanceof Error ? e.message : String(e)})`); }
    return "ok";
  };

  return {
    handle(data: string | ArrayBuffer | Uint8Array): FrameVerdict {
      if (typeof data === "string") return text(data);
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      if (bytes.byteLength > TUNNEL_MAX_FRAME_BYTES) return "close-socket";
      return binary(bytes);
    },
    /** The socket is gone: every open stream is told so, and nothing more is sent. */
    dropped(reason: string) {
      for (const l of [...streams.values()]) finish(l, 1006, reason);
    },
    count: () => streams.size,
  };
}

export interface TunnelOptions {
  relayUrl: string;
  /** The bridge's poll headers (bridge id + capability token), read each time a socket opens. */
  headers: () => Record<string, string>;
  handler: TunnelHandler;
  log?: (message: string) => void;
  idleMs?: number;
  idleCheckMs?: number;
  /** Node's built-in WebSocket unless a test passes another one. */
  Socket?: TunnelSocketCtor;
  now?: () => number;
}

export interface BridgeTunnel {
  readonly url: string;
  /** True while the socket is open. */
  readonly open: boolean;
  /** Resolves when the socket has closed. */
  readonly done: Promise<{ code: number; reason: string }>;
  streams(): number;
  /** Close from here (the bridge is stopping). The relay asks again when it needs to. */
  stop(code?: number, reason?: string): void;
}

/** `https://relay` → `wss://relay/v1/tunnel` (the relay address is an origin). */
export function tunnelUrl(relayUrl: string): string {
  const u = new URL(TUNNEL_PATH, relayUrl);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  return u.toString();
}

/** Opens the tunnel socket. One per bridge; the caller keeps it while `open` is true. */
export function startTunnel(o: TunnelOptions): BridgeTunnel {
  const url = tunnelUrl(o.relayUrl);
  const Socket = o.Socket || (globalThis.WebSocket as unknown as TunnelSocketCtor);
  if (!Socket) throw new Error("this Node has no WebSocket; the tunnel needs Node 22 or later");
  const idleMs = o.idleMs ?? TUNNEL_IDLE_MS;
  const now = o.now || (() => Date.now());
  let lastActivity = now();
  let closed = false;
  let settle!: (r: { code: number; reason: string }) => void;
  const done = new Promise<{ code: number; reason: string }>((ok) => { settle = ok; });

  const ws = new Socket(url, { headers: o.headers() });
  ws.binaryType = "arraybuffer";
  const session = createSession({
    handler: o.handler,
    send: (frame) => {
      if (closed || ws.readyState !== 1) return; // a closed tunnel sends nothing
      lastActivity = now();
      ws.send(frame);
    },
    log: o.log,
  });
  ws.onopen = () => { lastActivity = now(); o.log?.(`tunnel: open (${url})`); };
  ws.onmessage = (ev) => {
    lastActivity = now();
    if (session.handle(ev.data) === "close-socket") ws.close(TUNNEL_CLOSE.limit, "frame too large");
  };
  ws.onclose = (ev) => {
    if (closed) return;
    closed = true;
    clearTimeout(errorTimer);
    clearInterval(timer);
    session.dropped("tunnel closed");
    o.log?.(`tunnel: closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})`);
    settle({ code: ev.code, reason: ev.reason });
  };
  let errorTimer: NodeJS.Timeout | undefined;
  ws.onerror = (ev) => {
    const why = (ev as { message?: string; error?: { message?: string } })?.message || (ev as { error?: { message?: string } })?.error?.message || "the relay did not take the socket";
    o.log?.(`tunnel: error (${why})`);
    // Node 22 can fire error without the close event after a refused handshake: settle anyway, a second later.
    if (closed) return;
    errorTimer = setTimeout(() => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      session.dropped("tunnel error");
      settle({ code: 1006, reason: why });
    }, 1_000);
    errorTimer.unref?.();
  };
  const timer = setInterval(() => {
    if (closed) return;
    if (session.count() > 0) { lastActivity = now(); return; } // an open stream is never idle
    if (now() - lastActivity >= idleMs) ws.close(TUNNEL_CLOSE.idle, "idle");
  }, o.idleCheckMs ?? TUNNEL_IDLE_CHECK_MS);
  timer.unref?.();

  return {
    url,
    get open() { return !closed && ws.readyState === 1; },
    done,
    streams: () => session.count(),
    stop: (code = 1000, reason = "stopped") => { if (!closed) ws.close(code, reason); },
  };
}

/* ─── The proxy (W13): one stream is one request to 127.0.0.1:<recipe.port> ─── */

/**
 * Request headers that never reach the app: the session's own (the widget
 * origin has its own login, W14), and the ones a proxy writes itself.
 */
export const PROXY_DROP_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "cookie", "authorization", "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "http2-settings", "proxy-connection",
  "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol",
]);
/** Response headers the relay writes itself, or cannot reuse as they are. */
export const PROXY_DROP_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
]);
/** A request body is held in memory until it is complete; over this the stream fails. */
export const PROXY_MAX_REQUEST_BYTES = 25 * 1024 * 1024;
/** Pieces of a response body, so every frame stays far under the tunnel's limit. */
export const PROXY_CHUNK_BYTES = 64 * 1024;

/** Block B02: the stream name of a previewed dev server, `preview:<port>`. */
export const PREVIEW_RECIPE_PREFIX = "preview:";
/** Announced in the bridge's status: 1 = this bridge opens a previewed port through the tunnel; 2 = it also serves one over its tailnet (Block B03). */
export const PREVIEW_BRIDGE_LEVEL = 2;
export const PREVIEW_MIN_PORT = 1024;
export const PREVIEW_MAX_PORT = 65535;
/** The ports the bridge itself listens on: its API (9765, upward when taken) and its verify page. */
export const PREVIEW_BRIDGE_PORTS = { from: 9760, to: 9799 };
/** Never previewed by default: a preview is for a dev server, and these hold data. */
export const PREVIEW_BLOCKED_PORTS: readonly number[] = [5432, 3306, 6379, 27017];
const PREVIEW_BLOCKED_ENV = "BRIDGE_PREVIEW_BLOCKED_PORTS";

/** The database (and similar) ports a preview may never use. The list is the operator's: `BRIDGE_PREVIEW_BLOCKED_PORTS=5432,3306` replaces it, `=` empty means none. */
export function blockedPreviewPorts(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = env[PREVIEW_BLOCKED_ENV];
  if (raw === undefined) return [...PREVIEW_BLOCKED_PORTS];
  return raw.split(",").map((p) => Number(p.trim())).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
}

type Target = { ok: true; name: string; port: number } | { ok: false; why: string; name: string };

/** The user's own bridge, as the handler must not preview it: this process's ports. */
export function ownBridgePorts(apiPort: number | null, extra: number[] = []): number[] {
  const out = [...extra];
  for (let p = PREVIEW_BRIDGE_PORTS.from; p <= PREVIEW_BRIDGE_PORTS.to; p++) out.push(p);
  if (apiPort !== null) out.push(apiPort);
  return out;
}

/**
 * The port a stream's name asks for, when it is a preview's. Null when the name
 * is not a preview's, or when it is one this bridge refuses: outside 1024 to
 * 65535, on the blocked list, or its own.
 */
export function previewPortOf(recipeId: string, ownPorts: readonly number[] = [], blocked: readonly number[] = blockedPreviewPorts()): number | null {
  if (!recipeId.startsWith(PREVIEW_RECIPE_PREFIX)) return null;
  const port = Number(recipeId.slice(PREVIEW_RECIPE_PREFIX.length));
  if (!Number.isInteger(port) || port < PREVIEW_MIN_PORT || port > PREVIEW_MAX_PORT) return null;
  if (blocked.includes(port) || ownPorts.includes(port)) return null;
  return port;
}

export interface ProxyOptions {
  /** Home directory, as `loadRecipes` takes it. */
  home?: string;
  fetchImpl?: typeof fetch;
  /** Node's built-in WebSocket unless a test passes another one. */
  Socket?: TunnelSocketCtor;
  log?: (message: string) => void;
  maxRequestBytes?: number;
  chunkBytes?: number;
  /** Block B02: the ports this bridge listens on, which a preview must never name. Read at each stream. */
  ownPorts?: () => number[];
}

/** The app's request headers: what came minus the dropped ones, plus the host it expects. */
export function proxyRequestHeaders(port: number, h: FrameHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) {
    const key = k.toLowerCase();
    if (PROXY_DROP_REQUEST_HEADERS.has(key)) continue;
    out[key] = v;
  }
  out.host = `127.0.0.1:${port}`;
  return out;
}

function toHeadersInit(h: Record<string, string | string[]>): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(h)) for (const line of Array.isArray(v) ? v : [v]) out.append(k, line);
  return out;
}

function responseHeadersOf(h: Headers): FrameHeaders {
  const out: FrameHeaders = {};
  h.forEach((value, key) => {
    if (key === "set-cookie") return; // `forEach` joins them; written below one by one
    if (PROXY_DROP_RESPONSE_HEADERS.has(key)) return;
    out[key] = value;
  });
  const cookies = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
  if (cookies.length) out["set-cookie"] = cookies;
  return out;
}

/** The one address a stream may reach: the recipe's port on this machine. */
function targetUrl(port: number, path: string, ws: boolean): URL | null {
  // Two leading slashes (or a backslash) would name another host.
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\") || /[\u0000-\u001f\u007f]/.test(path)) return null;
  try {
    const u = new URL(`http://127.0.0.1:${port}${path}`);
    if (u.hostname !== "127.0.0.1" || (u.port || "80") !== String(port)) return null;
    if (ws) u.protocol = "ws:";
    return u;
  } catch {
    return null;
  }
}

function describe(error: unknown, app: { name: string; port: number }): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  if (cause?.code === "ECONNREFUSED") return `${app.name} is not running (nothing answers on port ${app.port})`;
  const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : String(error));
  return `${app.name} did not answer (${detail})`;
}

async function runHttp(stream: LocalStream, port: number, name: string, url: URL, headers: Record<string, string | string[]>, o: ProxyOptions, maxRequest: number, chunkBytes: number): Promise<void> {
  const parts: Buffer[] = [];
  let size = 0;
  let started = false;
  let aborted = false;
  const ac = new AbortController();
  stream.onData = (chunk) => {
    if (started) return;
    size += chunk.length;
    if (size > maxRequest) {
      started = true;
      parts.length = 0;
      stream.fail(`the request is over ${Math.round(maxRequest / (1024 * 1024))} MB, which the tunnel does not carry`);
      return;
    }
    parts.push(chunk);
  };
  // The relay sends `end` once the body is complete (at once, when there is none).
  stream.onEnd = () => {
    if (started) return;
    started = true;
    void go(Buffer.concat(parts));
  };
  stream.onClose = () => { aborted = true; ac.abort(); };

  const go = async (body: Buffer) => {
    try {
      const res = await (o.fetchImpl || fetch)(url, { method: stream.method, headers: toHeadersInit(headers), body: body.length ? new Uint8Array(body) : undefined, redirect: "manual", signal: ac.signal });
      if (aborted) return;
      stream.head(res.status, responseHeadersOf(res.headers));
      if (res.body) {
        for await (const part of res.body as unknown as AsyncIterable<Uint8Array | string>) {
          if (aborted) return;
          const buf = typeof part === "string" ? Buffer.from(part) : Buffer.from(part.buffer, part.byteOffset, part.byteLength);
          for (let at = 0; at < buf.length; at += chunkBytes) stream.send(buf.subarray(at, Math.min(buf.length, at + chunkBytes)));
        }
      }
      stream.end();
    } catch (e) {
      if (aborted) return;
      stream.fail(describe(e, { name, port }));
    }
  };
}

function runWebSocket(stream: LocalStream, name: string, url: URL, headers: Record<string, string | string[]>, o: ProxyOptions): void {
  const Socket = o.Socket || (globalThis.WebSocket as unknown as TunnelSocketCtor | undefined);
  if (!Socket) { stream.fail("this Node has no WebSocket; the tunnel needs Node 22 or later"); return; }
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) flat[k] = Array.isArray(v) ? v.join(", ") : v;
  let opened = false;
  let done = false;
  const sock = new Socket(url.toString(), { headers: flat });
  sock.binaryType = "arraybuffer";
  sock.onopen = () => { opened = true; stream.head(101, {}); };
  sock.onmessage = (ev) => {
    if (typeof ev.data === "string") stream.send(Buffer.from(ev.data, "utf8"), "text");
    else stream.send(Buffer.from(ev.data as ArrayBuffer), "binary");
  };
  sock.onclose = (ev) => {
    if (done) return;
    done = true;
    if (opened) stream.close(ev.code, ev.reason);
    else stream.fail(`${name} refused the WebSocket connection (${ev.code || "no answer"})`);
  };
  sock.onerror = () => {
    // Node 22 can fire error without the close event after a refused handshake: fail anyway, a second later.
    if (opened || done) return;
    const t = setTimeout(() => {
      if (opened || done) return;
      done = true;
      stream.fail(`${name} refused the WebSocket connection (error)`);
    }, 1_000);
    t.unref?.();
  };
  stream.onData = (chunk, kind) => { if (kind === "text") sock.send(chunk.toString("utf8")); else sock.send(chunk); };
  stream.onEnd = () => { /* a WebSocket has no request body to finish */ };
  stream.onClose = () => { if (sock.readyState === 0 || sock.readyState === 1) sock.close(1000, "client went away"); };
}

/**
 * The handler that turns a stream into a request to the app a recipe names:
 * HTTP through `fetch`, a WebSocket through Node's own WebSocket. The port is
 * the recipe's; no frame can name another one. A `preview:<port>` stream
 * (Block B02) goes to that port, when it is one a preview may use.
 */
export function createProxyHandler(o: ProxyOptions = {}): TunnelHandler {
  const maxRequest = o.maxRequestBytes ?? PROXY_MAX_REQUEST_BYTES;
  const chunkBytes = o.chunkBytes ?? PROXY_CHUNK_BYTES;
  const target = (recipeId: string): Target => {
    const preview = previewPortOf(recipeId, o.ownPorts ? o.ownPorts() : []);
    if (preview !== null) return { ok: true, name: `Port ${preview}`, port: preview };
    if (recipeId.startsWith(PREVIEW_RECIPE_PREFIX)) return { ok: false, why: "is not a port a preview may use on this machine", name: recipeId };
    const recipe = findRecipe(loadRecipes({ home: o.home }), recipeId)?.recipe;
    if (!recipe) return { ok: false, why: "is not on this machine", name: recipeId };
    if (!recipe.fullApp) return { ok: false, why: "cannot be opened as a full app", name: recipe.name };
    return { ok: true, name: recipe.name, port: recipe.port };
  };
  return (stream) => {
    const app = target(stream.recipeId);
    if (!app.ok) { stream.fail(`${app.name} ${app.why}`); return; }
    const url = targetUrl(app.port, stream.path, stream.ws);
    if (!url) { stream.fail("that address does not lead to the app on this machine"); return; }
    const headers = proxyRequestHeaders(app.port, stream.headers);
    if (stream.ws) runWebSocket(stream, app.name, url, headers, o);
    else void runHttp(stream, app.port, app.name, url, headers, o, maxRequest, chunkBytes);
  };
}
