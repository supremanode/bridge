#!/usr/bin/env node
/**
 * Suprema Bridge Adapter — the thin client that connects the relay to coding
 * harnesses. Runs on the machine where the agents live.
 *
 * Loop: poll /v1/pending-question → claim → execute via harness → POST /v1/answer
 *
 * This is the open, thin bridge (PRD-v3.0 open-core): PTY + transport + auth,
 * no intelligence. The relay (closed, fat server) owns routing/budget/orchestration.
 *
 * Usage:
 *   RELAY_URL=http://localhost:4000 BRIDGE_ID=my-laptop pnpm --filter @suprema/bridge dev
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, statSync } from "node:fs";
import { startStatusServer, getStatus, getApiInfo, listTailnetPeers, type TailnetPeer } from "./statusServer.js";
import { startTailnetVerify, refreshTailnetName, tailnetName, verifyState } from "./tailnetVerify.js";
import { detectHarnesses } from "./harnessDetect.js";
import { ACP_PREFIX, acpPresetOf, acpPresetsThatSpeak, detectAcpPresets, loadUserPresets, runAcpAgent } from "./acpHarness.js";
import { discoverSessions } from "./sessionDiscovery.js";
import { sendToAgent, forgetConversation, getConversation, startConversation } from "./interactiveSession.js";
import { runSpawn, workspaceRoots } from "./spawn.js"; // v4 Block M02: a spawn control message starts an agent on this machine
import { handleBridgeControl, RESTART_EXIT, STOP_EXIT, restartMode, startDetached } from "./bridgeControl.js"; // v4 Block M05: stop and restart from the app
const BRIDGE_DIR = fileURLToPath(new URL("..", import.meta.url)); // apps/bridge: its .env and bridge.log live here
import { thisMachineLoad } from "./load.js"; // v4 L03: how busy this machine is, for "Any machine (auto)"
import { CLI_COMMANDS, cliMain } from "./cli.js";
import { createAsk, listRules, removeRule } from "../gate.mjs";
import { sendViaBroker } from "./brokerClient.js";
import { startHub, stopHub } from "./endpointHub.js";
import { SendGate, sessionSignature, interruptInterval } from "./idle.js";
import { runWidget } from "./widgets.js";
import { DETECT_EVERY_MS, fitRecipeList, recipeOverview, refreshDetected, refreshReachability, runRecipe } from "./recipes.js";
import { actOnWorktree, openWorktree, sweepDue, sweepWorktrees, type Runner } from "./worktrees.js";
import { limitHitOf, limitLine } from "./limit.js";
import { credentialLine, restoreEnv, subscriptionEnv, takeProviderKeys, wantsOwnLogin } from "./credential.js";
import { readAll, fitUsage, usageAskOf, USAGE_EVERY_MS, type UsageReading } from "./usage.js";
import { addAppCard, removeAppCard } from "./appCards.js";
import { allAgentModels, modelsForHeader } from "./agentModels.js";
import { inOrder, resumeLost, roomSessionOf } from "./roomTurns.js";
import { createProxyHandler, ownBridgePorts, PREVIEW_BRIDGE_LEVEL, previewPortOf, startTunnel, type BridgeTunnel } from "./tunnel.js";
import { createTailnetServe, type TailnetServe } from "./tailnetServe.js";
import { hasAttachments, resolveAttachments, sweepAttachments } from "./attachments.js";
import { cachedWidgetCaps, refreshWidgetCaps } from "./widgetAgent.js";
import { effectiveApprovals } from "./approvals.js";
import { fitHistoryBody } from "./historyPush.js";
import { tokenNeedsRefresh } from "./rotateKey.js";
import { HistorySync, packPushes, type PushEntry } from "./historySync.js";
import { startLoops, parsePollReply, parseInterruptReply, type PollResult, type BridgeControlMessage } from "./loops.js";
import { createHerdrSource, findHerdrSocket, herdrSendEnabled, NOT_ATTACHED as HERDR_NOT_ATTACHED, socketClient } from "./herdrSource.js"; // v4 Block I01: herdr's agents as sessions
import { cliRunner, createRexSource, localServerOnly, NOT_ATTACHED as REX_NOT_ATTACHED, probeRex, rexSendEnabled } from "./rexSource.js"; // v4 Block I02: Rex's agents as sessions
import { isAttachedConversation, ScreenSync, screenEntry, type AttachedSession, type AttachedSource, type ScreenPlan } from "./sessionSource.js";

// Load <bridge>/.env (written by install.sh) so a manual `pnpm start` uses the
// same relay + key as the systemd service. Existing env vars win.
{
  const envPath = new URL("../.env", import.meta.url);
  try { (process as any).loadEnvFile?.(envPath); } catch { /* no .env: flags/env only */ }
}

// The bridge's version is the one in its package.json (dist/ and src/ are both one folder below it). v4 Block M06: the relay reads it to say an update is available.
const VERSION = packageVersion();
function packageVersion(): string {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.0.1");
  } catch {
    return "0.0.1";
  }
}

// Idle traffic: send only what changed (see idle.ts).
const gate = { sessions: new SendGate() };
// Set once the relay answered a poll with x-relay-interrupts: 1 (v4 T59): it
// returns Stop requests with the task poll, so no separate poll is needed.
let relayInterruptsCapable = false;
let activeTasks = 0;
// v4 Block M05: the tasks this bridge is working on, so a stop from the app can interrupt their live agents.
const runningTasks = new Map<string, any>();
let lastTaskAt = 0;

// Re-mark the task running every HEARTBEAT_MS while it's being processed so the
// relay's auto-timeout timer keeps resetting — a long-but-active agent turn is
// never killed. The bridge's idle-based waitForReply still bounds a truly-stuck
// agent, so the heartbeat only protects ACTIVE work. Keep < relay TASK_TIMEOUT_MS.
const HEARTBEAT_MS = Number(process.env.BRIDGE_HEARTBEAT_MS ?? 25_000);
// Must equal INTERRUPT_SENTINEL in extension/suprema-bridge-endpoint/index.js — the exact
// text the extension maps to ctx.abort() (ESC-in-pi). ponytail: duplicated const,
// two files, no shared package for one string.
const INTERRUPT_SENTINEL = "__SUPREMA_BRIDGE_ENDPOINT_INTERRUPT__";

// A4.5: minimal CLI flags before starting the loop
const arg = process.argv.slice(2);
if (arg.includes("--version") || arg.includes("-v")) { console.log(`@suprema/bridge ${VERSION}`); process.exit(0); }
if (arg.includes("--help") || arg.includes("-h")) {
  console.log(`@suprema/bridge ${VERSION} — the thin client connecting the relay to coding harnesses.

Usage:
  bridge --relay https://relay.supremanode.com --label "My Machine"
  # or via env vars:
  RELAY_URL=https://relay.supremanode.com bridge

  # v3.15: self-serve API key (generate in Settings → Security)
  BRIDGE_KEY=skb_xxx bridge --relay https://relay.supremanode.com
  bridge rotate-key     # v4 T61: replace this machine's bridge key

  # v4 H25: the same command is the CLI of Suprema's MCP server
  suprema login         # then: suprema run <repo> "<task>" | quote | ask "<question>" | notify | balance

Flags (override env vars):
  --relay <url>      relay endpoint (env RELAY_URL)
  --label <name>     human-readable label (env BRIDGE_LABEL)
  --id <id>          unique bridge id (env BRIDGE_ID)
  --port <port>      status server port, 0=disable (env BRIDGE_PORT)
  --harness <id>     restrict to one harness (env HARNESS)
  --key <key>        bridge API key from Settings (env BRIDGE_KEY)
  -v, --version      print version
  -h, --help         this help`);
  process.exit(0);
}

// Parse --flag value / --flag=value pairs. Overrides env vars.
// ponytail: hand-rolled, no dep. Flags win over env so CLI feels natural.
function parseFlag(name: string): string | undefined {
  for (let i = 0; i < arg.length; i++) {
    const a = arg[i];
    if (a === `--${name}` && i + 1 < arg.length) return arg[i + 1];
    const eq = `--${name}=`;
    if (a.startsWith(eq)) return a.slice(eq.length);
  }
  return undefined;
}
const flagRelay = parseFlag("relay");
const flagLabel = parseFlag("label");
const flagId = parseFlag("id");
const flagPort = parseFlag("port");
const flagHarness = parseFlag("harness");
const flagKey = parseFlag("key");

// Bridge API key: v3.15 self-serve flow (generate in Settings → Security).
// Takes precedence over the legacy BRIDGE_USER_TOKEN env var.
if (flagKey) process.env.BRIDGE_KEY = flagKey;

const run = promisify(execFile);
// v4 T44: `run` with the plain shape the worktree module expects.
const worktreeRunner: Runner = (cmd, args, opts) => run(cmd, args, { cwd: opts.cwd, timeout: opts.timeout });

const RELAY_URL = flagRelay || process.env.RELAY_URL || "http://localhost:4000";
const BRIDGE_ID = flagId || process.env.BRIDGE_ID || `bridge-${randomUUID().slice(0, 8)}`;
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? 2000);
// v3.30: long-poll hold (seconds). The relay holds the request until a task
// exists (max 30s server-side). Legacy 2s polling = set 0.
const POLL_WAIT_S = Number(process.env.BRIDGE_POLL_WAIT_S ?? 25);
const HARNESS_FILTER = flagHarness || process.env.HARNESS || undefined; // restrict to one harness

// Capability token issued by the relay on bridge registration. Sent as
// `Authorization: cap <token>` on poll/claim/answer so the relay can verify
// this bridge is authorized to claim the user's tasks (SECURITY-AUDIT.md
// bridge adapter fix). Cached in-memory; re-fetched if the relay 401s.
let capToken: string | null = null;
let lastRegisterAttempt = 0;
const REGISTER_RETRY_MS = 60_000;
let capLabel = flagLabel || process.env.BRIDGE_LABEL || BRIDGE_ID;
let detectedHarnessNames: string[] = []; // set in main(), sent on every poll
let detectedAcpAgents: string[] = []; // v4 T22: ACP agents (`acp:<id>`) whose program is on this machine
let lastSessionCount = 0; // updated by the session-push loop; sent in the lightweight poll header

// ─── harness executors ─────────────────────────────────────────────────────

interface HarnessResult { answer: string; error?: string; usage?: { inputTokens: number; outputTokens: number }; filesChanged?: Array<{ path: string; additions: number; deletions: number; diff: string }> }

/** Execute a one-shot prompt via a coding harness CLI (deep integration). */
async function execOneshot(harness: string, prompt: string, cwd?: string, model?: string): Promise<HarnessResult> {
  const args = harnessArgs(harness, prompt, model);
  if (!args) return { answer: "", error: `unsupported harness: ${harness}` };
  try {
    const { stdout } = await run(args.bin, args.args, {
      cwd: cwd || process.cwd(),
      timeout: 90_000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, TERM: "dumb" },
    });
    // claude-code --output-format stream-json emits NDJSON; the final `result`
    // line carries usage. Extract both the text answer and token counts.
    const { answer, usage } = parseStreamJson(stdout);
    return { answer: (answer || stdout).trim(), usage };
  } catch (e: any) {
    const out = (e.stdout || "").trim();
    if (out) {
      const { answer, usage } = parseStreamJson(out);
      return { answer: (answer || out).trim(), error: e.stderr?.slice(0, 200), usage };
    }
    return { answer: "", error: e.message?.slice(0, 300) || "harness execution failed" };
  }
}

/**
 * One headless turn with the user's Approvals setting applied. Claude Code,
 * Codex and pi take the same road as a conversation (gate for "ask", Codex
 * read-only for "ask"); a message that names a session continues that session.
 * The conversation record is dropped afterwards: there is nothing to resume.
 */
async function runOneShot(task: any, cwd?: string): Promise<HarnessResult> {
  if (typeof task.harness === "string" && task.harness.startsWith(ACP_PREFIX)) return runAcpTask(task, cwd);
  if (!APPROVAL_HARNESSES.has(task.harness)) return execOneshot(task.harness, task.prompt, cwd, task.model);
  // Block N02: a turn of the agent's own session in a room keeps its conversation between turns and resumes it.
  const room = roomSessionOf(task);
  const conversationId = room ? room.conversationId : `oneshot:${task.id}`;
  const turn = async (): Promise<HarnessResult> => {
    if (room?.fresh) forgetConversation(conversationId); // a first join, or a rerun after a lost session: start over
    const resumed = !!(room && getConversation(conversationId)?.sessionId);
    try {
      const r = await sendToAgent({
        conversationId, message: task.prompt, cwd, model: task.model, harness: task.harness,
        sessionId: task.sessionId, sessionName: task.sessionName,
        taskId: task.id, relayUrl: RELAY_URL, authHeaders: authHeaders(), approvals: task.approvals,
        guarded: (task as any).guarded, // v4 X03: the guarded-actions list
        mcpServers: task.mcpServers, // v4 T36
        mcpLocal: task.mcpLocal, // v4 T38: the tool servers that run on this machine
      });
      // The tool could not resume the session: the relay sends the message again as a first join (N04).
      if (resumed && !r.answer && resumeLost(r.error)) { forgetConversation(conversationId); return { answer: "", error: "session_lost" }; }
      return { answer: r.answer, error: r.error, usage: r.usage };
    } finally { if (!room) forgetConversation(conversationId); }
  };
  return room ? inOrder(conversationId, turn) : turn();
}
const APPROVAL_HARNESSES = new Set(["claude-code", "codex", "pi", "hermes", "openclaw"]);

/**
 * v4 T22: `acp:<preset>` — any ACP agent. One headless turn; under "ask" each
 * permission request becomes a question in the app, under "all" it just runs.
 * A message that names a session continues it.
 */
async function runAcpTask(task: any, cwd?: string): Promise<HarnessResult> {
  const preset = acpPresetOf(task.harness);
  if (!preset) {
    return { answer: "", error: `This machine's bridge has no agent preset named "${String(task.harness).slice(ACP_PREFIX.length)}". Update the bridge, or choose another agent.` };
  }
  const all = task.approvals === "all";
  const ask = !all && task.id
    ? createAsk({ relayUrl: RELAY_URL, taskId: task.id, headers: authHeaders(), log: (m) => console.log(`  🔒 ${m}`) })
    : null;
  let chars = 0;
  const r = await runAcpAgent(preset, String(task.prompt ?? ""), {
    cwd: cwd || process.cwd(),
    sessionId: task.sessionId,
    model: typeof task.model === "string" ? task.model : undefined, // Block S03: sent with session/set_model when the agent listed it
    approvals: all ? "all" : "ask",
    ask,
    mcpServers: task.mcpServers, // v4 T36
    mcpLocal: task.mcpLocal, // v4 T38: the tool servers that run on this machine
    onText: (chunk) => { chars += chunk.length; },
    log: (m) => console.log(`  ${m}`),
  });
  if (r.sessionId) console.log(`  session ${r.sessionId} (${chars} chars${ask ? "" : all ? ", no questions asked" : ", nobody to ask"})`);
  return { answer: r.answer, error: r.error };
}

/** Parse claude-code stream-json NDJSON → { answer, usage }. */
function parseStreamJson(stdout: string): { answer: string; usage?: { inputTokens: number; outputTokens: number } } {
  const lines = stdout.split("\n").filter((l) => l.trim().startsWith("{"));
  let answer = ""; let usage: { inputTokens: number; outputTokens: number } | undefined;
  for (const line of lines) {
    try {
      const msg = JSON.parse(line);
      // result message: { type:"result", result:"...", usage:{...} }
      if (msg.type === "result" && msg.usage) {
        usage = {
          inputTokens: (msg.usage.input_tokens ?? 0) + (msg.usage.cache_creation_input_tokens ?? 0),
          outputTokens: msg.usage.output_tokens ?? 0,
        };
        if (typeof msg.result === "string") answer = msg.result;
      }
      // assistant text deltas (fallback when no result line)
      if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
        for (const b of msg.message.content) { if (b.type === "text" && typeof b.text === "string") answer += b.text; }
      }
    } catch { /* not json, skip */ }
  }
  return { answer, usage };
}

/** Execute via live PTY stream (PTY integration — captures interactive output). */
async function execPty(harness: string, prompt: string, cwd?: string): Promise<HarnessResult> {
  return new Promise((resolve) => {
    const bin = harnessBin(harness);
    if (!bin) return resolve({ answer: "", error: `harness not found: ${harness}` });
    const child = spawn(bin, [], {
      cwd: cwd || process.cwd(),
      env: { ...process.env, TERM: "dumb", FORCE_COLOR: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ answer: output, error: "timeout (90s)" });
    }, 90_000);
    child.stdout.on("data", (d) => (output += d.toString()));
    child.stderr.on("data", (d) => (output += d.toString()));
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ answer: output.trim() });
    });
    // send the prompt + exit
    child.stdin.write(`${prompt}\n`);
    setTimeout(() => child.stdin.write("/exit\n"), 80_000);
    child.stdin.end();
  });
}

/** Map harness id → binary + args for one-shot execution. */
function harnessArgs(harness: string, prompt: string, model?: string): { bin: string; args: string[] } | null {
  const modelArgs = model ? ["--model", model] : [];
  switch (harness) {
    case "claude-code":
      // --verbose: Claude Code refuses --print with stream-json without it.
      return { bin: "claude", args: ["--print", "--output-format", "stream-json", "--verbose", ...modelArgs, prompt] };
    case "codex":
      return { bin: "codex", args: ["--quiet", ...modelArgs, prompt] };
    case "opencode":
      return { bin: "opencode", args: ["--print", prompt] };
    case "pi":
      return { bin: "pi", args: ["--print", prompt] };
    case "aider":
      return { bin: "aider", args: ["--message", prompt, "--no-auto-commits"] };
    default:
      return null;
  }
}

function harnessBin(harness: string): string | null {
  const map: Record<string, string> = {
    "kilo": "kilo", "gemini": "gemini", "goose": "goose",
    "claude-code": "claude", "codex": "codex",
  };
  return map[harness] ?? null;
}

// ─── relay API helpers ────────────────────────────────────────────────────

/** Register with the relay and cache the capability token. Called on boot.
 * If BRIDGE_KEY (v3.15: self-serve API key from Settings) or BRIDGE_USER_TOKEN
 * (legacy: operator pre-issued JWT) is set, register and get a cap token.
 * Idempotent — safe to call every boot. */
async function registerBridge(): Promise<void> {
  lastRegisterAttempt = Date.now();
  // v3.15: prefer the self-serve bridge API key (long-lived, revocable, scoped).
  const bridgeKey = process.env.BRIDGE_KEY;
  const legacyToken = process.env.BRIDGE_USER_TOKEN;
  const authToken = bridgeKey || legacyToken;
  if (!authToken) return; // soft mode — no registration, relay accepts anon bridges for now
  try {
    const r = await fetch(`${RELAY_URL}/api/bridges`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${authToken}` },
      // Relay SSRF guard rejects localhost, so prefer the tailnet IP when BRIDGE_URL isn't set.
      body: JSON.stringify({ label: capLabel, url: process.env.BRIDGE_URL || (() => { const a = getApiInfo(); return `http://${a.ip ?? "localhost"}:${a.port ?? process.env.BRIDGE_PORT ?? 9764}`; })() }),
    });
    if (!r.ok) {
      // 401: the relay no longer knows this key (revoked, replaced, or created
      // before a database restore). Polls then go out without an account, which
      // looks healthy (204) while the machine belongs to nobody: say it plainly.
      console.error(
        r.status === 401
          ? `[bridge] NOT LINKED: the relay rejected BRIDGE_KEY (HTTP 401). This machine is not connected to your Suprema account and will receive no tasks. Create a new key in the app (Settings > Machines), put it in .env as BRIDGE_KEY, then restart the bridge. Retrying every ${Math.round(REGISTER_RETRY_MS / 1000)} s.`
          : `[bridge] registration failed: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)} — set BRIDGE_URL to a reachable (non-localhost) address`,
      );
    }
    if (r.ok) { const d = await r.json(); if (d.capToken) capToken = d.capToken; if (d.id) { (globalThis as any).__RELAY_BRIDGE_ID = d.id; } }
    // Fetch session scan paths from relay (Settings UI writes these per user).
    // The bridge merges them into its session-store scanner on each poll.
    try {
      const sr = await fetch(`${RELAY_URL}/v1/session-scan-paths`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (sr.ok) { const sd = await sr.json(); if (Array.isArray(sd.paths)) { const { writeScanPaths } = await import("./sessionStoreScanner.js"); writeScanPaths(sd.paths); } }
    } catch { /* best-effort — defaults still work */ }
  } catch (e) { console.warn(`[bridge] registration error: ${(e as Error).message}`); /* soft-fail — bridge still works in soft mode */ }
}

// Widgets v2 W12: the tunnel socket to the relay. The relay asks for it in a
// poll answer (`tunnelWanted`) when a full-app session starts; it is kept
// while it is open, and either side closes it after ten idle minutes. The
// relay names recipes, never ports, so the placeholder handler below is what
// W13 replaces with the proxy to 127.0.0.1.
let tunnel: BridgeTunnel | null = null;
/** W19: `tailscale serve` for whole apps, when this machine has a tailnet name. */
const tailnetServe: TailnetServe = createTailnetServe({ dnsName: () => tailnetName.dnsName, log: (m) => console.log(`  ${m}`) });
function tunnelHeaders(): Record<string, string> {
  const h: Record<string, string> = { "x-bridge-id": (globalThis as any).__RELAY_BRIDGE_ID || BRIDGE_ID };
  if (capToken) h["Authorization"] = `cap ${capToken}`;
  return h;
}
function ensureTunnel(): void {
  if (tunnel?.open) return;
  if (!capToken) return; // the tunnel door takes a tokened bridge only
  try {
    tunnel = startTunnel({
      relayUrl: RELAY_URL,
      headers: tunnelHeaders,
      // One stream is one request to 127.0.0.1:<recipe.port>; nothing else is reachable (W13).
      // Block B02: a preview never opens this bridge's own API port.
      handler: createProxyHandler({ log: (m) => console.log(`  ${m}`), ownPorts: () => ownBridgePorts(getApiInfo().port) }),
      log: (message) => console.log(message),
    });
  } catch (e) {
    console.log(`tunnel: not opened (${e instanceof Error ? e.message : e})`);
  }
}
process.once("exit", () => { stopHub(); tunnel?.stop(1000, "bridge stopped"); tailnetServe.stopAllSync(); for (const source of attachedSources) source.stop?.(); });

function authHeaders(): Record<string, string> {
  // ponytail: use relay-assigned id after registration; falls back to local id pre-registration.
  const relayId = (globalThis as any).__RELAY_BRIDGE_ID as string | undefined;
  const h: Record<string, string> = { "x-bridge-id": relayId || BRIDGE_ID };
  if (capToken) h["Authorization"] = `cap ${capToken}`;
  // Lightweight status header on EVERY poll — just hostname/harnesses/count.
  // The full session list (can be 200+ entries, 70KB base64) is pushed separately
  // via POST /v1/bridge-sessions every 10s so it never blows Cloudflare's ~8KB
  // single-header limit (was the 431 root cause).
  try {
    const api = getApiInfo();
    const overview = recipeOverview(); // count + one line a recipe; the whole recipe goes through W05
    const status = fitRecipeList({
      hostname: os.hostname(),
      platform: process.platform,
      harnesses: detectedHarnessNames,
      acpAgents: detectedAcpAgents, // v4 T22: the `acp:<id>` harnesses this machine can run
      workspaceRoots: workspaceRoots(), // v4 Block M: the folders a spawn may work in (the folder picker lists them)
      version: VERSION, // v4 Block M06: the app says an update is available when it is older than the relay's newest
      load: thisMachineLoad(activeTasks), // v4 L03: CPU load, free memory and the agents running now
      sessionCount: lastSessionCount,
      widgets: 2, // 1: install and run Hermes / OpenClaw; 2: they can ask in the app, capabilities below
      widgetCaps: cachedWidgetCaps() ?? undefined, // what Hermes / OpenClaw can do on this machine
      approvals: 2, // 1: Claude Code asks in the app; 2: also pi, Codex modes, saved rules below
      approvalRules: listRules(),
      label: capLabel,
      tailscaleIp: api.ip,
      apiPort: api.port,
      verifyUrl: verifyState.url, // "Tailscale only" approve page, or why there is none
      verifyError: verifyState.error,
      recipes: overview.count, // Widgets v2: recipes on this machine; recipeList has one line each
      previews: PREVIEW_BRIDGE_LEVEL, // Block B02: this bridge can open a previewed port through the tunnel
      recipeList: overview.list as unknown[],
      recipeListTruncated: overview.truncated || undefined,
      ...(overview.detected.length ? { detected: overview.detected } : {}), // running here, not added yet (W09)
      ...(tailnetName.dnsName ? { tailnet: { up: true, dnsName: tailnetName.dnsName } } : {}), // can serve whole apps itself (W19)
      usage: usageReadings, // v4 T31: what the agents' plans have left, read from their own files (v4 T30)
      ...(usageCheckNonce ? { usageCheck: usageCheckNonce } : {}), // v4 L02: the relay's "check limits now" ask, answered with the fresh `usage` above
      ts: new Date().toISOString(),
    });
    h["x-bridge-status"] = Buffer.from(JSON.stringify(status)).toString("base64");
  } catch { /* best-effort */ }
  return h;
}

/** Push the full session list (live + scanned, can be 200+ entries) to the relay
 * every 10s. Kept off the poll header — base64 of 200 sessions is ~70KB and
 * blows Cloudflare's ~8KB header limit (431 errors). The relay caches this per
 * bridge and serves /api/sessions from it. */
let tailnet: TailnetPeer[] = [];
// v4 Block I01 and I02: the agents running in herdr panes and in Rex blocks on this machine, once their server is
// here. Read only, unless BRIDGE_HERDR_SEND=1 or BRIDGE_REX_SEND=1 says this bridge may write to the panes. Looked
// for again on every session push, so a server that starts after the bridge is attached too (Rex at most every five
// minutes, so a machine without it does not start a `rex` each time). A server that is there but does not answer is
// said once a minute.
const attachedSources: AttachedSource[] = [];
const attachedScreens = new ScreenSync();
const attachedSilentSince = new Map<string, number>();
let rexLookedAt = 0;
function attachSources(): void {
  if (!attachedSources.some((s) => s.name === "herdr")) {
    const socket = findHerdrSocket();
    if (socket) {
      const herdr = createHerdrSource({ client: socketClient(socket), canSend: herdrSendEnabled(), onChange: () => { void pushSessions(); }, log: (m) => console.log(m) });
      attachedSources.push(herdr);
      console.log(`  herdr: attached (${socket}); sending is ${herdr.canSend ? "on" : "off"}`);
    }
  }
  if (attachedSources.some((s) => s.name === "rex") || Date.now() - rexLookedAt < 5 * 60_000) return;
  rexLookedAt = Date.now();
  void attachRex();
}
/** v4 Block I02: Rex through its command line, and only the server on this machine (Rex refuses some methods over the network). */
async function attachRex(): Promise<void> {
  if (!localServerOnly(process.env)) { console.log("  rex: REX_SERVER is not a local socket, so its agents are not attached"); return; }
  const run = cliRunner();
  const probe = await probeRex(run);
  if (!probe.ok) { console.log(`  rex: not attached (${probe.problem})`); return; }
  const rex = createRexSource({ run, canSend: rexSendEnabled(), log: (m) => console.log(m) });
  attachedSources.push(rex);
  console.log(`  rex: attached (${probe.endpoint ?? "local socket"}); sending is ${rex.canSend ? "on" : "off"}`);
}
/** Lists every attached source again: that is what keeps the states of their agents current. */
async function syncAttached(): Promise<AttachedSession[]> {
  const all: AttachedSession[] = [];
  for (const source of attachedSources) {
    try { await source.sync(); }
    catch (e) {
      if (Date.now() - (attachedSilentSince.get(source.name) ?? 0) > 60_000) {
        attachedSilentSince.set(source.name, Date.now());
        console.log(`  ${source.name}: no answer (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    all.push(...source.sessions());
  }
  return all;
}
/** The source a task is for: the one that lists its session, else the one its conversation id was made from. */
function sourceOf(task: { conversationId?: unknown; sessionName?: unknown }): AttachedSource | undefined {
  return attachedSources.find((s) => s.owns(task.sessionName))
    ?? (typeof task.conversationId === "string" && task.conversationId.startsWith("agent-rex-") ? attachedSources.find((s) => s.name === "rex") : undefined)
    ?? (typeof task.conversationId === "string" && task.conversationId.startsWith("agent-herdr-") ? attachedSources.find((s) => s.name === "herdr") : undefined);
}
const notAttached = (conversationId: unknown): string => (typeof conversationId === "string" && conversationId.startsWith("agent-rex-") ? REX_NOT_ATTACHED : HERDR_NOT_ATTACHED);
// v4 T31: the last reading per agent. Files only: no prompt is sent to read a number and no credential file is opened.
let usageReadings: UsageReading[] = [];
// v4 L02: the nonce of an open "check limits now" ask; it rides on the next poll's status, then is dropped.
let usageCheckNonce: string | null = null;
function refreshUsage(): void {
  try { usageReadings = fitUsage(readAll()); } catch { /* best-effort: the next round tries again */ }
}
let tailnetAt = 0;
/** Block S01: what each agent on this machine offers as models, read again every 30 minutes. */
let modelLists: { at: number; value: ReturnType<typeof modelsForHeader> } | null = null;
async function currentModelLists(): Promise<ReturnType<typeof modelsForHeader>> {
  if (modelLists && Date.now() - modelLists.at < 30 * 60_000) return modelLists.value;
  const ids = [...new Set([...(await detectHarnesses()).map((h) => h.id), ...detectedAcpAgents.map((a) => (a.startsWith(ACP_PREFIX) ? a : `${ACP_PREFIX}${a}`))])];
  modelLists = { at: Date.now(), value: modelsForHeader(await allAgentModels(ids)) };
  return modelLists.value;
}

async function pushSessions(): Promise<void> {
  try {
    const sessions = await discoverSessions();
    attachSources();
    const attached = await syncAttached();
    lastSessionCount = sessions.length + attached.length;
    // The machines on this machine's tailnet, refreshed once a minute.
    if (Date.now() - tailnetAt > 60_000) { tailnetAt = Date.now(); tailnet = await listTailnetPeers(); }
    // Unchanged lists are only refreshed now and then. A running task blocks the
    // long-poll, so this push is also what keeps the bridge "online" (30s).
    const all = [...sessions, ...attached];
    // Block S01: the model lists, refreshed every half hour, ride along with the sessions (a header would be too small).
    const models = await currentModelLists();
    const sig = sessionSignature(all) + JSON.stringify(tailnet) + JSON.stringify(models);
    if (!gate.sessions.shouldSend(sig, activeTasks > 0 ? 20_000 : 60_000)) return;
    const r = await relayFetch(`${RELAY_URL}/v1/bridge-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ sessions: all, tailnet, agentModels: models }),
    });
    if (r.ok) gate.sessions.sent(sig);
  } catch { /* best-effort — relay may be temporarily unreachable */ }
}

/** Push what the relay is missing of each live session's history (v4 T59). The
 *  relay caches it per sessionName and the web's /v1/agent-history reads from
 *  that cache. A session's first push is its tail; after that only what the
 *  session file gained since the offset the relay last accepted, and a small
 *  keep-alive once a minute for a session that stays quiet (the relay forgets
 *  a silent session after 2 minutes). A relay that does not splice increments
 *  keeps getting whole tails, as before. Bounded cost: ~10 sessions × 5ms (warm
 *  JSONL index) per check. */
const HISTORY_KEEP_ALIVE_MS = 60_000;
const historySync = new HistorySync();
async function pushHistory(): Promise<void> {
  try {
    const { listBrokerSessions } = await import("./brokerClient.js");
    const { readSessionTail, readSessionHistorySince, sessionFileEnd } = await import("./historyLoader.js");
    const sessions = await listBrokerSessions().catch(() => [] as any[]);
    // Only push history for LIVE pi sessions (skip other bridges/dashboard senders).
    const live = sessions.filter((s: any) => s.name && s.status !== "bridge" && s.status !== "dashboard");
    // v4 Block I: the screens of the agents attached through herdr or Rex go out the same way, one message each.
    const screens = await attachedScreenPushes();
    if (!live.length && !screens.length) return;
    historySync.keepOnly(live.map((s: any) => s.name));
    // 200 messages so the web can infinite-scroll up (~7 pages of 30+10×7).
    // Configurable via SUPREMA_HISTORY_PUSH_SIZE.
    const pushSize = Number(process.env.SUPREMA_HISTORY_PUSH_SIZE ?? 200);
    // Fit the relay's default body limit (2 MB). Without this a long session
    // fails on EVERY push (HTTP 413) and the app never shows its history.
    const maxBytes = Number(process.env.SUPREMA_HISTORY_PUSH_MAX_BYTES ?? 1_500_000);
    const entries: PushEntry[] = [];
    for (const s of live) {
      const end = await sessionFileEnd(s.name, s.cwd).catch(() => undefined);
      if (!end) { historySync.invalidate(s.name); continue; }
      const kind = historySync.plan(s.name, end.size, end.lineOffset, HISTORY_KEEP_ALIVE_MS);
      if (kind === "skip") continue;
      if (kind === "keep-alive") {
        const at = historySync.offset(s.name);
        entries.push({ sessionName: s.name, messages: [], from: at, bytes: at });
        continue;
      }
      if (kind === "delta") {
        const from = historySync.offset(s.name);
        const gained = await readSessionHistorySince(s.name, from, s.cwd).catch(() => undefined);
        // More was written than one read covers, or too much to be worth an
        // increment: send the whole tail instead.
        if (gained && gained.from === from && JSON.stringify(gained.messages).length < maxBytes / 4) {
          entries.push({ sessionName: s.name, messages: gained.messages, from, bytes: gained.lineOffset });
          continue;
        }
      }
      const tail = await readSessionTail(s.name, pushSize, s.cwd).catch(() => undefined);
      if (tail) entries.push({ sessionName: s.name, messages: tail.messages, truncated: tail.truncated, bytes: tail.lineOffset });
      else historySync.invalidate(s.name);
    }
    const screenNames = new Set<string>();
    for (const { name, text, plan } of screens) {
      entries.push(screenEntry(name, text, plan.ts));
      screenNames.add(name);
    }
    if (!entries.length) return;
    for (const body of packPushes(entries, maxBytes)) {
      const r = await relayFetch(`${RELAY_URL}/v1/bridge-history`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: fitHistoryBody(body, maxBytes),
      });
      if (!r.ok) continue; // nothing is acknowledged, so the next push sends it again
      const d = await r.json().catch(() => null);
      // Only a relay that answers with a `full` list splices increments; any
      // other gets whole tails (it would replace a session with the increment).
      historySync.supportsOffsets(Array.isArray(d?.full));
      const full = new Set(Array.isArray(d?.full) ? d.full : []);
      for (const e of body) {
        // An attached screen has no offsets: it is whole every time, so there is only "taken".
        if (screenNames.has(e.sessionName)) { attachedScreens.accepted(e.sessionName, textOf(e.messages)); continue; }
        // A session the relay could not splice is sent whole next time.
        if (full.has(e.sessionName)) historySync.invalidate(e.sessionName);
        else historySync.accepted(e.sessionName, e.bytes ?? e.from ?? 0);
      }
    }
  } catch { /* best-effort — relay may be temporarily unreachable */ }
}

/** v4 Block I: what goes out of each attached agent's screen: a push when the text changed, else a keep-alive (the
 *  relay forgets a silent session after two minutes), else nothing this round. */
async function attachedScreenPushes(): Promise<Array<{ name: string; text: string; plan: ScreenPlan }>> {
  const attached = attachedSources.flatMap((source) => source.sessions());
  attachedScreens.keepOnly(attached.map((s) => s.name));
  const out: Array<{ name: string; text: string; plan: ScreenPlan }> = [];
  for (const session of attached) {
    const text = await attachedSources.find((source) => source.name === session.source)!.screen(session);
    const plan = attachedScreens.plan(session.name, text, HISTORY_KEEP_ALIVE_MS);
    if (plan.kind !== "skip") out.push({ name: session.name, text, plan });
  }
  return out;
}
const textOf = (messages: PushEntry["messages"]): string => String(messages?.[0]?.text ?? "");

/** Serialise the history push so it stays under `maxBytes`. Implemented in
 *  historyPush.ts (pure, unit-tested); kept as a re-export for callers. */
export { fitHistoryBody } from "./historyPush.js";

// Stop requests (web Stop/ESC) are forwarded to the live pi session via the
// broker — the extension maps the sentinel to ctx.abort() (the ESC-in-pi
// interrupt). They arrive with the task poll (v4 T59) or, while a task runs
// and that poll is blocked, through a held /v1/pending-interrupt request.
async function forwardInterrupt(name: string): Promise<void> {
  // v4 Block I: an agent attached through herdr or Rex gets Escape in its pane (with that source's send setting
  // only), never the broker.
  const source = attachedSources.find((s) => s.owns(name));
  if (source) return source.interrupt({ sessionName: name });
  await sendViaBroker(name, INTERRUPT_SENTINEL);
}

/** v4 Block M: answers a control message on the relay. Tried a few times, since the bridge may be about to exit. */
async function reportControl(id: string, result: object): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await relayFetch(`${RELAY_URL}/api/machines/control-result`, { method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id, ...result }) });
      if (r.ok) return true;
      console.log(`[control] the relay did not take the answer (${r.status})`);
    } catch (e) {
      console.log(`[control] the answer did not reach the relay: ${e instanceof Error ? e.message : e}`);
    }
    await new Promise((ok) => setTimeout(ok, 500 * attempt));
  }
  return false;
}

/** v4 Block M02: a spawn control message starts an agent on this machine, in a folder it may work in. */
async function handleSpawn(c: { id: string; payload: Record<string, unknown> }): Promise<void> {
  const r = await runSpawn(c.id, c.payload, {
    home: os.homedir(),
    roots: workspaceRoots(),
    detected: detectedHarnessNames,
    acpAgents: detectedAcpAgents,
    send: (o) => sendToAgent({ ...o, relayUrl: RELAY_URL, authHeaders: authHeaders() }),
    conversationOf: (id) => getConversation(id),
    startConversation,
    runAcp: (o) => runAcpTask({ id: o.id, harness: o.harness, prompt: o.prompt, approvals: o.approvals }, o.cwd),
    openWorktree: (o) => openWorktree({ home: os.homedir(), taskId: o.taskId, repo: o.repo, run: worktreeRunner }),
  });
  console.log(r.ok ? `▶ spawn ${c.id}: ${r.session?.harness} in ${r.session?.cwd}` : `[spawn] ${c.id} refused: ${r.error}`);
  await reportControl(c.id, r);
  if (r.ok) void pushSessions();
}

/** My Apps (P01): the owner adds or removes a port card on this machine. The payload is not trusted: it is read field by field. */
async function handleAppControl(c: { id: string; kind: string; payload: Record<string, unknown> }): Promise<void> {
  const p = c.payload ?? {};
  let result: object;
  if (c.kind === "app.add") {
    result = addAppCard({ port: p.port, name: p.name }, { ownPorts: ownBridgePorts(getApiInfo().port) });
  } else {
    result = removeAppCard(p.recipeId) ? { ok: true } : { ok: false, error: "not_found" };
  }
  console.log(`▶ ${c.kind} ${c.id}: ${(result as { ok: boolean }).ok ? "done" : `refused (${(result as { error?: string }).error})`}`);
  await reportControl(c.id, result);
}

/** v4 Block M: the control messages the relay sends with a poll answer. */
async function handleControl(c: BridgeControlMessage): Promise<void> {
  if (c.kind === "spawn") return handleSpawn(c);
  if (c.kind === "app.add" || c.kind === "app.remove") return handleAppControl(c);
  if (c.kind === "bridge.stop" || c.kind === "bridge.restart") {
    console.log(`▶ ${c.kind} ${c.id}: asked from the app`);
    return handleBridgeControl(c, {
      ask: (question, taskId) => createAsk({ relayUrl: RELAY_URL, taskId, headers: authHeaders(), log: (m) => console.log(`  🔒 ${m}`) })(question),
      report: reportControl,
      interrupt: async () => { for (const task of runningTasks.values()) if (task.sessionName) await forwardInterrupt(task.sessionName); },
      exit: (code) => {
        if (code === RESTART_EXIT && restartMode() === "respawn") {
          // No service manager would bring us back: start our replacement first.
          const again = startDetached(process.execPath, process.argv.slice(1), BRIDGE_DIR, join(BRIDGE_DIR, "bridge.log"));
          console.log(again ? "[bridge] restarting from the app: the new bridge is started in the background" : "[bridge] restarting from the app: the new bridge could not be started, run `suprema start`");
          process.exit(again ? STOP_EXIT : RESTART_EXIT);
        }
        console.log(code === STOP_EXIT ? "[bridge] stopped from the app" : "[bridge] restarting from the app");
        process.exit(code);
      },
      log: console.log,
    });
  }
  console.log(`[control] unknown control ${c.kind} ${c.id}`);
}

/** Asks the relay for Stop requests. With `waitMs` > 0 the relay holds the
 *  request until one arrives (at most that long); 0 returns at once. */
async function pollInterrupts(waitMs: number): Promise<string[]> {
  const q = waitMs > 0 ? `?wait=${Math.round(waitMs / 100) / 10}` : "";
  let r: Response;
  try { r = await relayFetch(`${RELAY_URL}/v1/pending-interrupt${q}`, { headers: authHeaders() }); }
  catch { return []; }
  if (!r.ok) return [];
  return parseInterruptReply(await r.json().catch(() => null));
}
// A dedicated undici dispatcher for relay calls. The relay is behind
// Cloudflare/Traefik, which closes idle keep-alive sockets; undici's default
// global Agent keeps those dead sockets in its pool and reuses them on the
// next fetch → throws `fetch failed` every time (NOT transient — all retries
// reuse dead sockets). The fetch `keepalive:false` option does NOT disable this
// (it controls outliving the page, not HTTP keep-alive) — a custom Agent with a
// short keepAliveTimeout does. This was the real root cause of every dropped
// answer (history never loaded, agent replies never surfaced, "Agent timed out").
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
// Idle keep-alive sockets the proxy closed are the root cause of persistent
// `fetch failed` after a relay redeploy: undici's default Agent hands a dead
// socket to the next request. keepAliveTimeout shrinks the idle pool lifetime
// so dead sockets are discarded before reuse; headersTimeout/bodyTimeout make a
// stalled socket fail fast so the retry in relayFetch gets a fresh connection.
// IMPORTANT: the Node global `fetch` does NOT accept a `dispatcher` option — it
// rejects with UND_ERR_INVALID_ARG. We must use undici's `fetch` export.
const relayAgent: Dispatcher = new Agent({
  keepAliveTimeout: 4_000,
  keepAliveMaxTimeout: 8_000,
  headersTimeout: 30_000,
  bodyTimeout: 60_000,
});

/** A relay fetch that survives a dead keep-alive socket. Uses relayAgent (short
 *  keepAliveTimeout) + 3x retry. Uses undici's fetch (NOT the global fetch) so the
 *  `dispatcher` option is honoured. Used for ALL relay call paths via relayFetch. */
async function relayFetch(url: string, init: any = {}, attempts = 3): Promise<any> {
  let lastErr: any;
  for (let a = 0; a < attempts; a++) {
    try {
      return await undiciFetch(url, { ...init, dispatcher: relayAgent } as any);
    } catch (e: any) {
      lastErr = e;
      if (a < attempts - 1) await new Promise((r) => setTimeout(r, 400 * (a + 1)));
    }
  }
  throw lastErr;
}


async function pollPending(): Promise<PollResult | null> {
  // A configured key that the relay rejected is retried on its own clock: an
  // anonymous poll answers 204 and never triggers the 401 path below.
  const linked = !!(process.env.BRIDGE_KEY || process.env.BRIDGE_USER_TOKEN);
  if (linked && !capToken) {
    // A machine that was given a key but is not linked runs nothing: without
    // the token the relay would treat it as an anonymous bridge and could hand
    // it one-shot tasks of other accounts.
    if (Date.now() - lastRegisterAttempt > REGISTER_RETRY_MS) await registerBridge();
    return null;
  }
  // v3.30 long-poll: hold the request up to WAIT_S so the relay can return the
  // INSTANT a task appears (and idle traffic drops ~12x). 0 = legacy instant poll.
  const params: string[] = [];
  if (HARNESS_FILTER) params.push(`harness=${encodeURIComponent(HARNESS_FILTER)}`);
  if (POLL_WAIT_S > 0) params.push(`wait=${POLL_WAIT_S}`);
  // v4 T59: ask the relay to include Stop requests in the answer. A relay that
  // does not know the parameter ignores it (the header below tells us which).
  params.push("interrupts=1");
  // v4 T61: tokens last a day. Once this one is past half its life, ask for a
  // fresh one; the relay sends it with its next answer. A relay that does not
  // know the parameter ignores it.
  if (capToken && tokenNeedsRefresh(capToken)) params.push("refresh=1");
  const url = `${RELAY_URL}/v1/pending-question${params.length ? `?${params.join("&")}` : ""}`;
  let r: Response;
  const echoed = usageCheckNonce; // sent with this poll's status
  try {
    r = await relayFetch(url, { headers: authHeaders() });
  } catch (e) {
    // Network error — relay unreachable. Throttle the error so it doesn't spam.
    if (!pollErrLogged) { console.error(`[bridge] fetch failed: ${e instanceof Error ? e.message : e}`); pollErrLogged = true; }
    return null;
  }
  pollErrLogged = false;
  // v4 L02: the status above carried the nonce, so the ask is answered; a new ask on this answer reads usage again now.
  if (usageCheckNonce === echoed) usageCheckNonce = null;
  const ask = usageAskOf(r.headers.get("x-relay-usage"));
  if (ask) { refreshUsage(); usageCheckNonce = ask; }
  // Debug: log poll status (throttled — only first + changes)
  if (r.status !== lastPollStatus) { console.log(`[bridge] poll → ${r.status}`); lastPollStatus = r.status; }
  if (r.status === 204) {
    // The header says the relay understood ?interrupts=1 (a 204 has no body).
    if (r.headers.get("x-relay-interrupts") === "1") relayInterruptsCapable = true;
    return null; // no work
  }
  if (r.status === 401) {
    if (!capToken) { console.log("[bridge] 401 — registering…"); await registerBridge(); return null; }
    console.error(`[bridge] 401 — capToken rejected, re-registering…`);
    capToken = null; (globalThis as any).__RELAY_BRIDGE_ID = undefined; await registerBridge();
    gate.sessions.reset(); historySync.reset(); // the relay may have restarted
    return null;
  }
  if (r.status === 403) { console.error(`[bridge] 403 — forbidden`); return null; }
  if (!r.ok) { console.error(`[bridge] poll error: ${r.status}`); return null; }
  const reply = parsePollReply(await r.json().catch(() => null), r.headers.get("x-relay-interrupts"));
  if (reply?.capable) relayInterruptsCapable = true;
  return reply;
}
let pollErrLogged = false;
let lastPollStatus = 0;

async function claim(taskId: string): Promise<void> {
  // Retry: a dead keep-alive socket throws `fetch failed` and the task is never
  // marked running on the relay → the answer is never expected → dropped.
  for (let a = 0; a < 3; a++) {
    try {
      const r = await relayFetch(`${RELAY_URL}/v1/claim/${taskId}`, { method: "POST", headers: authHeaders() });
      if (r.status < 500) return;
      console.warn(`[bridge] claim ${taskId.slice(0,8)} → ${r.status}, retrying…`);
    } catch (e: any) {
      if (a < 2) console.warn(`[bridge] claim ${taskId.slice(0,8)} threw (${e?.message}) — retry ${a+1}/2`);
      else throw e;
    }
    await new Promise((r) => setTimeout(r, 400 * (a + 1)));
  }
}

async function postAnswer(taskId: string, opts: {
  answer: string;
  error?: string;
  usage?: { inputTokens: number; outputTokens: number };
  byok?: boolean;
  model?: string;
  filesChanged?: Array<{ path: string; additions: number; deletions: number; diff: string }>;
  question?: { question: string; options: string[]; allowCustom?: boolean };
  /** v4 T34: the run stopped on the agent's plan limit (see limit.ts). */
  limitReached?: boolean;
  /** v4 T44: the branch the task ran in, kept on the machine until the user decides. */
  worktree?: { branch: string; path: string; repo: string };
}): Promise<void> {
  // Retry on transient failures — see relayFetch. The bridge often claims a
  // task, then spends seconds streaming session files (history) before
  // answering; during that gap the proxy closes the idle keep-alive connection
  // and the next fetch reuses a dead socket → throws `fetch failed`. Without a
  // retry the answer is silently dropped → empty history / "Agent timed out".
  const body = JSON.stringify(opts);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await relayFetch(`${RELAY_URL}/v1/answer/${taskId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body,
      });
      if (r.status < 500) { if (!r.ok) console.warn(`[bridge] postAnswer ${taskId.slice(0,8)} → ${r.status}`); return; }
      console.warn(`[bridge] postAnswer ${taskId.slice(0,8)} → ${r.status}, retrying…`);
    } catch (e: any) {
      if (attempt < 2) console.warn(`[bridge] postAnswer ${taskId.slice(0,8)} threw (${e?.message || e}) — retry ${attempt + 1}/2`);
      else { console.error(`[bridge] postAnswer ${taskId.slice(0,8)} FAILED after retries: ${e?.message || e}`); return; }
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
}

// ─── main loop ─────────────────────────────────────────────────────────────

const DEEP_HARNESSES = new Set(["claude-code", "codex", "opencode", "pi", "aider"]);

/** Runs one claimed task to its end. Called by the task loop (loops.ts) after
 *  the task poll; Stop requests of the same answer were forwarded first. */
async function runClaimedTask(task: any): Promise<void> {
  console.log(`▶ claimed task ${task.id} (harness=${task.harness}, user=${task.userId}${task.conversationId ? `, conv=${task.conversationId}` : ""})`);
  await claim(task.id);
  // Files dropped into the chat land on this machine first; control tasks (__x__) carry none.
  if (!String(task.harness).startsWith("__") && typeof task.prompt === "string" && hasAttachments(task.prompt)) {
    task.prompt = await resolveAttachments(task.prompt, (id) => relayFetch(`${RELAY_URL}/v1/bridge-files/${id}`, { headers: authHeaders() }));
  }

  // Heartbeat: keep the relay's task-timeout timer from firing while we work.
  const hb = setInterval(() => { claim(task.id).catch(() => {}); }, HEARTBEAT_MS);
  activeTasks++;
  runningTasks.set(task.id, task);
  try {
    await processTask(task);
  } finally {
    clearInterval(hb);
    activeTasks--;
    runningTasks.delete(task.id);
    lastTaskAt = Date.now();
  }
}

async function processTask(task: any): Promise<void> {
  // Widgets page: install / update / remove / status of Hermes or OpenClaw.
  // The relay only creates these for the owner's own bridge.
  if (task.harness === "__widget__") {
    let req: { widget?: string; action?: string } = {};
    try { req = JSON.parse(task.prompt); } catch { /* reported below */ }
    console.log(`  🧩 widget ${req.widget} ${req.action}`);
    const r = await runWidget(String(req.widget), String(req.action));
    detectedHarnessNames = (await detectHarnesses()).map((h) => h.name);
    refreshWidgetCaps(); // an install, update or remove changes what the agents can do
    await postAnswer(task.id, { answer: JSON.stringify(r), error: r.ok ? undefined : `${req.widget} ${req.action} failed` });
    return;
  }
  // Widgets v2: one action of a recipe (data that names a local port and an
  // HTTP call to it; see recipes.ts). Only the ids are logged, never the
  // values: they hold what the user typed or dropped into the form.
  if (task.harness === "__recipe__") {
    let req: { recipeId?: unknown; actionId?: unknown; values?: unknown } = {};
    let bad: string | undefined;
    try { req = JSON.parse(task.prompt); } catch (e: any) { bad = `bad request: ${e?.message || e}`; }
    const recipeId = typeof req.recipeId === "string" ? req.recipeId : "";
    const actionId = typeof req.actionId === "string" ? req.actionId : "";
    console.log(`  🧩 recipe ${recipeId || "?"} ${actionId || "?"}`);
    const r = bad || !recipeId || !actionId
      ? { ok: false, result: null, error: bad ?? "recipeId and actionId are required", ms: 0 }
      // An install (W11) asks on this machine first, through the same approval channel the agents use.
      : await runRecipe(recipeId, actionId, req.values, {
        ...(actionId === "__install__" ? { ask: createAsk({ relayUrl: RELAY_URL, taskId: task.id, headers: authHeaders(), log: (m) => console.log(`  🔒 ${m}`) }) } : {}),
        serve: tailnetServe, // __serve__ (W19) and __serve_port__ (Block B03) only
        // Block B03: a port served over the tailnet is checked like one previewed through the tunnel.
        allowed: (port: number) => previewPortOf(`preview:${port}`, ownBridgePorts(getApiInfo().port)) !== null,
      });
    await postAnswer(task.id, { answer: JSON.stringify(r), error: r.ok ? undefined : `${recipeId} ${actionId} failed: ${r.error}` });
    return;
  }
  // Saved "Always allow" rules of the approval gates (Approvals page). The
  // rules themselves travel in the poll status; the relay only asks for removals.
  if (task.harness === "__approvals__") {
    let req: { action?: string; key?: string } = {};
    try { req = JSON.parse(task.prompt); } catch { /* answered as a bad request below */ }
    const key = typeof req.key === "string" ? req.key : "";
    const known = req.action === "remove" && !!key && listRules().some((r) => r.key === key);
    if (known) removeRule(key);
    const error = known ? undefined : req.action === "remove" ? "rule not found" : `unknown approvals action: ${req.action}`;
    console.log(`  approvals ${req.action} ${key} -> ${error ?? "removed"}`);
    await postAnswer(task.id, { answer: JSON.stringify({ ok: !error, rules: listRules() }), error });
    return;
  }
  // v4 T44: the user's choice for a branch this machine kept (merge / discard),
  // and the daily removal of what was discarded a week ago.
  if (task.harness === "__worktree__") {
    let req: { action?: string; taskId?: string } = {};
    try { req = JSON.parse(task.prompt); } catch { /* answered as a bad request below */ }
    const sweep = req.action === "sweep";
    const valid = sweep || (((req.action === "merge" || req.action === "discard" || req.action === "push") && typeof req.taskId === "string"));
    let answer = JSON.stringify({ ok: false, error: `unknown worktree action: ${req.action}` });
    if (valid) {
      const r = sweep
        ? { ok: true as const, state: null, removed: await sweepWorktrees({ home: os.homedir(), run: worktreeRunner }) }
        : await actOnWorktree({ home: os.homedir(), taskId: String(req.taskId), action: req.action as "merge" | "discard" | "push", run: worktreeRunner });
      answer = JSON.stringify(r.ok ? { ok: true, ...("removed" in r ? { removed: r.removed } : { state: r.state }), ...("push" in r && r.push ? { push: r.push } : {}) } : { ok: false, error: r.error, state: r.state });
      console.log(`  worktree ${req.action} ${req.taskId ?? ""} -> ${"state" in r && r.state ? r.state.status : r.ok ? "ok" : "error"}`);
    }
    await postAnswer(task.id, { answer, error: valid ? undefined : `unknown worktree action: ${req.action}` });
    return;
  }
  // (History is no longer a task — the bridge pushes each session's JSONL tail to
  // the relay every 15s via pushHistory(); the relay serves it from a hot cache.
  // Only sends flow through this poll/claim/answer loop now.)

  // v4 Block I: a reply to an agent attached through herdr or Rex never takes a
  // native path (that would start a second agent for it). That source sends it,
  // or says why it did not, and answers with the pane's screen.
  const attached = sourceOf(task);
  if (attached || isAttachedConversation(task.conversationId)) {
    const reply = attached ? await attached.reply(task, String(task.prompt ?? "")) : { answer: "", error: notAttached(task.conversationId) };
    console.log(`  🧭 ${attached?.name ?? "attached"} ${task.sessionName ?? task.conversationId}: ${reply.error ?? "answered"}`);
    await postAnswer(task.id, { answer: reply.answer, ...(reply.error ? { error: reply.error } : {}) });
    return;
  }
  // Interactive sessions: route to sendToAgent (uses claude --resume for
  // conversation continuity). Falls through to one-shot for legacy tasks.
  if (task.conversationId) {
    console.log(`  💬 interactive session — using --resume`);
    const result = await sendToAgent({
      conversationId: task.conversationId,
      message: task.prompt,
      cwd: task.cwd,
      model: task.model,
      harness: task.harness,
      sessionId: (task as any).sessionId,
      sessionName: (task as any).sessionName,
      pid: (task as any).pid,
      taskId: task.id, // v3.36: enables claude permission gates (approve/deny in app)
      relayUrl: RELAY_URL,
      guarded: (task as any).guarded, // v4 X03: the guarded-actions list
      mcpServers: task.mcpServers, // v4 T36: the user's tool servers, behind task tokens
      mcpLocal: task.mcpLocal, // v4 T38: the tool servers that run on this machine
      authHeaders: authHeaders(),
      approvals: (task as any).approvals,
    });
    console.log(`✓ task ${task.id} → ${result.error ? "error" : "answered"} (${result.answer.length} chars)`);
    const limit = result.error ? limitHitOf({ harness: task.harness, error: result.error }) : null;
    if (limit) console.log(`  ${limitLine(limit, task.harness)} — the relay may continue it on credits`);
    await postAnswer(task.id, { answer: result.answer, error: result.error, usage: result.usage, byok: !!task.byokKey, model: task.model, filesChanged: result.filesChanged, question: result.question, limitReached: !!limit });
    return;
  }

  const useDeep = DEEP_HARNESSES.has(task.harness) && harnessArgs(task.harness, "", task.model) !== null;
  // BYOK: if the task carries a user key, inject it as the provider env var so
  // the harness uses the user's quota, not ours.
  const byokEnv = task.byokKey ? byokEnvFor(task.byokKey) : {};
  const prevByokEnv: Record<string, string | undefined> = {};
  const injected = Object.keys(byokEnv).length > 0;
  if (injected) {
    for (const [k, v] of Object.entries(byokEnv)) {
      prevByokEnv[k] = (process.env as any)[k];
      (process.env as any)[k] = v;
    }
    console.log(`  🔑 BYOK: injected ${task.byokKey.provider} key`);
  }
  // v4 T33: the agent's chosen credential. "own_login" means the machine's own
  // sign-in, so no provider key reaches the agent — not even one that happens
  // to be in this bridge's environment.
  const credential = (task as any).credential as { source?: string; label?: string; keyMissing?: boolean } | undefined;
  if (wantsOwnLogin(credential, injected)) Object.assign(prevByokEnv, takeProviderKeys(process.env));
  // v4 L04: a subscription runs the provider's own CLI on the login folder the user named; no API key may override it.
  const sub = subscriptionEnv(credential as any, task.harness, os.homedir(), (p) => { try { return statSync(p).isDirectory(); } catch { return false; } });
  if (sub) {
    if (sub.env) {
      Object.assign(prevByokEnv, takeProviderKeys(process.env));
      for (const [k, v] of Object.entries(sub.env)) { prevByokEnv[k] = (process.env as any)[k]; (process.env as any)[k] = v; }
      console.log(`  🔑 credential: subscription "${credential?.label ?? ""}" (${Object.values(sub.env)[0]})`);
    } else console.log(`  🔑 credential: ${sub.why}`);
  }
  const line = credentialLine(credential, injected);
  if (line) console.log(`  ${line}`);
  // Worktree isolation (one-shot ephemeral only — NOT interactive resume,
  // which is bound to the live session's original cwd). The bridge creates the
  // worktree itself (cwd-swap, not prompt-inject — the agent never sees a
  // worktree instruction, so your prompt stays clean + no risk of the agent
  // mishandling it). Runs the harness in the worktree, captures the diff, cleans
  // up. Default off; gated behind task.worktree === true (relay passes it).
  let execCwd = task.cwd;
  let worktree: { branch: string; path: string; repo: string } | undefined;
  let result: Awaited<ReturnType<typeof runOneShot>>;
  // The env changes above (a BYOK key, a subscription's login folder) must never outlive this task, even when it throws.
  try {
  if (task.worktree && task.cwd) {
    // v4 T44: a branch of its own that stays until the user merges or discards it.
    const opened = await openWorktree({ home: os.homedir(), taskId: task.id, repo: task.cwd, run: worktreeRunner });
    if (opened.ok) {
      execCwd = opened.path;
      worktree = { branch: opened.branch, path: opened.path, repo: task.cwd };
      console.log(`  🌿 branch ${opened.branch} in ${opened.path}`);
    } else {
      console.warn(`  🌿 worktree create failed — running in place:`, opened.error.slice(0, 120));
      execCwd = task.cwd;
    }
  }
  result = typeof task.harness === "string" && task.harness.startsWith(ACP_PREFIX)
    ? await runAcpTask(task, execCwd)
    : useDeep
      ? await runOneShot(task, execCwd)
      : await execPty(task.harness, task.prompt, execCwd);
  // Task 5: capture git diffs for the exec dir (worktree if used, else cwd).
  result.filesChanged = await captureGitDiff(execCwd);
  } finally {
    // restore BYOK-injected env vars (and those taken away for "own_login" or set for a subscription)
    restoreEnv(prevByokEnv, process.env);
  }

  console.log(`✓ task ${task.id} → ${result.error ? "error" : "answered"} (${result.answer.length} chars${result.usage ? `, in=${result.usage.inputTokens} out=${result.usage.outputTokens}` : ""})`);
  const limit = result.error ? limitHitOf({ harness: task.harness, error: result.error }) : null;
  if (limit) console.log(`  ${limitLine(limit, task.harness)} — the relay may continue it on credits`);
  await postAnswer(task.id, { answer: result.answer, error: result.error, usage: result.usage, byok: !!task.byokKey, model: task.model, filesChanged: result.filesChanged, limitReached: !!limit, worktree });
}

/** Map a BYOK provider → the env var the harness reads (e.g. ANTHROPIC_API_KEY). */
function byokEnvFor(key: { provider: string; rawKey: string }): Record<string, string> {
  switch ((key.provider || "").toLowerCase()) {
    case "anthropic": return { ANTHROPIC_API_KEY: key.rawKey };
    case "openai": return { OPENAI_API_KEY: key.rawKey };
    case "openrouter": return { OPENROUTER_API_KEY: key.rawKey };
    case "deepseek": return { DEEPSEEK_API_KEY: key.rawKey };
    case "zai": return { ZAI_API_KEY: key.rawKey };
    case "google": return { GOOGLE_API_KEY: key.rawKey, GEMINI_API_KEY: key.rawKey };
    default: return {};
  }
}

/**
 * Task 5: capture git diffs for changed files after a task runs. Best-effort —
 * returns [] if cwd isn't a repo or git fails. Truncates diffs to bound payload.
 * ponytail: git diff HEAD --stat + per-file diff, 8KB cap each. No diff lib.
 */
async function captureGitDiff(cwd?: string): Promise<Array<{ path: string; additions: number; deletions: number; diff: string }>> {
  if (!cwd) return [];
  try {
    // Get the list of changed files (staged + unstaged, vs HEAD).
    const { stdout: namesRaw } = await run("git", ["diff", "--name-only", "HEAD"], { cwd, timeout: 5_000 });
    const files = namesRaw.split("\n").map((s) => s.trim()).filter(Boolean);
    if (files.length === 0) return [];
    const out = [];
    for (const file of files.slice(0, 20)) { // cap at 20 files
      try {
        const { stdout: numstat } = await run("git", ["diff", "--numstat", "HEAD", "--", file], { cwd, timeout: 5_000 });
        const m = numstat.match(/^(\d+)\s+(\d+)\s+/);
        const additions = m ? Number(m[1]) : 0;
        const deletions = m ? Number(m[2]) : 0;
        let { stdout: diff } = await run("git", ["diff", "HEAD", "--", file], { cwd, timeout: 5_000, maxBuffer: 16 * 1024 });
        if (diff.length > 8_000) diff = diff.slice(0, 8_000) + "\n… (diff truncated)";
        out.push({ path: file, additions, deletions, diff });
      } catch { /* file no longer exists or git error — skip */ }
    }
    return out;
  } catch {
    return []; // not a git repo, or git missing
  }
}

async function main(): Promise<void> {
  // Start the status server (relay federates this for the multi-network dashboard)
  const bridgePort = Number(flagPort ?? process.env.BRIDGE_PORT ?? 9764);
  startStatusServer(BRIDGE_ID, bridgePort);
  // The door the pi add-on connects to (live delivery into a running pi window).
  void startHub((m) => console.log(`  ${m}`)).then((ok) => { if (ok) console.log("  pi add-on: listening for live pi windows"); });
  void startTailnetVerify({ url: RELAY_URL, headers: authHeaders });

  // Detect installed harnesses and include in status
  const detected = await detectHarnesses();
  detectedHarnessNames = detected.map((h) => h.name);
  console.log(`  harnesses detected: ${detectedHarnessNames.join(", ") || "none"}`);
  // v4 A03: ACP agents the user added in ~/.suprema/agents.json; the handshake below drops any that do not answer.
  const userPresets = loadUserPresets();
  if (userPresets.added.length) console.log(`  agents.json: added ${userPresets.added.join(", ")}`);
  for (const why of userPresets.skipped) console.log(`  agents.json: skipped ${why}`);
  detectedAcpAgents = await detectAcpPresets();
  if (detectedAcpAgents.length) console.log(`  ACP agents: ${detectedAcpAgents.map((id) => ACP_PREFIX + id).join(", ")}`);
  // v4 T23: an installed program can lack its ACP mode. The handshake in the background keeps
  // only the presets that answer `initialize` (each waits at most 15 s); the poll reports the rest.
  void acpPresetsThatSpeak(detectedAcpAgents).then((speaking) => {
    if (speaking.length === detectedAcpAgents.length) return;
    console.log(`  ACP agents that answered: ${speaking.map((id) => ACP_PREFIX + id).join(", ") || "none"}`);
    detectedAcpAgents = speaking;
  });
  // What Hermes / OpenClaw can do here (installed, can ask) is probed in the background and reported with every poll.
  refreshWidgetCaps();
  setInterval(() => refreshWidgetCaps(), 4 * 60_000);
  // Widgets v2: which recipe apps are running, once a minute (each detect call waits at most 2 s).
  void refreshReachability();
  setInterval(() => { void refreshReachability(); }, 60_000);
  // Widgets v2: which shipped example apps are running here and not added yet, every five minutes.
  void refreshDetected();
  setInterval(() => { void refreshDetected(); }, DETECT_EVERY_MS);
  // W19: whether this machine can serve whole apps over its tailnet is read once a minute.
  void refreshTailnetName();
  setInterval(() => { void refreshTailnetName(); }, 60_000).unref?.();
  // v4 T31: what each agent's plan has left, read from its files every five minutes (v4 T30).
  refreshUsage();
  setInterval(refreshUsage, USAGE_EVERY_MS).unref?.();
// v4 T44: once a day, delete the worktrees the user discarded a week ago.
let lastSweep: number | null = null;
const sweepBranches = async () => {
  if (!sweepDue(lastSweep)) return;
  lastSweep = Date.now();
  try {
    const removed = await sweepWorktrees({ home: os.homedir(), run: worktreeRunner });
    if (removed) console.log(`🌿 removed ${removed} discarded worktree(s)`);
  } catch { /* tomorrow */ }
};
void sweepBranches();
setInterval(() => void sweepBranches(), 6 * 60 * 60 * 1000).unref?.();

  // Warm the JSONL history index on startup (~2-25s, once) so the FIRST history
  // request is instant (8ms warm vs 25s+ cold). Without this the first user who
  // opens a conversation freezes the bridge's event loop + trips the relay's
  // 120s wait → web shows pending forever. Moved to boot time where it's invisible.
  const { warmJsonlIndex } = await import("./historyLoader.js");
  const warmT = Date.now();
  await warmJsonlIndex();
  console.log(`  history index warmed in ${Date.now() - warmT}ms`);

  // Register with the relay to get a capability token (security fix).
  // Soft mode today: if the relay 401s on poll, we re-register lazily.
  await registerBridge();
  if (capToken) console.log(`  bridge token: acquired (24h; renewed by the task poll)`);
  else if (process.env.BRIDGE_KEY || process.env.BRIDGE_USER_TOKEN) console.log(`  bridge token: NOT LINKED (the relay rejected the key; this machine runs no tasks until it is fixed)`);
  else console.log(`  bridge token: none (soft mode — set BRIDGE_KEY to link this machine to your account)`);

  console.log(`▶ Suprema Bridge ${BRIDGE_ID} → ${RELAY_URL}  (${POLL_WAIT_S > 0 ? `long-poll ${POLL_WAIT_S}s` : `poll every ${POLL_INTERVAL_MS}ms`}${HARNESS_FILTER ? `, harness=${HARNESS_FILTER}` : ""})`);
  // Chat attachments that were never fetched are removed every 6 hours.
  sweepAttachments();
  setInterval(() => sweepAttachments(), 6 * 3_600_000);

  // The three relay loops (v4 T59): the task poll, the Stop requests and the
  // session/history pushes. Timings and what they send live in loops.ts.
  const loops = startLoops({
    poll: pollPending,
    runTask: runClaimedTask,
    interrupt: forwardInterrupt,
    interruptPoll: pollInterrupts,
    interruptsInPoll: () => relayInterruptsCapable,
    legacyPollMs: () => interruptInterval(activeTasks, lastTaskAt, Date.now()),
    isBusy: () => activeTasks > 0,
    pushSessions,
    pushHistory,
    acceptToken: (token) => { capToken = token; },
    openTunnel: ensureTunnel,
    control: handleControl, // v4 Block M: spawn, and the stop or restart of this bridge
    log: (message) => console.log(message),
  });
  process.once("exit", () => loops.stop());
}

// v4 H25: the `suprema` command (written by install.sh, and the `bin` of this package) is also the CLI of
// Suprema's own MCP server: help, login, logout, run, quote, ask, notify, balance. Nothing of the bridge starts
// (before this, `suprema help` fell through to the bridge's loop).
if (arg[0] === "help" || (CLI_COMMANDS as readonly string[]).includes(arg[0] ?? "")) {
  cliMain(arg)
    .then((code) => process.exit(code), (e) => { console.error(`suprema: ${e instanceof Error ? e.message : e}`); process.exit(1); });
} else
// v4 Block M: `suprema start` starts the bridge in the background after a stop from
// the app (or any clean exit) when no service manager does it. Config: the .env
// next to dist/, read above, so the command works from any shell.
if (arg[0] === "start") {
  const started = startDetached(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url)), ...arg.slice(1)], BRIDGE_DIR, join(BRIDGE_DIR, "bridge.log"));
  console.log(started ? `Bridge started in the background. Log: ${join(BRIDGE_DIR, "bridge.log")}` : "The bridge could not be started. Run it by hand: node dist/index.js");
  process.exit(started ? 0 : 1);
} else

// v4 T61: `rotate-key` replaces this machine's bridge key (BRIDGE_KEY in the
// .env next to dist/, read above) and exits. Nothing else starts.
if (arg[0] === "rotate-key") {
  void import("./rotateKey.js")
    .then(({ rotateKey }) => rotateKey({
      relayUrl: RELAY_URL,
      oldKey: flagKey || process.env.BRIDGE_KEY || "",
      envPath: fileURLToPath(new URL("../.env", import.meta.url)),
    }))
    .then((code) => process.exit(code), (e) => { console.error(`rotate-key: ${e instanceof Error ? e.message : e}`); process.exit(1); });
} else {
  main();
}
