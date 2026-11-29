/**
 * Approval gate shared by the bridge's two gateways into the Suprema app:
 *
 *   - permission-mcp.mjs   Claude Code asks through its permission tool
 *   - extension/suprema-approvals   pi (headless turns started by the bridge)
 *   - extension/suprema-direct      pi (turns delivered into a live pi window)
 *
 * One tool call that changes something = one question in the app. We park it
 * on the relay (task -> input_required), wait for the user's answer, and
 * remember "Always allow" on this machine for exactly what the user saw.
 *
 * Fails closed: relay unreachable, unknown answer or timeout = not allowed.
 * Standalone .mjs - no build step, no dependencies.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

export const POLL_MS = 1500;
/** 4 min - then deny. Claude Code gives up on its permission tool after 300 s. */
export const MAX_WAIT_MS = 240_000;
export const OPTIONS = ["Approve", "Always allow", "Deny"];
export const CACHE_FILE = process.env.SUPREMA_PERMISSIONS_FILE || join(homedir(), ".suprema", "bridge", "permissions.json");

// -- which calls ask --

/** Tools that only read. They never ask, whatever their annotation says. */
const READ_ONLY = new Set(["read", "grep", "find", "ls", "glob", "list_files", "websearch", "webfetch", "todowrite"]);
/** Tools that change the machine. They always ask. */
const CHANGING = new Set(["bash", "write", "edit", "multiedit", "notebookedit"]);

/** Used by the pi extensions. Claude Code decides itself which calls to ask about. */
// (task / agent tools are NOT read-only: they start other agents whose steps
// this gate does not see, so they ask like any changing tool.)
export function needsApproval(toolName, hints) {
  const name = String(toolName || "").toLowerCase();
  if (READ_ONLY.has(name)) return false;
  if (CHANGING.has(name)) return true;
  // Extension and MCP tools: trust a read-only annotation, otherwise ask.
  return hints?.readOnlyHint !== true;
}

// -- "Always allow" --

/**
 * The rule is keyed by exactly what the user approved: for a shell command the
 * whole command (so allowing `git status` never allows `git push --force`),
 * for a file tool the tool and the file, otherwise the tool name.
 */
export function cacheKey(toolName, input) {
  const name = String(toolName || "").toLowerCase();
  if (!name) return null;
  if (name === "bash") {
    const cmd = typeof input?.command === "string" ? input.command.split(/\s+/).join(" ").trim() : "";
    return cmd ? `bash:${cmd}` : null;
  }
  const file = input?.file_path ?? input?.path ?? input?.notebook_path;
  return typeof file === "string" && file ? `${name}:${file}` : name;
}

export function readRules() {
  try { return JSON.parse(readFileSync(CACHE_FILE, "utf8")); } catch { return {}; }
}
function writeRules(rules) {
  try { mkdirSync(dirname(CACHE_FILE), { recursive: true }); writeFileSync(CACHE_FILE, JSON.stringify(rules, null, 2)); } catch { /* best effort */ }
}
/** Saved rules as the app lists them. */
export function listRules(limit = 200) {
  const rules = readRules();
  return Object.keys(rules).filter((k) => rules[k] === "allow").sort().slice(0, limit).map((key) => {
    const i = key.indexOf(":");
    return i < 0 ? { key, tool: key, target: "" } : { key, tool: key.slice(0, i), target: key.slice(i + 1) };
  });
}
export function removeRule(key) {
  const rules = readRules();
  if (!(key in rules)) return false;
  delete rules[key];
  writeRules(rules);
  return true;
}
export function clearRules() { writeRules({}); }

// -- the question --

/** What the user sees under "Allow <tool>?": the command, or the file and a start of the change. */
export function describeInput(toolName, input) {
  if (!input || typeof input !== "object") return "";
  const name = String(toolName || "").toLowerCase();
  if (name === "bash" && typeof input.command === "string") return input.command.length > 800 ? input.command.slice(0, 800) + "..." : input.command;
  const file = input.file_path ?? input.path ?? input.notebook_path;
  const body = typeof input.content === "string" ? input.content : typeof input.new_string === "string" ? input.new_string : typeof input.newText === "string" ? input.newText : typeof input.new_text === "string" ? input.new_text : "";
  if (typeof file === "string") return file + (body ? `\n${body.length > 400 ? body.slice(0, 400) + "..." : body}` : "");
  const text = JSON.stringify(input);
  return text.length > 800 ? text.slice(0, 800) + "..." : text;
}

/**
 * Ask one question in the app and wait for the answer.
 * @param {{ relayUrl: string, taskId: string, headers?: Record<string,string>, log?: (m: string) => void,
 *           waitMs?: number, pollMs?: number, fetchImpl?: typeof fetch }} o
 * @returns {(question: string, extra?: Record<string, unknown>) => Promise<"approve" | "always" | "deny" | "timeout">}
 *   The relay parks one question per task, so questions raised together wait their turn.
 */
export function createAsk(o) {
  const { relayUrl, taskId, log = () => {}, waitMs = MAX_WAIT_MS, pollMs = POLL_MS, fetchImpl = fetch } = o;
  const auth = { "content-type": "application/json", ...(o.headers || {}) };

  async function post(question, extra) {
    const q = { question, options: [...OPTIONS], allowCustom: false, kind: "permission", ...(extra || {}) };
    const r = await fetchImpl(`${relayUrl}/v1/agent-question/${taskId}`, { method: "POST", headers: auth, body: JSON.stringify({ question: q }) });
    if (!r.ok) throw new Error(`agent-question ${r.status}`);
  }

  async function wait() {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      let r;
      try { r = await fetchImpl(`${relayUrl}/v1/permission-resolve/${taskId}`, { headers: auth }); }
      catch { await new Promise((res) => setTimeout(res, pollMs)); continue; }
      // Key rejected, not owner, no such task: waiting longer cannot help.
      if ([401, 403, 404].includes(r.status)) throw new Error(`permission-resolve ${r.status}`);
      if (r.ok) {
        const j = await r.json().catch(() => null);
        // approve | deny | always - anything else fails closed
        if (j?.choice) return ["approve", "always"].includes(j.choice) ? j.choice : "deny";
      }
      await new Promise((res) => setTimeout(res, pollMs));
    }
    return "timeout";
  }

  let chain = Promise.resolve();
  return function askOnce(question, extra) {
    const run = async () => {
      try {
        await post(question, extra);
        const choice = await wait();
        log(`${choice}: ${question.split("\n")[0]}`);
        return choice;
      } catch (e) {
        // Relay unreachable -> not allowed. Never silently allow.
        const reason = `approval gate failed: ${String(e?.message || e).slice(0, 160)}`;
        log(reason);
        throw Object.assign(new Error(reason), { gate: true });
      }
    };
    const next = chain.then(run, run);
    chain = next.catch(() => {});
    return next;
  };
}

/**
 * The gate for one task: decides tool calls of Claude Code and pi.
 * @param {{ relayUrl: string, taskId: string, headers?: Record<string,string>, log?: (m: string) => void,
 *           waitMs?: number, pollMs?: number, fetchImpl?: typeof fetch }} o
 * @returns {(toolName: string, input: unknown) => Promise<{ ok: boolean, choice?: string, remembered?: boolean, reason?: string }>}
 */
export function createGate(o) {
  const { log = () => {} } = o;
  const askOnce = createAsk(o);
  return function decide(toolName, input) {
    const key = cacheKey(toolName, input);
    if (key && readRules()[key] === "allow") return Promise.resolve({ ok: true, remembered: true });
    const detail = describeInput(toolName, input);
    const run = async () => {
      try {
        const question = `Allow ${toolName}?${detail ? `\n${detail}` : ""}`;
        const choice = await askOnce(question);
        log(`${choice}: ${key || toolName}`);
        if (choice === "always" && key) { const rules = readRules(); rules[key] = "allow"; writeRules(rules); }
        if (choice === "timeout") return { ok: false, reason: "No answer came from the Suprema app in time, so this step was not run." };
        return { ok: choice !== "deny", choice };
      } catch (e) {
        const m = String(e?.message || e).slice(0, 180);
        return { ok: false, reason: m.startsWith("approval gate failed:") ? m : `approval gate failed: ${m}` };
      }
    };
    return run();
  };
}
