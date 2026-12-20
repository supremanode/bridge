// suprema-bridge-endpoint — standalone pi extension: lets the Suprema web app send
// messages into a LIVE pi session as the user's own message.
//
// PLAIN JAVASCRIPT, ESM SYNTAX (import + export default) — matches every
// working pi extension (e.g. pi-network). Two prior failure modes that this
// fixes:
//   1. A .ts version with `import type { ExtensionAPI } from "@earendil-works/
//      pi-coding-agent"` — jiti's transform didn't strip the type-only import,
//      silently aborting handler registration.
//   2. A CJS version with `module.exports = function` — pi calls
//      `jiti.import(path, { default: true })` then checks `typeof factory ===
//      "function"`; CJS module.exports returns a namespace object, not the
//      function, so the factory was never called (extension listed, did nothing).
// ESM `export default` is what the loader actually unwraps.
//
// ISOLATED from pi-network and pi-intercom: no imports from either, no shared state. We connect to the
// socket the Suprema bridge itself listens on and register under `<session>#suprema-bridge-endpoint`.
//
// API surface: `pi` (factory arg) has getSessionName/sendUserMessage/on.
// `ctx` (2nd arg to each handler) has hasUI/ui.notify/cwd — pi.ui is undefined.
//
// Diagnostics: every step logs to /tmp/suprema-bridge-endpoint.log so we can read the
// truth after /reload regardless of TUI toast rendering.
import { createConnection } from "node:net";
import { existsSync, appendFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The bridge listens here (src/endpointHub.ts has the same default; no shared package for one path).
const BROKER_SOCK = process.env.SUPREMA_ENDPOINT_SOCK || join(homedir(), ".suprema", "endpoint.sock");
const DIRECT_SUFFIX = "#suprema-bridge-endpoint";
// Control sentinel: when the web presses Stop/ESC the bridge sends this exact
// text (not a real message). We map it to ctx.abort() — the ESC-in-pi interrupt.
// ponytail: string sentinel over a new broker message type — the text channel
// already works end-to-end; keep this string identical in the bridge.
const INTERRUPT_SENTINEL = "__SUPREMA_BRIDGE_ENDPOINT_INTERRUPT__";
// A message from the bridge may carry a turn that runs under the user's
// Approvals "Ask": `__SUPREMA_TURN__ {"text": ..., "gate": {task, relay, auth}}`.
// Tool calls are then asked about in the Suprema app until this turn ends.
// We also register `<session>#suprema-gate`, whose presence tells the bridge
// this add-on is new enough to do that.
const TURN_PREFIX = "__SUPREMA_TURN__";
const GATE_SUFFIX = "#suprema-gate";
const GATE_MAX_MS = 30 * 60_000;
const LOG_PATH = join(tmpdir(), "suprema-bridge-endpoint.log");

function log(msg) {
  try { appendFileSync(LOG_PATH, `${new Date().toISOString()} ${msg}\n`); } catch { /* best-effort */ }
}

// gate.mjs lives two directories up (apps/bridge/). install-extension.mjs symlinks
// this folder into ~/.pi/agent/extensions/, and pi <= 1.5 hands jiti the SYMLINK
// path, so a static `import "../../gate.mjs"` resolved to ~/.pi/agent/gate.mjs
// and failed the whole extension ("Cannot find module '../../gate.mjs'").
// Resolve it from the real location of this file instead. Loaded lazily (no
// top-level await: jiti's CJS transform can't do that) and cached.
let gateReady = null;
function loadGate() {
  if (!gateReady) {
    const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
    const gatePath = resolve(here, "..", "..", "gate.mjs");
    gateReady = import(pathToFileURL(gatePath).href).catch((e) => {
      gateReady = null;
      log(`loadGate: import of ${gatePath} failed: ${e && e.message ? e.message : e}`);
      throw e;
    });
  }
  return gateReady;
}

// Block S04: the model line helper, loaded the same way as the gate.
const MODEL_PREFIX = "__SUPREMA_MODEL__";
let modelReady = null;
function loadModelHelper() {
  if (!modelReady) {
    const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
    const path = resolve(here, "..", "..", "model.mjs");
    modelReady = import(pathToFileURL(path).href).catch((e) => { modelReady = null; throw e; });
  }
  return modelReady;
}

function writeMsg(sock, obj) {
  const json = JSON.stringify(obj);
  const len = Buffer.byteLength(json);
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(len, 0);
  sock.write(Buffer.concat([hdr, Buffer.from(json, "utf8")]));
}

export default function (pi) {
  // NOTE: only REGISTRATION methods (pi.on, pi.registerFlag, pi.registerTool)
  // may be called in the factory body. ACTION methods (getSessionName,
  // sendUserMessage, appendEntry, …) are bound to a `notInitialized` placeholder
  // until the runtime is bound AFTER factory loading — calling one here throws
  // "Extension runtime not initialized" and fails the whole extension load.
  // Defer all action calls to inside the handlers (where `ctx` is passed).
  console.error("[suprema-bridge-endpoint] FACTORY ENTRY");
  log(`factory invoked; typeof pi=${typeof pi} hasOn=${typeof pi?.on}`);
  let socket = null;
  let inboundBuf = Buffer.alloc(0);
  let gateTurn = null; // { gate, until } while a bridge-delivered turn runs under Approvals "Ask"
  let beacon = null;
  let registered = false;     // the broker acked our register frame
  let wantConnection = false; // true between session_start and session_shutdown
  let retries = 0;
  let retryTimer = null;
  let beaconRetries = 0;
  let beaconRetryTimer = null;

  function disconnect() {
    wantConnection = false;
    clearTimeout(retryTimer); retryTimer = null;
    clearTimeout(beaconRetryTimer); beaconRetryTimer = null;
    registered = false;
    try { socket && socket.destroy(); } catch {}
    socket = null;
    try { beacon && beacon.destroy(); } catch {}
    beacon = null;
  }

  // The bridge's socket exists only while the bridge runs, and a bridge restart closes it. So the
  // add-on keeps trying, slowly (every 10 s at most; one file check when the socket is not there),
  // until the bridge acks or the session shuts down. Timers are unref'd: they never keep pi alive.
  function retryConnect(ctx) {
    if (!wantConnection || registered || retryTimer) return;
    retries += 1;
    const delay = Math.min(2000 * retries, 10000);
    if (retries <= 30) log(`connect: retry ${retries} in ${delay}ms`); // quiet once the bridge has been away a while
    retryTimer = setTimeout(() => { retryTimer = null; if (wantConnection && !registered) connect(ctx); }, delay);
    retryTimer.unref?.();
  }

  function retryBeacon(ctx, bareName) {
    if (!wantConnection || !registered || beacon || beaconRetryTimer || beaconRetries >= 30) return;
    beaconRetries += 1;
    beaconRetryTimer = setTimeout(() => { beaconRetryTimer = null; if (wantConnection && registered && !beacon) connectBeacon(ctx, bareName); }, 2000);
    beaconRetryTimer.unref?.();
  }

  // Capability beacon on a second connection: registered under
  // `<session>#suprema-gate`, it only says "this add-on can gate a turn".
  function connectBeacon(ctx, bareName) {
    if (beacon) return;
    let b;
    try {
      b = beacon = createConnection(BROKER_SOCK);
    } catch { beacon = null; retryBeacon(ctx, bareName); return; }
    b.on("connect", () => {
      if (beacon !== b) return;
      writeMsg(b, { type: "register", session: { name: bareName + GATE_SUFFIX, pid: process.pid, cwd: ctx && ctx.cwd, model: "suprema-gate", status: "online", startedAt: Date.now(), lastActivity: Date.now() } });
      log(`connect: gate beacon "${bareName}${GATE_SUFFIX}"`);
    });
    b.on("data", () => {});
    b.on("error", () => { try { b && b.destroy(); } catch {} if (beacon === b) beacon = null; });
    b.on("close", () => { if (beacon === b) beacon = null; retryBeacon(ctx, bareName); });
  }

  function connect(ctx) {
    if (socket) return;
    wantConnection = true;
    inboundBuf = Buffer.alloc(0);
    const hasUI = ctx && ctx.hasUI;
    // getSessionName is an action method — safe here because connect() runs from
    // the session_start handler (runtime bound by then), NOT from the factory.
    const bareName = (pi && pi.getSessionName && pi.getSessionName()) || `suprema-receiver-${process.pid}`;
    log(`connect: hasUI=${hasUI} brokerSock=${existsSync(BROKER_SOCK)} name=${bareName}`);
    if (!hasUI) { ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify("suprema-bridge-endpoint: no UI (headless) — skipping", "info"); return; }
    // Whatever listens on the socket can type into this pi window, so it must sit in a folder that is this
    // user's alone (the bridge makes ~/.suprema 0700). Anything else is never connected to.
    if (existsSync(BROKER_SOCK)) {
      let d = null;
      try { d = statSync(dirname(BROKER_SOCK)); } catch { d = null; }
      if (!d || (typeof process.getuid === "function" && d.uid !== process.getuid()) || (d.mode & 0o022)) {
        log(`connect: ${dirname(BROKER_SOCK)} is not a private folder of this user -> not connecting`);
        if (retries === 0) ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify("suprema-bridge-endpoint: the bridge socket's folder is not private; not connecting", "error");
        retries += 1;
        return;
      }
    }
    if (!existsSync(BROKER_SOCK)) {
      // No bridge is listening (yet): say so once, then wait for it.
      if (retries === 0) ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify("suprema-bridge-endpoint: the Suprema bridge is not running, waiting for it", "info");
      retryConnect(ctx);
      return;
    }

    const sessionName = bareName + DIRECT_SUFFIX;
    let s;
    try {
      s = socket = createConnection(BROKER_SOCK);
    } catch (e) {
      const em = e && e.message ? e.message : String(e);
      log(`connect: createConnection threw: ${em}`);
      ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: broker connect failed: ${em}`, "error");
      return;
    }
    connectBeacon(ctx, bareName);
    s.on("connect", () => {
      if (socket !== s) return;
      writeMsg(s, {
        type: "register",
        session: { name: sessionName, pid: process.pid, cwd: ctx && ctx.cwd, model: "suprema-receiver", caps: ["model"], status: "online", startedAt: Date.now(), lastActivity: Date.now() },
      });
      log(`connect: register sent "${sessionName}" cwd=${ctx && ctx.cwd}`);
    });
    s.on("data", (chunk) => {
      inboundBuf = Buffer.concat([inboundBuf, chunk]);
      while (inboundBuf.length >= 4) {
        const len = inboundBuf.readUInt32BE(0);
        if (inboundBuf.length < 4 + len) break;
        const json = inboundBuf.subarray(4, 4 + len).toString("utf8");
        inboundBuf = inboundBuf.subarray(4 + len);
        let msg;
        try { msg = JSON.parse(json); } catch { continue; }
        if (msg && msg.type === "registered") {
          // Broker ack: only now is the live channel really up.
          registered = true; retries = 0; beaconRetries = 0;
          log(`broker acked register sessionId=${msg.sessionId}`);
          ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: registered "${sessionName}"`, "info");
          if (!beacon) retryBeacon(ctx, bareName);
          continue;
        }
        // The broker forwards to the TARGET as {type:"message", from:<senderInfo>,
        // message:<BrokerMessage>} — "send" is only the sender→broker type. We
        // previously matched "send" here, so every delivery was silently dropped
        // while the broker acked delivered=true to the bridge.
        if (msg.type === "message" && msg.message && msg.message.content && msg.message.content.text) {
          const fromName = (msg.from && (msg.from.name || msg.from.id)) || "";
          log(`recv message from="${fromName}" text="${String(msg.message.content.text).slice(0, 60)}"`);
          if (typeof fromName === "string" && fromName.startsWith("suprema-bridge")) {
            const handleText = (text) => {
            if (text.startsWith(TURN_PREFIX + " ")) {
              // A turn to run under Approvals "Ask": arm the gate, deliver the real text.
              let payload = null;
              try { payload = JSON.parse(text.slice(TURN_PREFIX.length + 1)); } catch { payload = null; }
              const g = payload && payload.gate;
              if (!payload || typeof payload.text !== "string" || !g || !g.task || !g.relay) {
                log("recv unreadable SUPREMA_TURN -> ignored");
                ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify("suprema-bridge-endpoint: unreadable gated message - ignored", "error");
                return;
              }
              // The gate stays armed until the turn that took this text ends (see
              // message_end / turn_end below); until = backstop. The gate module
              // loads asynchronously, so this handler stays synchronous and the
              // text is delivered once the gate is armed.
              log(`recv SUPREMA_TURN task=${g.task} -> approvals on until the turn ends`);
              ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify("suprema-bridge-endpoint: this message runs with approvals in the Suprema app", "info");
              const deliver = (mod) => {
                gateTurn = { gate: mod.createGate({ relayUrl: g.relay, taskId: g.task, headers: g.auth || {}, log }), until: Date.now() + GATE_MAX_MS, text: payload.text, consumed: false };
                try { pi.sendUserMessage(payload.text, { deliverAs: "steer" }); }
                catch (e) {
                  const em = e && e.message ? e.message : String(e);
                  log(`sendUserMessage threw: ${em}`);
                  ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: delivery failed: ${em}`, "error");
                }
              };
              loadGate().then(deliver, (e) => {
                ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: approvals gate unavailable: ${e && e.message ? e.message : e}`, "error");
              });
              return;
            }
            if (text === INTERRUPT_SENTINEL) {
              // ESC-equivalent: the user pressed Stop in the web. Abort the
              // current agent turn exactly like pressing ESC in the pi TUI.
              log("recv INTERRUPT -> ctx.abort()");
              try { ctx && ctx.abort && ctx.abort(); ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify("suprema-bridge-endpoint: interrupted by web", "info"); }
              catch (e) { log(`abort threw: ${e && e.message ? e.message : e}`); }
              return;
            }
            try { pi.sendUserMessage(text, { deliverAs: "steer" }); }
            catch (e) {
              const em = e && e.message ? e.message : String(e);
              log(`sendUserMessage threw: ${em}`);
              ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: delivery failed: ${em}`, "error");
            }
            };
            // Block S04: a model line in front means: switch this window to that model first, then deliver the text.
            const asked = String(msg.message.content.text);
            if (asked.startsWith(MODEL_PREFIX + " ")) {
              loadModelHelper().then((m) => {
                const parsed = m.parseModel(asked);
                return m.switchModel(pi, ctx, parsed.model).then((note) => { log(`model: ${note}`); handleText(parsed.text); });
              }, (e) => { log(`model helper unavailable: ${e && e.message ? e.message : e}`); handleText(asked.slice(asked.indexOf("\n") + 1)); });
            } else handleText(asked);
          } else {
            ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: ignored send from "${fromName}"`, "info");
          }
        }
      }
    });
    s.on("error", (e) => { log(`socket error: ${e && e.message ? e.message : e}`); try { s.destroy(); } catch {} }); // 'close' does the reconnect bookkeeping
    s.on("close", () => {
      if (socket !== s) return;
      log(`socket closed (registered=${registered})`);
      if (registered) retries = 0; // a good connection was lost (broker restart): start over
      registered = false;
      socket = null;
      retryConnect(ctx);
    });
  }

  pi.on("session_start", (e, ctx) => {
    log(`session_start reason=${e && e.reason} hasUI=${ctx && ctx.hasUI}`);
    ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: session_start (reason=${(e && e.reason) || "?"})`, "info");
    disconnect();
    connect(ctx);
  });
  pi.on("session_shutdown", (e, ctx) => {
    log(`session_shutdown reason=${e && e.reason}`);
    ctx && ctx.ui && ctx.ui.notify && ctx.ui.notify(`suprema-bridge-endpoint: session_shutdown (reason=${(e && e.reason) || "?"})`, "info");
    disconnect();
  });
  pi.on("tool_call", async (event) => {
    if (!gateTurn) return;
    if (Date.now() > gateTurn.until) { gateTurn = null; return; }
    const gate = await loadGate();
    const hints = pi.getAllTools().find((t) => t.name === event.toolName)?.annotations;
    if (!gate.needsApproval(event.toolName, hints)) return;
    const r = await gateTurn.gate(event.toolName, event.input);
    if (r.ok) return;
    return { block: true, reason: r.reason || `${event.toolName} was not approved by the user` };
  });
  // "steer" delivers our text into the running turn (or starts a turn when the
  // window is idle). That turn's end is where approvals stop. A turn that was
  // already running when the text arrived may end before the text is taken
  // in: then the gate stays armed for the turn that does take it in.
  pi.on("message_end", (event) => {
    if (!gateTurn || gateTurn.consumed) return;
    const m = event && event.message;
    if (!m || m.role !== "user") return;
    const c = m.content;
    const t = Array.isArray(c) ? c.filter((p) => p && p.type === "text").map((p) => p.text).join("\n") : String(c ?? "");
    if (t === gateTurn.text) { gateTurn.consumed = true; log("gated text taken into the turn"); }
  });
  pi.on("turn_end", () => {
    if (gateTurn && gateTurn.consumed) { log("turn_end -> approvals off"); gateTurn = null; }
  });
  log("factory handlers registered");
}