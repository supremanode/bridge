/**
 * A WebSocket server that does only the tunnel tests need (no dependency): it
 * takes the upgrade, decodes the bridge's masked frames, and answers with
 * plain ones. With `echo` it answers every data frame with the same one, as a
 * chat app's WebSocket would.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { createHash } from "node:crypto";

/** A WebSocket server that does only what these tests need. */
export class MiniWs {
  headers: http.IncomingHttpHeaders = {};
  received: { op: number; data: Buffer }[] = [];
  closes: { code: number; reason: string }[] = [];
  private buf = Buffer.alloc(0);
  private sock: Duplex | null = null;
  private readonly server = http.createServer();
  url = "";
  /** Answers every data frame with the same one. */
  echo = false;
  /** Every data frame, as it arrives. */
  onFrame: ((op: number, data: Buffer) => void) | null = null;
  /** True once the upgrade was taken. */
  upgraded = false;
  constructor() {
    this.server.on("upgrade", (req, socket, head) => {
      this.headers = req.headers;
      this.upgraded = true;
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
      this.sock = socket;
      socket.on("data", (c: Buffer) => this.take(c));
      if (head.length) this.take(head);
    });
  }
  async listen(): Promise<void> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", () => ok()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  private take(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let i = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); i = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); i = 10; }
      let mask: Buffer | null = null;
      if (masked) { if (b.length < i + 4) return; mask = b.subarray(i, i + 4); i += 4; }
      if (b.length < i + len) return;
      const payload = Buffer.from(b.subarray(i, i + len));
      if (mask) for (let k = 0; k < payload.length; k++) payload[k] ^= mask[k % 4];
      this.buf = b.subarray(i + len);
      if (op === 0x8) {
        this.closes.push({ code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString() });
        this.sock!.write(this.frame(0x8, payload)); // the answer a server owes (same code and reason)
        setImmediate(() => this.sock?.end()); // and then the connection ends, as browsers expect
      } else {
        this.received.push({ op, data: payload });
        if (this.echo) this.sock!.write(this.frame(op, payload));
        this.onFrame?.(op, payload);
      }
    }
  }
  private frame(op: number, payload: Buffer): Buffer {
    let head: Buffer;
    if (payload.length < 126) head = Buffer.from([0x80 | op, payload.length]);
    else if (payload.length < 65_536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(payload.length, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
    return Buffer.concat([head, payload]);
  }
  /** Sends a control frame (or, with no client connected, keeps it as received). */
  json(m: unknown) { const b = Buffer.from(JSON.stringify(m)); if (this.sock) this.sock.write(this.frame(0x1, b)); else this.received.push({ op: 1, data: b }); }
  /** Sends a data frame (or, with no client connected, keeps it as received). */
  binary(data: Buffer) { if (this.sock) this.sock.write(this.frame(0x2, data)); else this.received.push({ op: 2, data }); }
  texts() { return this.received.filter((f) => f.op === 1).map((f) => JSON.parse(f.data.toString()) as Record<string, any>); }
  binaries() { return this.received.filter((f) => f.op === 2).map((f) => f.data); }
  async stop() { this.sock?.destroy(); await new Promise<void>((ok) => this.server.close(() => ok())); }
}

