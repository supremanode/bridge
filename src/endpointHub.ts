/**
 * The bridge's own door for the pi add-on (extension/suprema-bridge-endpoint). The add-on in each live pi
 * window connects to a Unix socket the bridge listens on and registers its session name; the bridge sends
 * the user's messages (and the Stop sentinel) down that connection. No other program is needed: pi-intercom
 * is not required, and it is not touched.
 *
 * Trust: the socket is 0600 inside a 0700 folder, so only this user's processes can connect, and only the
 * bridge sends. A frame that arrives from an add-on is read as a registration and nothing else, so another
 * local process cannot make the add-on believe a message came from the bridge.
 *
 * Wire format: 4-byte big-endian length + UTF-8 JSON, the same as the add-on has always spoken.
 */
import { createServer, createConnection, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** Same default as `extension/suprema-bridge-endpoint/index.js` (a plain-JS file with no shared package). */
export const ENDPOINT_SOCK = process.env.SUPREMA_ENDPOINT_SOCK || join(homedir(), ".suprema", "endpoint.sock");
export const ENDPOINT_SUFFIX = "#suprema-bridge-endpoint";
export const GATE_SUFFIX = "#suprema-gate";
const MAX_FRAME = 256 * 1024;
const MAX_CONNECTIONS = 200;
const NAME_MAX = 300;
/** A connection that has not said who it is by then is closed, so idle ones cannot fill the slots. */
const REGISTER_MS = 10_000;

export interface HubSession { name: string; id: string; pid?: number; cwd?: string; status?: string; model?: string; /** Block S04: what the add-on says it can do beyond delivering text (only "model" is read). */ caps?: string[] }
interface Entry { sock: Socket; session: HubSession }

function frame(obj: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(json.length, 0);
  return Buffer.concat([head, json]);
}

const lower = (s: string) => s.toLowerCase();

export class EndpointHub {
  private server: Server | null = null;
  private entries: Entry[] = [];
  private open = 0;

  constructor(private readonly path: string = ENDPOINT_SOCK, private readonly log: (m: string) => void = () => {}) {}

  /** Starts listening. False when another bridge already answers on the socket (this one then has no live add-on door). */
  async start(): Promise<boolean> {
    if (this.server) return true;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    try { chmodSync(dirname(this.path), 0o700); } catch { /* checked below */ }
    // Only a folder of this user that nobody else can write keeps another user from taking the socket's place.
    const d = statSync(dirname(this.path));
    if ((typeof process.getuid === "function" && d.uid !== process.getuid()) || (d.mode & 0o022)) {
      this.log(`endpoint: ${dirname(this.path)} is not a private folder of this user; not listening`);
      return false;
    }
    if (existsSync(this.path)) {
      if (await answers(this.path)) { this.log(`endpoint: ${this.path} is in use by another bridge`); return false; }
      try { unlinkSync(this.path); } catch { /* listen reports it */ }
    }
    const server = createServer((sock) => this.accept(sock));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(this.path, () => { server.off("error", reject); resolve(); }); });
    try { chmodSync(this.path, 0o600); } catch { /* best effort; the folder is 0700 */ }
    server.on("error", (e) => this.log(`endpoint: ${e.message}`));
    this.server = server;
    return true;
  }

  stop(): void {
    for (const e of this.entries) e.sock.destroy();
    this.entries = [];
    this.server?.close();
    this.server = null;
    try { unlinkSync(this.path); } catch { /* already gone */ }
  }

  private accept(sock: Socket): void {
    if (this.open >= MAX_CONNECTIONS) { sock.destroy(); return; }
    this.open += 1;
    let buf = Buffer.alloc(0);
    let entry: Entry | null = null;
    const unnamed = setTimeout(() => { if (!entry) sock.destroy(); }, REGISTER_MS);
    unnamed.unref();
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len > MAX_FRAME) { sock.destroy(); return; }
        if (buf.length < 4 + len) break;
        let msg: any;
        try { msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")); } catch { msg = null; }
        buf = buf.subarray(4 + len);
        // The only thing an add-on may say is who it is. Anything else is ignored.
        if (entry || msg?.type !== "register") continue;
        const s = msg.session;
        const name = typeof s?.name === "string" ? s.name : "";
        if (!name || name.length > NAME_MAX || !(name.endsWith(ENDPOINT_SUFFIX) || name.endsWith(GATE_SUFFIX))) { sock.destroy(); return; }
        const session: HubSession = {
          name, id: randomUUID(),
          pid: Number.isInteger(s.pid) ? s.pid : undefined,
          cwd: typeof s.cwd === "string" ? s.cwd.slice(0, 1000) : undefined,
          status: "online",
          model: name.endsWith(GATE_SUFFIX) ? "suprema-gate" : "suprema-receiver",
          // Only the capability this bridge knows is kept; anything else an add-on claims is ignored.
          ...(Array.isArray(s.caps) && s.caps.includes("model") ? { caps: ["model"] } : {}),
        };
        entry = { sock, session };
        this.entries.push(entry);
        sock.write(frame({ type: "registered", sessionId: session.id }));
        this.log(`endpoint: registered "${name}"`);
      }
    });
    sock.on("error", () => sock.destroy());
    sock.on("close", () => {
      clearTimeout(unnamed);
      this.open -= 1;
      if (entry) this.entries = this.entries.filter((e) => e !== entry);
    });
  }

  /**
   * What is registered: each name as the add-on gave it, plus the bare session name of every receiver (the form
   * the history push and the session lookups use). When two windows share a name, the newest one is listed.
   */
  sessions(): HubSession[] {
    const out = new Map<string, HubSession>();
    for (const { session } of this.entries) {
      out.set(lower(session.name), session);
      if (session.name.endsWith(ENDPOINT_SUFFIX)) {
        const bare = session.name.slice(0, -ENDPOINT_SUFFIX.length);
        out.set(lower(bare), { ...session, name: bare });
      }
    }
    return [...out.values()];
  }

  /** Sends text to the receiver of a named session. False when no receiver is registered for it or the write failed. */
  send(sessionName: string, text: string): boolean {
    const want = lower(`${sessionName}${ENDPOINT_SUFFIX}`);
    const target = [...this.entries].reverse().find((e) => lower(e.session.name) === want && !e.sock.destroyed && e.sock.writable);
    if (!target) return false;
    return target.sock.write(frame({
      type: "message",
      from: { name: "suprema-bridge", id: `bridge-${process.pid}` },
      message: { id: randomUUID(), timestamp: Date.now(), expectsReply: true, content: { text } },
    }));
  }
}

function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path);
    const done = (ok: boolean) => { clearTimeout(t); s.destroy(); resolve(ok); };
    const t = setTimeout(() => done(false), 1000);
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** The one hub of this bridge process; null until `startHub` ran and while another bridge owns the socket. */
let hub: EndpointHub | null = null;
export function currentHub(): EndpointHub | null { return hub; }
export async function startHub(log?: (m: string) => void): Promise<boolean> {
  const h = new EndpointHub(ENDPOINT_SOCK, log);
  const ok = await h.start().catch((e) => { log?.(`endpoint: not started (${e instanceof Error ? e.message : e})`); return false; });
  if (ok) hub = h;
  return ok;
}
export function stopHub(): void { hub?.stop(); hub = null; }
