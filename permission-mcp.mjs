#!/usr/bin/env node
/**
 * v3.36 permission MCP server (bridge side of the approve/deny gate).
 *
 * Claude Code runs with --permission-prompt-tool mcp__suprema__suprema_request_permission
 * --mcp-config <file pointing here>. When the harness wants to run a tool the
 * user hasn't allow-listed, it calls this tool; we park the question on the
 * relay (task → input_required), the user taps Approve/Deny in the web or on
 * the Telegram card, and we poll the resolution and return it.
 *
 * "Always allow" is cached locally (~/.suprema/bridge/permissions.json) so the
 * next call for the same tool short-circuits without a round-trip.
 *
 * Standalone .mjs — no build step, no deps (node:fetch). argv:
 *   --relay <url>   relay endpoint (env RELAY_URL fallback)
 *   --task <id>     the AgentTask id this gate belongs to
 * Auth: env SUPREMA_AUTH_HEADERS (JSON of the bridge's relay headers, injected by interactiveSession).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

let RELAY_URL = process.env.RELAY_URL || "";
let TASK_ID = "";
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--relay") RELAY_URL = process.argv[++i];
  if (process.argv[i] === "--task") TASK_ID = process.argv[++i];
}
if (!RELAY_URL || !TASK_ID) { console.error("permission-mcp: --relay and --task required"); process.exit(2); }
// the bridge's own relay headers (Authorization: cap <token> + x-bridge-id) —
// the relay only lets the claiming bridge park/poll a task's gate
let BRIDGE_HEADERS = {};
try { BRIDGE_HEADERS = JSON.parse(process.env.SUPREMA_AUTH_HEADERS || "{}"); } catch {}
const AUTH = { "content-type": "application/json", ...BRIDGE_HEADERS };

const CACHE = join(homedir(), ".suprema", "bridge", "permissions.json");
function readCache() { try { return JSON.parse(readFileSync(CACHE, "utf8")); } catch { return {}; } }
function writeCache(c) { try { mkdirSync(dirname(CACHE), { recursive: true }); writeFileSync(CACHE, JSON.stringify(c, null, 2)); } catch {} }

const POLL_MS = 1500;
const MAX_WAIT_MS = 240_000; // 4 min — then deny (harness's own timeout is 300s)

async function askRelay(toolName, input) {
  const q = {
    question: `Allow ${toolName}?`,
    options: ["Approve", "Always allow", "Deny"],
    allowCustom: false,
    kind: "permission",
  };
  if (input && typeof input === "object" && Object.keys(input).length) {
    q.question += `\n${JSON.stringify(input).slice(0, 800)}`;
  }
  const r = await fetch(`${RELAY_URL}/v1/agent-question/${TASK_ID}`, {
    method: "POST", headers: AUTH, body: JSON.stringify({ question: q }),
  });
  if (!r.ok) throw new Error(`agent-question ${r.status}`);
}

async function pollResolution() {
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const r = await fetch(`${RELAY_URL}/v1/permission-resolve/${TASK_ID}`, { headers: AUTH });
    if (r.ok) {
      const j = await r.json().catch(() => null);
      // approve | deny | always — anything else fails closed
      if (j?.choice) return ["approve", "always"].includes(j.choice) ? j.choice : "deny";
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
  return "deny";
}

// "Always allow" scope: Bash is keyed by its first word (always-allowing `ls`
// must not also allow `rm`); other tools by name.
function cacheKey(toolName, input) {
  if (toolName === "Bash") {
    const cmd = typeof input?.command === "string" ? input.command.trim() : "";
    // chained/substituted commands (`ls && rm -rf`) are never cacheable
    if (!cmd || /[;&|`$<>\n]/.test(cmd)) return null;
    return `Bash:${cmd.split(/\s+/)[0]}`;
  }
  return toolName;
}

async function handlePermission(toolName, input) {
  const cache = readCache();
  const key = cacheKey(toolName, input);
  if (key && cache[key] === "allow") {
    return { behavior: "allow", updatedInput: input, message: "Always-allow cached" };
  }
  try {
    await askRelay(toolName, input);
    const choice = await pollResolution();
    if (choice === "always" && key) { cache[key] = "allow"; writeCache(cache); }
    const behavior = choice === "deny" ? "deny" : "allow";
    return { behavior, updatedInput: input, message: `user chose ${choice}` };
  } catch (e) {
    // relay unreachable → fail CLOSED (deny). Never silently allow.
    return { behavior: "deny", updatedInput: input, message: `gate error: ${String(e).slice(0, 200)}` };
  }
}

// ── minimal newline-delimited JSON-RPC over stdio ──
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) void handle(line);
  }
});

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send(id, {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "suprema-permission", version: "1.0.0" },
    });
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") return send(id, {});
  if (method === "tools/list") {
    return send(id, { tools: [{
      name: "suprema_request_permission",
      description: "Ask the user to approve a tool call. Use when a tool is not on the allow-list.",
      inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" } }, required: ["tool_name"] },
    }] });
  }
  if (method === "tools/call") {
    const tool = params?.name;
    if (tool !== "suprema_request_permission") {
      return send(id, { content: [{ type: "text", text: `unknown tool ${tool}` }], isError: true });
    }
    const args = params?.arguments || {};
    const result = await handlePermission(String(args.tool_name || "unknown"), args.input);
    // Claude Code's permission-prompt-tool protocol reads behavior/updatedInput
    // from the structured content; also mirror as text for other clients.
    return send(id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
  }
  if (id !== undefined) send(id, null, { code: -32601, message: `unknown method ${method}` });
}

function send(id, result, error) {
  const out = { jsonrpc: "2.0", id };
  if (error) out.error = error; else out.result = result;
  process.stdout.write(JSON.stringify(out) + "\n");
}
