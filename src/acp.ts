/**
 * Minimal client for ACP (Agent Client Protocol, agentclientprotocol.com):
 * JSON-RPC 2.0, one message per line, over a child's stdio. Used for Hermes
 * (`hermes acp`) and OpenClaw (`openclaw acp`). Only the few methods the bridge
 * needs are implemented; anything else an agent asks of this client is refused
 * with "method not supported", so the agent never waits on us.
 */
import { spawn } from "node:child_process";

export interface AcpOption { optionId: string; name: string; kind: string }

/** A permission request from the agent: one tool call it wants to run. */
export interface AcpPermissionAsk {
  toolCallId: string;
  title: string;
  /** What it wants to do: the command, file or arguments, as text for the app. */
  detail: string;
  /** The answers this agent offers for this request (ids differ per agent). */
  options: AcpOption[];
}

export interface AcpHandlers {
  /** Return the chosen option id, or null to cancel (the agent then treats it as refused). */
  onPermission?: (ask: AcpPermissionAsk) => Promise<string | null>;
  /** Text of the agent's reply, in chunks. */
  onText?: (chunk: string) => void;
  /** Tool calls and other session events, for the bridge log. */
  onEvent?: (name: string, info: string) => void;
}

export type AcpMessage = Record<string, any>;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  // ACP sends one content block ({ type: "text", text }) per chunk; some agents wrap it in an array.
  const block = content as { text?: unknown } | null;
  if (typeof block?.text === "string") return block.text;
  if (Array.isArray(content)) return content.map((c) => textOf(c)).filter(Boolean).join("\n");
  return "";
}

/** Turn a `session/request_permission` request into what the app needs. */
export function toPermissionAsk(params: AcpMessage): AcpPermissionAsk {
  const call = params?.toolCall ?? {};
  const raw = call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {};
  const shown = textOf(call.content).trim();
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  // Hermes shows "<description>\n$ <command>"; OpenClaw only the raw command.
  let detail = shown || command;
  if (!detail) detail = Object.keys(raw).length ? JSON.stringify(raw) : "";
  const title = String(call.title || "").trim();
  if (detail.startsWith(title)) detail = detail.slice(title.length).replace(/^[:\s]+/, "").trim() || detail;
  return {
    toolCallId: String(call.toolCallId ?? call.id ?? ""),
    title: title || "tool call",
    detail: detail.slice(0, 1200),
    options: Array.isArray(params?.options)
      ? params.options.filter((o) => o && typeof o.optionId === "string").map((o) => ({ optionId: o.optionId, name: String(o.name ?? o.optionId), kind: String(o.kind ?? "") }))
      : [],
  };
}

/**
 * Which of our three buttons an agent's option is. Ids differ: Hermes uses
 * allow_once / allow_session / allow_always / deny, OpenClaw allow-once /
 * allow-always / deny. Kind is the fallback (allow_once, allow_always,
 * reject_once, reject_always).
 */
export function buttonOf(option: { optionId?: string; kind?: string }): "approve" | "always" | "deny" | null {
  const id = String(option.optionId ?? "").toLowerCase().replace(/[-\s]/g, "_");
  const kind = String(option.kind ?? "").toLowerCase().replace(/[-\s]/g, "_");
  if (/^(allow_once|approve|allow|accept|yes)$/.test(id) || kind === "allow_once") return "approve";
  if (/^(allow_always|allow_session|always)$/.test(id) || kind === "allow_always") return "always";
  if (/^(deny|deny_always|deny_session|reject|reject_once|reject_always|reject_session|no|refuse)$/.test(id) || /^reject/.test(kind)) return "deny";
  return null;
}

/** Our buttons mapped to the agent's option ids (missing ones stay undefined). */
export function mapButtons(options: AcpOption[]): { approve?: string; always?: string; deny?: string } {
  const out: { approve?: string; always?: string; deny?: string } = {};
  for (const o of options) {
    const b = buttonOf(o);
    // "always": prefer a permanent allow over one for this session only (Hermes offers both)
    if (b === "always" && /allow[-_]always/.test(o.optionId)) out.always = o.optionId;
    else if (b && !out[b]) out[b] = o.optionId;
  }
  return out;
}

export class AcpClient {
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private stderrTail = "";
  readonly exited: Promise<{ code: number | null; signal: string | null }>;

  constructor(
    readonly proc: ReturnType<typeof spawn> & { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream; stdin: NodeJS.WritableStream },
    private handlers: AcpHandlers,
    private log: (line: string) => void = () => {},
  ) {
    let exitResolve!: (v: { code: number | null; signal: string | null }) => void;
    this.exited = new Promise((res) => { exitResolve = res; });
    proc.stdout.setEncoding?.("utf8");
    proc.stdout.on("data", (chunk: string) => this.onData(chunk));
    proc.stderr.on("data", (chunk: Buffer | string) => { this.stderrTail = (this.stderrTail + String(chunk)).slice(-2000); });
    proc.on("error", (e) => this.fail(new Error(`cannot start: ${e.message}`)));
    proc.on("exit", (code, signal) => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(`${this.exitReason(code, signal)}`)); }
      this.pending.clear();
      exitResolve({ code, signal });
    });
  }

  private exitReason(code: number | null, signal: string | null): string {
    const why = signal ? `was killed (${signal})` : `exited with code ${code}`;
    const tail = this.stderrTail.replace(/\s+/g, " ").trim().slice(-240);
    return `the agent ${why}${tail ? `: ${tail}` : ""}`;
  }

  private fail(e: Error) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); }
    this.pending.clear();
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (line) this.onLine(line);
    }
  }

  private send(msg: AcpMessage) {
    if (this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  private onLine(line: string) {
    let msg: AcpMessage;
    try { msg = JSON.parse(line); } catch { this.log(`non-JSON line on stdout: ${line.slice(0, 160)}`); return; }
    if (msg.method && msg.id !== undefined && msg.id !== null) return this.onAgentRequest(msg);
    if (msg.method) return this.onNotification(msg);
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      const e = new Error(String(msg.error.message ?? "agent error").slice(0, 400)) as Error & { code?: unknown };
      e.code = msg.error.code;
      p.reject(e);
    } else p.resolve(msg.result);
  }

  private onAgentRequest(msg: AcpMessage) {
    const reply = (result: unknown) => this.send({ jsonrpc: "2.0", id: msg.id, result });
    const refuse = (message: string) => this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message } });
    if (msg.method === "session/request_permission") {
      const ask = toPermissionAsk(msg.params);
      this.log(`permission requested: ${ask.title}`);
      Promise.resolve()
        .then(() => (this.handlers.onPermission ? this.handlers.onPermission(ask) : null))
        .then((optionId) => reply(optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } }))
        .catch((e) => refuse(`approval could not be answered: ${String(e?.message ?? e).slice(0, 200)}`));
      return;
    }
    // fs/*, terminal/*, elicitation/*, anything else: this client offers none of it.
    refuse(`this client does not support ${msg.method}`);
  }

  private onNotification(msg: AcpMessage) {
    try {
      if (msg.method !== "session/update" || !msg.params?.update) return;
      const u = msg.params.update;
      const kind = String(u.sessionUpdate ?? "");
      if (kind === "agent_message_chunk" || kind === "agent_message") {
        const t = textOf(u.content);
        if (t) this.handlers.onText?.(t);
        return;
      }
      if (kind === "tool_call") this.handlers.onEvent?.("tool_call", `${u.title ?? ""} ${textOf(u.content)}`.trim().slice(0, 200));
      else if (kind === "error") this.handlers.onEvent?.("error", String(u.error?.message ?? u.error ?? "").slice(0, 300));
      else if (kind === "current_mode_update" || kind === "session_info_update") this.handlers.onEvent?.(kind, "");
    } catch (e) { this.log(`update handler error: ${(e as Error).message}`); }
  }

  request(method: string, params: AcpMessage, timeoutMs = 120_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: AcpMessage) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** Last lines the agent wrote to stderr (for error messages). */
  stderrSummary(): string {
    return this.stderrTail.replace(/\s+/g, " ").trim().slice(-300);
  }

  /** End the agent process: close stdin, then kill if it does not leave. */
  async stop(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode) return;
    try { this.proc.stdin.end(); } catch { /* already closed */ }
    const killer = setTimeout(() => { try { this.proc.kill("SIGKILL"); } catch { /* gone */ } }, 3000);
    await this.exited;
    clearTimeout(killer);
  }
}

/** Start an ACP agent and wait until it has answered `initialize`. */
export async function startAcp(
  command: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; handlers: AcpHandlers; log?: (line: string) => void; initTimeoutMs?: number },
): Promise<{ client: AcpClient; agentName: string; protocolVersion: number }> {
  const proc = spawn(command, args, { cwd: o.cwd, env: { ...o.env, TERM: "dumb" }, stdio: ["pipe", "pipe", "pipe"] }) as unknown as AcpClient["proc"];
  const client = new AcpClient(proc, o.handlers, o.log);
  // Versions 1 and 2 share every method used here. Agents answer with the version they run.
  const caps = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
  let result: any;
  try {
    result = await client.request("initialize", { protocolVersion: 1, clientCapabilities: caps, clientInfo: { name: "suprema-bridge", version: "2" } }, o.initTimeoutMs ?? 60_000);
  } catch (e: any) {
    await client.stop();
    const msg = String(e?.message ?? e);
    throw new Error(/unsupported|protocol/i.test(msg) ? `the agent refused the connection: ${msg}` : `the agent did not start: ${msg || client.stderrSummary()}`);
  }
  return { client, agentName: String(result?.agentInfo?.name ?? command), protocolVersion: Number(result?.protocolVersion ?? 1) };
}
