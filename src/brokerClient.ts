/**
 * Delivery to LIVE pi sessions, the instant full-memory path: the add-on inside each live pi window
 * (extension/suprema-bridge-endpoint) calls pi.sendUserMessage() with what we send, so the running agent
 * gets it, with no cold resume of a big session file.
 *
 * Sends go through the bridge's own socket (endpointHub.ts); nothing else needs to be installed.
 * The pi-intercom broker, when this machine has one, is read only to LIST sessions (names and folders of
 * pi windows that do not run the add-on); nothing is sent through it, and it is optional.
 *
 * Wire protocol of that read: length-prefixed JSON (4-byte big-endian length + UTF-8 payload).
 * Socket: ~/.pi/agent/intercom/broker.sock (Unix domain socket).
 */
import { createConnection } from "node:net";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { currentHub } from "./endpointHub.js";

const BROKER_SOCK = process.env.PI_BROKER_SOCK || join(homedir(), ".pi/agent/intercom/broker.sock");

function writeMessage(sock: any, obj: any): void {
  const json = JSON.stringify(obj);
  const buf = Buffer.allocUnsafe(4 + Buffer.byteLength(json));
  buf.writeUInt32BE(Buffer.byteLength(json), 0);
  buf.write(json, 4, "utf8");
  sock.write(buf);
}

interface BrokerSession { name: string; id: string; pid?: number; cwd?: string; status?: string; model?: string; caps?: string[]; }

class BrokerClient extends EventEmitter {
  private socket: any = null;
  private buffer = Buffer.alloc(0);
  private connecting: Promise<void> | null = null;
  private disconnecting = false;

  isConnected(): boolean { return !!this.socket && !this.disconnecting; }

  /** Connect + register as a dashboard sender. */
  async connect(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      if (!existsSync(BROKER_SOCK)) { reject(new Error("broker.sock not found")); return; }
      const sock = createConnection(BROKER_SOCK);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("connect timeout")); }, 5000);
      sock.on("connect", () => {
        clearTimeout(timer);
        this.socket = sock;
        this.disconnecting = false;
        writeMessage(sock, {
          type: "register",
          session: {
            // Unique per-process name: every bridge restart used the same
            // "suprema-bridge" name, accumulating stale broker entries →
            // "Multiple sessions named suprema-bridge" broke pi-network mesh
            // replies. A pid-suffixed name never collides + the pid makes stale
            // entries debuggable. The bridge doesn't need a stable discoverable
            // name — the web routes by the TARGET session's name (e.g. "Jobhunt
            // Extension"), not the bridge's own name.
            name: `suprema-bridge-${process.pid}`,
            cwd: "/tmp",
            model: "bridge",
            pid: process.pid,
            startedAt: Date.now(),
            lastActivity: Date.now(),
            status: "bridge",
          },
        });
        resolve();
      });
      sock.on("data", (chunk: Buffer) => this.handleData(chunk));
      sock.on("error", () => this.cleanup());
      sock.on("close", () => { this.emit("disconnected"); this.cleanup(); });
    });
    try { await this.connecting; } finally { this.connecting = null; }
  }

  private cleanup(): void { this.socket = null; this.buffer = Buffer.alloc(0); this.disconnecting = false; }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32BE(0);
      if (this.buffer.length < 4 + len) break;
      const json = this.buffer.subarray(4, 4 + len).toString("utf8");
      this.buffer = this.buffer.subarray(4 + len);
      let msg: any;
      try { msg = JSON.parse(json); } catch { continue; }
      if (msg.type === "sessions") this.emit("_list", msg);
    }
  }

  /** List all sessions the broker knows about (live pi processes). */
  async listSessions(): Promise<BrokerSession[]> {
    if (!this.isConnected()) return [];
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => { this.off("_list", handler); resolve([]); }, 5000);
      const handler = (msg: any) => {
        if (msg.requestId === requestId) {
          clearTimeout(timer);
          this.off("_list", handler);
          resolve(msg.sessions || []);
        }
      };
      this.on("_list", handler);
      writeMessage(this.socket, { type: "list", requestId });
    });
  }

  async disconnect(): Promise<void> {
    if (!this.socket) return;
    this.disconnecting = true;
    try { writeMessage(this.socket, { type: "unregister" }); this.socket.end(); } catch { this.socket?.destroy(); }
    this.cleanup();
  }
}

// Singleton — one persistent broker connection per bridge process.
let sharedClient: BrokerClient | null = null;
let connectingPromise: Promise<BrokerClient> | null = null;

async function getBroker(): Promise<BrokerClient> {
  if (sharedClient?.isConnected()) return sharedClient;
  if (connectingPromise) return connectingPromise;
  connectingPromise = (async () => {
    const c = new BrokerClient();
    await c.connect();
    sharedClient = c;
    connectingPromise = null;
    return c;
  })();
  try { return await connectingPromise; }
  finally { connectingPromise = null; }
}

/** Send a message to a live named pi session through the bridge's own socket. Returns true if it was written to the add-on. */
export async function sendViaBroker(sessionName: string, message: string): Promise<boolean> {
  return currentHub()?.send(sessionName, message) ?? false;
}

/** Find the broker entry for a named session (by name, or pid if given).
 *  Returns its cwd + pid — used to resolve the JSONL on disk without scanning
 *  every recent file. The broker is authoritative for which process owns a name. */
export async function findBrokerSession(name: string, pid?: number): Promise<BrokerSession | undefined> {
  try {
    const sessions = await listBrokerSessions();
    return sessions.find((s) => (pid ? s.pid === pid : s.name === name)) ||
           sessions.find((s) => s.name?.toLowerCase() === name.toLowerCase());
  } catch { return undefined; }
}

// ponytail: the pi-intercom list is cached briefly so a burst of calls asks the broker once
// (5s connect + 5s list timeout when broker.sock exists but nothing's listening).
let sessionsCache: { ts: number; list: BrokerSession[] } | null = null;
const SESSIONS_CACHE_MS = 8_000;

/** The pi-intercom broker's list, when this machine has one; empty otherwise. */
async function listLegacy(): Promise<BrokerSession[]> {
  if (!existsSync(BROKER_SOCK)) return [];
  try {
    const client = await getBroker();
    return await client.listSessions();
  } catch {
    try { await sharedClient?.disconnect(); } catch {}
    sharedClient = null;
    return [];
  }
}

/** List live pi sessions: the add-ons registered with this bridge, then whatever the pi-intercom broker adds. */
export async function listBrokerSessions(): Promise<BrokerSession[]> {
  const mine = currentHub()?.sessions() ?? [];
  const seen = new Set(mine.map((m) => m.name.toLowerCase()));
  if (!sessionsCache || Date.now() - sessionsCache.ts >= SESSIONS_CACHE_MS) sessionsCache = { ts: Date.now(), list: await listLegacy() };
  return [...mine, ...sessionsCache.list.filter((l) => !seen.has(String(l.name).toLowerCase()))];
}

/** Check if the broker socket exists (quick liveness check). */
export function brokerAvailable(): boolean { return existsSync(BROKER_SOCK); }

export async function closeBroker(): Promise<void> {
  try { await sharedClient?.disconnect(); } catch {}
  sharedClient = null;
  connectingPromise = null;
}
