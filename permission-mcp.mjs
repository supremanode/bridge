#!/usr/bin/env node
/**
 * Suprema permission gate for Claude Code.
 *
 * The bridge starts Claude Code with
 *   --mcp-config <file> --permission-prompt-tool mcp__suprema__suprema_request_permission
 * when the user's Approvals setting is "Ask". Every tool call Claude Code is
 * not allowed to run by itself comes here as `tools/call`; we ask the user in
 * the Suprema app and answer "allow" or "deny".
 *
 * JSON-RPC over stdio, one message per line (how Claude Code talks to it).
 * Fails closed: no relay, unknown answer or timeout = not allowed.
 */
import { appendFileSync } from "node:fs";
import { createGate, parseGuarded } from "./gate.mjs";

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const RELAY = arg("--relay");
const TASK = arg("--task");
if (!RELAY || !TASK) { console.error("permission-mcp: --relay and --task required"); process.exit(2); }
let HEADERS = {};
try { HEADERS = JSON.parse(process.env.SUPREMA_AUTH_HEADERS || "{}"); } catch { HEADERS = {}; }

// v4 X03: --guarded <json> is the task's guarded-actions list; --auto-allow lets
// every call the list does not cover through at once (Claude Code in "Allow everything").
const GUARDED = arg("--guarded");
const guarded = parseGuarded(GUARDED);
if (GUARDED !== undefined && !guarded) { console.error("permission-mcp: --guarded must be a JSON object with an actions array"); process.exit(2); }
const gate = createGate({ relayUrl: RELAY, taskId: TASK, headers: HEADERS, guarded, autoAllow: argv.includes("--auto-allow"), log: (m) => console.error(`[permission-mcp] ${m}`) });

const TOOL = {
  name: "suprema_request_permission",
  description: "Ask the user to approve a tool call. Use when a tool is not on the allow-list.",
  inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" } }, required: ["tool_name"] },
};

// Optional protocol log (SUPREMA_GATE_LOG=<file>): every line in and out.
const GATE_LOG = process.env.SUPREMA_GATE_LOG;
const trace = (dir, line) => { if (GATE_LOG) { try { appendFileSync(GATE_LOG, `${new Date().toISOString()} ${dir} ${line}\n`); } catch {} } };

function reply(id, result, error) {
  const msg = { jsonrpc: "2.0", id };
  if (error) msg.error = error; else msg.result = result;
  const line = JSON.stringify(msg);
  trace("out", line);
  process.stdout.write(line + "\n");
}

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return; // a notification: nothing to answer
  if (method === "initialize") {
    return reply(id, { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "suprema-permission", version: "1.0.0" } });
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: [TOOL] });
  if (method === "tools/call") {
    if (params?.name !== TOOL.name) return reply(id, null, { code: -32602, message: `unknown tool ${params?.name}` });
    const toolName = String(params?.arguments?.tool_name || "");
    const input = params?.arguments?.input ?? {};
    const r = await gate(toolName, input);
    const result = r.ok
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", updatedInput: input, message: r.reason || `${toolName} was not approved by the user` };
    // One text block holding the JSON: that is the shape Claude Code's
    // permission-prompt tool reads. Do NOT add structuredContent next to it:
    // Claude Code 2.1 then answers "Permission prompt tool returned an
    // invalid result. Expected a single text block" (seen 2026-11-28).
    return reply(id, { content: [{ type: "text", text: JSON.stringify(result) }] });
  }
  return reply(id, null, { code: -32601, message: `unknown method ${method}` });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) {
      trace("in ", line);
      handle(line).catch((e) => console.error(`[permission-mcp] ${e?.message || e}`));
    }
  }
});
process.stdin.on("end", () => process.exit(0));
