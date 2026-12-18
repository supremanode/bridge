/**
 * Approval gate shared by the bridge's two gateways into the Suprema app:
 *
 *   - permission-mcp.mjs   Claude Code asks through its permission tool
 *   - extension/suprema-approvals   pi (headless turns started by the bridge)
 *   - extension/suprema-bridge-endpoint      pi (turns delivered into a live pi window)
 *
 * One tool call that changes something = one question in the app. We park it
 * on the relay (task -> input_required), wait for the user's answer, and
 * remember "Always allow" on this machine for exactly what the user saw.
 *
 * Fails closed: relay unreachable, unknown answer or timeout = not allowed.
 * v4 X03: a task may carry a guarded-actions list. A call under one of its
 * actions always asks (no saved rule, no "Always allow" for it); with
 * autoAllow every other call is allowed at once, which is how the bridge runs
 * Claude Code in "Allow everything" for a team whose list is on.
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
export function needsApproval(toolName, hints, input, guarded) {
  const name = String(toolName || "").toLowerCase();
  // v4 X03: a guarded call asks before anything else is looked at, a read-only annotation included.
  if (guardedAction(guarded, toolName, input)) return true;
  if (READ_ONLY.has(name)) return false;
  if (CHANGING.has(name)) return true;
  // Extension and MCP tools: trust a read-only annotation, otherwise ask.
  return hints?.readOnlyHint !== true;
}

// -- guarded actions (v4 X03) --
// Shell commands are classified from the command text, not the tool name. Best
// effort: the settings help text says what matches and what is not caught.

/** The list as the relay sends it (an object or JSON text); null when absent or unreadable. */
export function parseGuarded(value) {
  try {
    const o = typeof value === "string" ? JSON.parse(value) : value;
    if (!o || typeof o !== "object" || !Array.isArray(o.actions)) return null;
    return { actions: o.actions.map(String), spendOverCredits: Number(o.spendOverCredits) || 0 };
  } catch { return null; }
}

const GUARDED_LABEL = { push_main: "a push to main", deploy: "a deploy", delete: "a delete" };

/** The commands of one shell line. */
const segments = (command) => command.split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);

/**
 * Words of one command without a leading sudo / env / VAR=value part. Quotes and backslashes go
 * from every word first (audit-S10): "main", 'main', $'main', m"ain" and m\ain all name main.
 */
function wordsOf(segment) {
  const w = segment
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replace(/^\$(['"])/, "$1").replace(/["'\\]/g, ""));
  while (w.length && (/^(sudo|env|command|nohup|time)$/.test(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w.shift();
  while (w.length && /^-[a-zA-Z]$/.test(w[0])) w.splice(0, 2); // sudo's own options, e.g. -u www
  return w;
}

/** The subcommand of a command that starts with git, else null. */
function gitSubcommand(w) {
  if (w[0] !== "git") return null;
  let i = 1;
  while (i < w.length && w[i].startsWith("-")) i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(w[i]) ? 2 : 1;
  return w[i] ?? null;
}

/**
 * What a `git push` (the word at `from`) pushes to: "push_main" (main, master, every
 * branch, no branch named, or a refspec this parser cannot read, audit-S10), "delete", or null
 * for a push to another branch.
 */
function pushTarget(w, from) {
  const rest = [];
  for (let i = from + 1; i < w.length; i++) {
    const x = w[i];
    if (x === "--delete" || x === "-d" || x === ":") return "delete";
    if (["--all", "--mirror", "--branches", "--tags"].includes(x)) return "push_main";
    if (x.startsWith("-")) { if (["--repo", "--remote", "--receive-pack", "--exec", "--push-option", "-o"].includes(x)) i++; continue; }
    rest.push(x);
  }
  // rest[0] is usually the remote; a refspec is anything after it, or itself when it has a colon.
  const refs = rest.slice(1);
  if (rest[0]?.includes(":")) refs.push(rest[0]);
  if (!refs.length) return "push_main";
  for (const r of refs) {
    const parts = r.split(":");
    // audit-S10: a refspec that is not `<src>[:<dst>]` (a second colon) cannot be read: it asks.
    if (parts.length > 2) return "push_main";
    const [rawSrc, dst = ""] = parts;
    const src = rawSrc.replace(/^\+/, "");
    if (src === "") return "delete";
    const to = (dst || src).replace(/^refs\/heads\//, "").toLowerCase();
    // audit-S10: a destination with an expansion, a glob or a command in it ($BRANCH, `x`, *) may be main: it asks.
    if (to === "" || /[$`*?(){}[\]<>]/.test(to)) return "push_main";
    if (/^(main|master)$/.test(to) || /^head$|^\^/.test(to)) return "push_main"; // HEAD: the branch it names is not known here, so it asks
  }
  return null;
}

/** The guarded action of one shell command, or null. */
function shellAction(on, segment, w) {
  if (!w.length) return null;
  const base = w[0].replace(/^.*\//, "");
  const sub = gitSubcommand(w);
  if (on.includes("deploy") && w.some((x) => x.toLowerCase().includes("deploy"))) return "deploy";
  if (on.includes("delete")) {
    if (base === "rm" || base === "rmdir") return "delete";
    if (base === "find" && (w.includes("-delete") || (w.includes("-exec") && w.includes("rm")))) return "delete";
    if (base === "xargs" && w.includes("rm")) return "delete";
    if (sub === "rm" || sub === "clean") return "delete";
    if (sub === "branch" && w.some((x) => ["-d", "-D", "--delete"].includes(x))) return "delete";
    if (sub === "reset" && w.includes("--hard")) return "delete";
    if (sub === "stash" && ["drop", "clear"].includes(w[w.indexOf("stash") + 1])) return "delete";
  }
  if (sub === "push") {
    const r = pushTarget(w, w.indexOf("push"));
    return r && on.includes(r) ? r : null;
  }
  // A push this parser did not see as one (sh -c "git push", a path to git): it asks.
  if (on.includes("push_main") && /\bgit\s+(?:-\S+(?:\s+\S+)?\s+)*push\b/i.test(segment)) return "push_main";
  return null;
}

/** The guarded action a tool name falls under (MCP and extension tools), or null. */
function nameAction(on, toolName) {
  const w = String(toolName || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!w.length) return null;
  if (on.includes("deploy") && w.some((x) => x.includes("deploy"))) return "deploy";
  if (on.includes("delete") && (w.some((x) => x.includes("delete") || x.includes("remove")) || w.includes("rm"))) return "delete";
  const others = w.filter((x) => !["push", "git", "origin", "to"].includes(x));
  if (on.includes("push_main") && w.includes("push") && (others.length === 0 || others.includes("main") || others.includes("master"))) return "push_main";
  return null;
}

/** The guarded action of a tool call, or null when the list does not cover it. */
export function guardedAction(guarded, toolName, input) {
  const on = guarded?.actions ?? [];
  if (!on.length) return null;
  const byName = nameAction(on, toolName);
  if (byName) return byName;
  const command = typeof input?.command === "string" ? input.command : Array.isArray(input?.cmd) ? input.cmd.join(" ") : "";
  if (!command.trim()) return null;
  for (const seg of segments(command)) {
    const r = shellAction(on, seg, wordsOf(seg));
    if (r) return r;
  }
  return null;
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
 *           waitMs?: number, pollMs?: number, fetchImpl?: typeof fetch,
 *           guarded?: { actions: string[], spendOverCredits?: number } | null, autoAllow?: boolean }} o
 *   guarded: the task's guarded-actions list (v4 X03). autoAllow: every call the
 *   list does not cover is allowed at once (used for Claude Code in "Allow everything").
 * @returns {(toolName: string, input: unknown) => Promise<{ ok: boolean, choice?: string, remembered?: boolean, reason?: string, guarded?: string }>}
 */
export function createGate(o) {
  const { log = () => {}, guarded = null, autoAllow = false } = o;
  const askOnce = createAsk(o);
  return function decide(toolName, input) {
    const rule = guardedAction(guarded, toolName, input);
    if (rule) {
      // A guarded call always asks: no saved rule is looked up and its answer is never saved.
      const detail = describeInput(toolName, input);
      const question = `Allow ${toolName}?${detail ? `\n${detail}` : ""}\nThis is ${GUARDED_LABEL[rule] || rule}, which is on your guarded-actions list, so it always asks.`;
      const run = async () => {
        try {
          const choice = await askOnce(question, { options: ["Approve", "Deny"] });
          log(`guarded ${rule} ${choice}: ${cacheKey(toolName, input) || toolName}`);
          if (choice === "timeout") return { ok: false, guarded: rule, reason: "No answer came from the Suprema app in time, so this step was not run." };
          return { ok: choice !== "deny", choice, guarded: rule };
        } catch (e) {
          const m = String(e?.message || e).slice(0, 180);
          log(`guarded ${rule} not run: ${m}`);
          return { ok: false, guarded: rule, reason: m.startsWith("approval gate failed:") ? m : `approval gate failed: ${m}` };
        }
      };
      return run();
    }
    // Allowed at once, but still on the record: every decision of this gate is logged.
    if (autoAllow) { log(`allow ${toolName}: ${cacheKey(toolName, input) || toolName}`); return Promise.resolve({ ok: true }); }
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
