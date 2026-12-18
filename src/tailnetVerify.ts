/**
 * "Tailscale only" approve page.
 *
 * A tiny local web page (127.0.0.1 only) published on this machine's tailnet
 * address with `tailscale serve`, so it has a real https://<machine>.ts.net
 * certificate and Tailscale tells it who is visiting (Tailscale-User-Login).
 * The app opens /verify?n=<one-time code> on a device that should get access;
 * the page shows which device asked, and Approve / Deny goes to the relay over
 * the bridge's own authenticated connection. Only the machine owner's Tailscale
 * login may answer. Off with SUPREMA_TAILNET_VERIFY=0.
 */
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";

const run = promisify(execFile);
const LOCAL_PORT = Number(process.env.SUPREMA_VERIFY_PORT || 9775);
// tailscale serve allows HTTPS only on 443, 8443 and 10000; 443 is left to the user.
const TS_PORTS = [8443, 10000];
const NONCE_RE = /^[A-Za-z0-9_-]{20,40}$/;

export const verifyState: { url: string | null; error: string | null; ownerLogin: string | null } = { url: null, error: null, ownerLogin: null };

type Relay = { url: string; headers: () => Record<string, string> };
const forms = new Map<string, { token: string; exp: number }>(); // nonce -> anti-forgery token for the Approve form

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(res: http.ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    "X-Frame-Options": "DENY", // no clickjacking of the Approve button
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", // the one-time code is in the address
  });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:0 20px;color:#1d1630;line-height:1.5}h1{font-size:20px}
.box{border:1px solid #ddd3ec;border-radius:10px;padding:14px 16px;background:#f8f5fc}.row{display:flex;gap:10px;margin-top:18px}
button{flex:1;padding:12px;border-radius:8px;border:1px solid #9e4a9e;font-size:15px;cursor:pointer}.ok{background:#9e4a9e;color:#fff}.no{background:#fff;color:#9e4a9e}
.muted{color:#6e6880;font-size:13px}</style></head><body><h1>${esc(title)}</h1>${body}<p class="muted">Suprema Node · ${esc(verifyState.url ?? "")}</p></body></html>`);
}

async function relayJson(relay: Relay, path: string, init?: { method: string; body: unknown }): Promise<{ status: number; data: any }> {
  const r = await fetch(relay.url + path, {
    method: init?.method ?? "GET",
    headers: { ...relay.headers(), ...(init ? { "Content-Type": "application/json" } : {}) },
    body: init ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = "";
    req.on("data", (c) => { s += c; if (s.length > 2048) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => resolve(s));
    req.on("error", reject);
  });
}

export async function handleVerify(req: http.IncomingMessage, res: http.ServerResponse, relay: Relay): Promise<void> {
  const u = new URL(req.url || "/", "http://local");
  if (u.pathname !== "/verify") return page(res, 404, "Not found", "");
  // Set by tailscale serve for visitors signed in to the tailnet; absent for tagged devices and non-serve callers.
  const login = String(req.headers["tailscale-user-login"] || "");
  if (!login) return page(res, 403, "Open this on your Tailscale network", "<p>Open the link on a device that is signed in to your Tailscale network.</p>");
  if (!verifyState.ownerLogin || login.toLowerCase() !== verifyState.ownerLogin.toLowerCase()) {
    return page(res, 403, "Not your machine", `<p>This machine belongs to another Tailscale user. Sign in to Tailscale as its owner and try again.</p>`);
  }
  const now = Date.now();
  for (const [k, f] of forms) if (f.exp < now) forms.delete(k);

  if (req.method === "GET") {
    const n = u.searchParams.get("n") || "";
    if (!NONCE_RE.test(n)) return page(res, 400, "Link not valid", "<p>Start again from the app.</p>");
    const r = await relayJson(relay, `/v1/tailnet/challenge/${n}`).catch(() => ({ status: 0, data: {} }));
    if (r.status !== 200) return page(res, 410, "Link expired", "<p>This link has expired or was already used. Start again from the app.</p>");
    const token = randomBytes(18).toString("base64url");
    forms.set(n, { token, exp: now + 5 * 60_000 });
    const when = new Date(r.data.createdAt).toLocaleTimeString();
    return page(res, 200, "Allow this device?", `<div class="box"><b>${esc(r.data.deviceName)}</b><br><span class="muted">Address ${esc(r.data.ip || "unknown")} · asked at ${esc(when)}</span></div>
<p>If you approve, this device can send commands to your machines for the time set in Settings &gt; Security. Approve only if you just asked for it.</p>
<form method="post" action="/verify"><input type="hidden" name="n" value="${esc(n)}"><input type="hidden" name="t" value="${esc(token)}">
<div class="row"><button class="no" name="a" value="deny">Deny</button><button class="ok" name="a" value="approve">Approve</button></div></form>`);
  }

  if (req.method === "POST") {
    // Same-origin only: a page elsewhere cannot submit Approve on the owner's behalf.
    const site = req.headers["sec-fetch-site"];
    const origin = req.headers.origin;
    if ((site && site !== "same-origin") || (origin && origin !== verifyState.url)) return page(res, 403, "Refused", "<p>Use the Approve button on this page.</p>");
    const f = new URLSearchParams(await readBody(req).catch(() => ""));
    const n = f.get("n") || "";
    const form = forms.get(n);
    if (!form || form.token !== f.get("t")) return page(res, 410, "Link expired", "<p>Start again from the app.</p>");
    forms.delete(n);
    const approve = f.get("a") === "approve";
    const r = await relayJson(relay, "/v1/tailnet/confirm", { method: "POST", body: { nonce: n, approve, login } }).catch(() => ({ status: 0, data: {} }));
    if (r.status !== 200) return page(res, 410, "Link expired", "<p>This link has expired or was already used. Start again from the app.</p>");
    if (!approve) return page(res, 200, "Denied", "<p>The device was not given access. You can close this tab.</p>");
    const until = r.data.until ? new Date(r.data.until).toLocaleString() : "";
    return page(res, 200, "Approved", `<p>The device can control your machines${until ? ` until ${esc(until)}` : ""}. You can close this tab and go back to the app.</p>`);
  }
  return page(res, 405, "Not allowed", "");
}

async function tailscale(args: string[], timeout = 5000): Promise<string> {
  const { stdout } = await run("tailscale", args, { timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

/** This machine's Tailscale HTTPS name, for `tailscale serve` (W19); null when it has none. */
export const tailnetName: { dnsName: string | null; at: number } = { dnsName: null, at: 0 };

/** Reads the name again at most once a minute. Never throws. */
export async function refreshTailnetName(now = Date.now()): Promise<string | null> {
  if (tailnetName.at && now - tailnetName.at < 60_000) return tailnetName.dnsName;
  tailnetName.at = now;
  try {
    const st = JSON.parse(await tailscale(["status", "--json"]));
    const dns = String(st.Self?.DNSName || "").replace(/\.$/, "");
    tailnetName.dnsName = /^[a-z0-9.-]+\.ts\.net$/i.test(dns) ? dns : null;
  } catch {
    tailnetName.dnsName = null;
  }
  return tailnetName.dnsName;
}

/** Start the local page and publish it on the tailnet. Never throws; the outcome lands in verifyState. */
export async function startTailnetVerify(relay: Relay): Promise<void> {
  if (process.env.SUPREMA_TAILNET_VERIFY === "0") { verifyState.error = "Switched off on this machine (SUPREMA_TAILNET_VERIFY=0)."; return; }
  let dns = "";
  try {
    const st = JSON.parse(await tailscale(["status", "--json"]));
    dns = String(st.Self?.DNSName || "").replace(/\.$/, "");
    verifyState.ownerLogin = st.User?.[String(st.Self?.UserID)]?.LoginName || null;
    if (!dns.endsWith(".ts.net")) { verifyState.error = "This machine has no Tailscale HTTPS name (MagicDNS off, or Headscale)."; return; }
    if (!verifyState.ownerLogin || verifyState.ownerLogin === "tagged-devices") { verifyState.error = "This machine is a tagged Tailscale device; only a personal device can approve."; return; }
  } catch {
    verifyState.error = "Tailscale is not running on this machine."; return;
  }
  const target = `http://127.0.0.1:${LOCAL_PORT}`;
  const server = http.createServer((req, res) => { handleVerify(req, res, relay).catch(() => { if (!res.headersSent) page(res, 500, "Error", "<p>Try again.</p>"); }); });
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(LOCAL_PORT, "127.0.0.1", () => resolve(true));
  });
  if (!listening) { verifyState.error = `Port ${LOCAL_PORT} is in use (set SUPREMA_VERIFY_PORT).`; return; }

  let serve: any = {};
  try { serve = JSON.parse((await tailscale(["serve", "status", "--json"])) || "{}"); } catch { /* none yet */ }
  const ours = (p: number) => serve?.Web?.[`${dns}:${p}`]?.Handlers?.["/"]?.Proxy === target;
  const free = (p: number) => !serve?.TCP?.[String(p)];
  const port = TS_PORTS.find(ours) ?? TS_PORTS.find(free);
  if (!port) { verifyState.error = "Ports 8443 and 10000 are already used by tailscale serve on this machine."; return; }
  if (!ours(port)) {
    try {
      await tailscale(["serve", "--bg", `--https=${port}`, target], 20_000);
    } catch (e: any) {
      const msg = String(e?.stderr || e?.message || "");
      verifyState.error = /operator|access denied|permission/i.test(msg)
        ? "Run once on this machine: sudo tailscale set --operator=$USER, then restart the bridge."
        : /https|cert/i.test(msg) ? "Turn on HTTPS certificates in the Tailscale admin console (DNS page), then restart the bridge."
        : `tailscale serve failed: ${msg.split("\n").find((l) => l.trim()) ?? "unknown error"}`.slice(0, 180);
      return;
    }
  }
  verifyState.url = `https://${dns}:${port}`;
  verifyState.error = null;
  console.log(`  tailnet approve page: ${verifyState.url}/verify`);
}
