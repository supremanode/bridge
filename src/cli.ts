/**
 * v4 H25: the `suprema` CLI of Suprema's own MCP server (`/mcp/suprema`, Block H5).
 *
 * It lives behind the command the bridge installer already writes (`~/.local/bin/suprema` runs
 * `dist/index.js`, with `rotate-key` since T61): one more module there needs less code than a package of
 * its own (no package file, no tsconfig, no second install path).
 *
 *   suprema login [--relay URL] [--scope "runs approvals notify balance"] [--no-browser]
 *   suprema login --token <API token>          (a headless machine)
 *   suprema run <repo> "<task>" [--recipe R] [--effort low|high] [--cap N] [--key KEY] [--no-wait] [--wait SEC]
 *   suprema quote [--recipe R]
 *   suprema ask "<question>" [--details "..."] [--timeout SEC]
 *   suprema notify "<title>" "<body>" [--url https://...]
 *   suprema balance
 *   suprema logout
 *
 * Output is for a person by default, JSON with `--json`. Built on Node's own fetch, node:crypto and
 * node:http: no dependency. The sign-in is kept in the user's config directory, file mode 0600.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";

export const CLI_COMMANDS = ["login", "logout", "run", "quote", "ask", "notify", "balance"] as const;
export const DEFAULT_RELAY = "https://relay.supremanode.com";
export const CLI_CLIENT_ID = "suprema-cli";
export const SCOPES = ["runs", "approvals", "notify", "balance"] as const;
export const RECIPES = ["fix_ci", "review_pr", "write_tests", "update_deps"] as const;
/** What each tool needs (what `tools/list` shows a token, turned into words). */
const TOOL_SCOPE: Record<string, string> = { create_run: "runs", get_run: "runs", request_approval: "approvals", notify: "notify", get_balance: "balance" };
export const LOGIN_WAIT_MS = 5 * 60_000;
export const RUN_POLL_MS = 5_000;
export const RUN_WAIT_SEC = 30 * 60;
const ACTIVE_STATUSES = new Set(["queued", "running", "paused_cap"]);
/** Exit codes: 1 the call failed or was refused, 2 nobody answered in time, 3 sign in first, 4 a scope is missing, 64 wrong command. */
export const EXIT = { failed: 1, timeout: 2, signIn: 3, scope: 4, usage: 64 } as const;

export class CliError extends Error {
  constructor(message: string, public readonly code: number) {
    super(message);
  }
}

// ─── The saved sign-in ───────────────────────────────────────────────────────

export interface CliConfig {
  relay: string;
  kind: "oauth" | "api";
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  refreshExpiresAt?: number;
  scope: string[];
}

export interface TokenSet {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
  refresh_token?: string;
  refresh_token_expires_in?: number;
}

export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || homedir();
  const base = env.XDG_CONFIG_HOME || (platform() === "win32" ? env.APPDATA || join(home, "AppData", "Roaming") : join(home, ".config"));
  return join(base, "suprema");
}

export function configPath(configDir: string = defaultConfigDir()): string {
  return join(configDir, "cli.json");
}

/** Reads the saved sign-in; null when there is none or the file does not parse. */
export function loadConfig(configDir: string = defaultConfigDir()): CliConfig | null {
  try {
    const raw = JSON.parse(readFileSync(configPath(configDir), "utf8")) as Partial<CliConfig>;
    if (typeof raw.relay !== "string" || typeof raw.accessToken !== "string" || !raw.accessToken) return null;
    return {
      relay: raw.relay,
      kind: raw.kind === "api" ? "api" : "oauth",
      accessToken: raw.accessToken,
      scope: Array.isArray(raw.scope) ? raw.scope.filter((s): s is string => typeof s === "string") : [],
      refreshToken: raw.refreshToken,
      expiresAt: raw.expiresAt,
      refreshExpiresAt: raw.refreshExpiresAt,
    };
  } catch {
    return null;
  }
}

export function saveConfig(cfg: CliConfig, configDir: string = defaultConfigDir()): void {
  const file = configPath(configDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // a file that existed keeps its old mode without this
}

export function clearConfig(configDir: string = defaultConfigDir()): void {
  rmSync(configPath(configDir), { force: true });
}

export function configOf(set: TokenSet, relay: string): CliConfig {
  const now = Date.now();
  const cfg: CliConfig = {
    relay,
    kind: "oauth",
    accessToken: set.access_token,
    scope: set.scope ? set.scope.split(/\s+/).filter(Boolean) : [],
    expiresAt: now + Number(set.expires_in) * 1000,
  };
  if (set.refresh_token) {
    cfg.refreshToken = set.refresh_token;
    if (set.refresh_token_expires_in) cfg.refreshExpiresAt = now + Number(set.refresh_token_expires_in) * 1000;
  }
  return cfg;
}

// ─── PKCE and the loopback listener ──────────────────────────────────────────

/** S256 only: the verifier is 43 characters, the challenge the base64url of its SHA-256. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizeUrl(relay: string, redirectUri: string, scope: string[], state: string, challenge: string): string {
  const q = new URLSearchParams({
    client_id: CLI_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scope.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${relay.replace(/\/+$/, "")}/oauth/authorize?${q}`;
}

export interface Loopback {
  /** `http://127.0.0.1:<port>/callback`: the only address the sign-in may come back to. */
  redirectUri: string;
  /** The query of the first request to /callback; it never settles past `waitMs`. */
  wait: (waitMs: number) => Promise<URLSearchParams>;
  close: () => void;
}

/** A short-lived listener on 127.0.0.1 with a random port (the loopback redirect of OAuth 2.1 for native apps). */
export async function loopback(): Promise<Loopback> {
  let settle: ((q: URLSearchParams) => void) | null = null;
  const got = new Promise<URLSearchParams>((done) => { settle = done; });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback" || req.method !== "GET" || (!url.searchParams.has("code") && !url.searchParams.has("error"))) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found.");
      return;
    }
    const failed = url.searchParams.has("error");
    res.writeHead(failed ? 400 : 200, { "content-type": "text/plain; charset=utf-8" });
    res.end(failed ? "The sign-in did not finish. Back to the terminal for the reason." : "Signed in to Suprema. You can close this tab and go back to the terminal.");
    settle?.(url.searchParams);
  });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => done()); });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    wait: (waitMs) =>
      new Promise<URLSearchParams>((resolve, reject) => {
        const timer = setTimeout(() => reject(new CliError(`Nobody answered in ${Math.round(waitMs / 60000)} minutes. Run suprema login again.`, EXIT.failed)), waitMs);
        got.then((q) => { clearTimeout(timer); resolve(q); }, (e) => { clearTimeout(timer); reject(e); });
      }),
    close: () => { server.close(); },
  };
}

/** Opens the browser the way each system does; false when none could be started. */
export async function openBrowser(url: string): Promise<boolean> {
  const [cmd, args] = platform() === "darwin" ? ["open", [url]] : platform() === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((done) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      child.on("error", () => done(false));
      child.on("spawn", () => { child.unref(); done(true); });
    } catch {
      done(false);
    }
  });
}

// ─── Arguments ───────────────────────────────────────────────────────────────

const FLAGS_WITH_VALUE = new Set(["relay", "scope", "token", "recipe", "effort", "cap", "key", "details", "timeout", "url", "wait"]);

export interface Args {
  positional: string[];
  flags: Record<string, string | boolean>;
  json: boolean;
}

export function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const name = a.slice(2);
    if (name === "json" || name === "no-browser" || name === "no-wait") { flags[name] = true; continue; }
    if (!FLAGS_WITH_VALUE.has(name)) throw new CliError(`Unknown option: ${a}`, EXIT.usage);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new CliError(`Option ${a} needs a value.`, EXIT.usage);
    flags[name] = value;
    i++;
  }
  return { positional, flags, json: flags.json === true };
}

export function parseScopeList(raw: string): string[] {
  const list = raw.split(/[\s,]+/).filter(Boolean);
  const unknown = list.filter((s) => !(SCOPES as readonly string[]).includes(s));
  if (unknown.length) throw new CliError(`Unknown scope: ${unknown.join(", ")}. Scopes are any of: ${SCOPES.join(", ")}.`, EXIT.usage);
  return [...new Set(list)];
}

export function relayOf(flags: Record<string, string | boolean>, cfg: CliConfig | null, env: NodeJS.ProcessEnv = process.env): string {
  const chosen = typeof flags.relay === "string" ? flags.relay : env.SUPREMA_RELAY_URL || cfg?.relay || (env.RELAY_URL ? String(env.RELAY_URL) : "") || DEFAULT_RELAY;
  const url = new URL(chosen);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
    throw new CliError("The relay address must be https (http is allowed on this machine only).", EXIT.usage);
  }
  return `${url.protocol}//${url.host}`;
}

// ─── Calls to the relay ──────────────────────────────────────────────────────

export interface CliIo {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => number;
  configDir: string;
  /** The browser; false when none opened. */
  open: (url: string) => Promise<boolean>;
  /** The loopback listener; replaced in tests. */
  listen: () => Promise<Loopback>;
  sleep: (ms: number) => Promise<void>;
}

export function defaultIo(over: Partial<CliIo> = {}): CliIo {
  return {
    fetch: (input, init) => fetch(input, init),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    now: () => Date.now(),
    configDir: defaultConfigDir(),
    open: openBrowser,
    listen: loopback,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    ...over,
  };
}

export interface ToolReply {
  /** The structured content of the result, or the parsed text. */
  value: Record<string, unknown>;
  isError: boolean;
  cost: number | null;
  left: number | null;
}

const REFRESH_AHEAD_MS = 60_000;

export function save(io: CliIo, cfg: CliConfig): CliConfig {
  saveConfig(cfg, io.configDir);
  return cfg;
}

async function tokenRequest(io: CliIo, relay: string, form: Record<string, string>): Promise<TokenSet> {
  const r = await io.fetch(`${relay}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  const data = (await r.json().catch(() => null)) as (Record<string, unknown> & TokenSet) | null;
  if (!r.ok || !data || typeof data.access_token !== "string") {
    const why = data?.error_description ? String(data.error_description) : data?.error ? String(data.error) : `the relay answered ${r.status}`;
    throw new CliError(`Sign-in refused: ${why.replace(/[. ]+$/, "")}.`, data?.error === "invalid_grant" ? EXIT.signIn : EXIT.failed);
  }
  return data;
}

/** Refreshes an OAuth sign-in that is near its end; a sign-in that cannot be refreshed asks for a new one. */
export async function ensureToken(io: CliIo, cfg: CliConfig, force = false): Promise<CliConfig> {
  const live = cfg.expiresAt === undefined || cfg.expiresAt - io.now() > REFRESH_AHEAD_MS;
  if (!force && (live || cfg.kind !== "oauth")) return cfg;
  if (cfg.kind !== "oauth" || !cfg.refreshToken) throw new CliError("Your sign-in ended. Sign in again: suprema login", EXIT.signIn);
  const set = await tokenRequest(io, cfg.relay, { grant_type: "refresh_token", refresh_token: cfg.refreshToken, client_id: CLI_CLIENT_ID });
  return save(io, configOf(set, cfg.relay));
}

async function post(io: CliIo, relay: string, token: string, method: string, params: unknown): Promise<{ status: number; data: any; header: (name: string) => string | null }> {
  const r = await io.fetch(`${relay}/mcp/suprema`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await r.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: r.status, data, header: (name) => r.headers.get(name) };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const numHeader = (h: (name: string) => string | null, name: string): number | null => {
  const raw = h(name);
  return raw !== null && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null;
};

function refuse(status: number, data: any): CliError | null {
  if (status === 401) return new CliError("This sign-in is not accepted. Sign in first: suprema login", EXIT.signIn);
  if (status === 403 && data?.error === "insufficient_scope") {
    return new CliError(`This call needs the ${String(data.scope)} scope. Sign in again and allow it: suprema login --scope ${String(data.scope)}`, EXIT.scope);
  }
  if (status === 403 && data?.error === "feature_disabled") return new CliError(String(data.message || "This is not open for this account yet."), EXIT.failed);
  if (status === 404) return new CliError("This relay has no Suprema MCP server (its suprema_mcp flag is off).", EXIT.failed);
  return null;
}

function replyOf(data: any, header: (name: string) => string | null): ToolReply {
  const result = data?.result ?? {};
  let value: Record<string, unknown> = typeof result.structuredContent === "object" && result.structuredContent ? result.structuredContent : {};
  if (Object.keys(value).length === 0 && typeof result.content?.[0]?.text === "string") {
    try { value = JSON.parse(result.content[0].text); } catch { value = { text: result.content[0].text }; }
  }
  return {
    value,
    isError: result.isError === true,
    cost: num(value.cost_credits) ?? numHeader(header, "x-suprema-cost"),
    left: num(value.credits_left) ?? numHeader(header, "x-suprema-credits-left"),
  };
}

/** One tools/call, with one refresh and retry when an OAuth access token ran out. */
export async function toolCall(io: CliIo, cfg: CliConfig, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  cfg = await ensureToken(io, cfg);
  const first = await post(io, cfg.relay, cfg.accessToken, "tools/call", { name, arguments: args });
  let r = first;
  if (first.status === 401 && cfg.kind === "oauth" && cfg.refreshToken) {
    cfg = await ensureToken(io, cfg, true);
    r = await post(io, cfg.relay, cfg.accessToken, "tools/call", { name, arguments: args });
  }
  const refusal = refuse(r.status, r.data);
  if (refusal) throw refusal;
  if (r.status !== 200 || !r.data?.result) throw new CliError(`The relay answered ${r.status}: ${String(r.data?.error?.message ?? r.data?.message ?? "no answer")}`, EXIT.failed);
  return replyOf(r.data, r.header);
}

function failureText(reply: ToolReply): string {
  const v = reply.value;
  return [v.message ?? v.error ?? "The call failed.", v.fix ? `Fix: ${String(v.fix)}` : ""].filter(Boolean).join(" ");
}

export function costLine(reply: ToolReply): string {
  return `Cost ${fmt(reply.cost ?? 0)} credits, ${fmt(reply.left ?? 0)} left.`;
}

export const fmt = (n: number): string => n.toLocaleString("en-US");

function needConfig(io: CliIo, flags: Record<string, string | boolean>): { cfg: CliConfig; relay: string } {
  const cfg = loadConfig(io.configDir);
  if (!cfg) throw new CliError("Sign in first: suprema login", EXIT.signIn);
  return { cfg, relay: relayOf(flags, cfg) };
}

// ─── Commands ────────────────────────────────────────────────────────────────

async function login(io: CliIo, flags: Record<string, string | boolean>): Promise<number> {
  const relay = relayOf(flags, null);
  if (typeof flags.token === "string") {
    const token = flags.token.trim();
    if (token.length < 20 || token.length > 512) throw new CliError("That does not look like an API token (it starts with sk-sup-).", EXIT.usage);
    const cfg: CliConfig = { relay, kind: "api", accessToken: token, scope: [] };
    const list = await post(io, relay, token, "tools/list", {});
    const refusal = refuse(list.status, list.data);
    if (refusal) throw refusal;
    const tools: string[] = (list.data?.result?.tools ?? []).map((t: { name?: string }) => t?.name).filter((n: unknown): n is string => typeof n === "string");
    const may = [...new Set(tools.filter((t) => t !== "quote_run").map((t) => TOOL_SCOPE[t] ?? t))];
    save(io, { ...cfg, scope: may });
    io.out(`API token saved for ${relay}. It may: ${tools.length ? [...new Set(["quote runs", ...may])].join(", ") : "nothing"}.`);
    return 0;
  }
  const scope = parseScopeList(typeof flags.scope === "string" ? flags.scope : SCOPES.join(" "));
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString("base64url");
  const lb = await io.listen();
  const url = authorizeUrl(relay, lb.redirectUri, scope, state, challenge);
  try {
    const opened = flags["no-browser"] === true ? false : await io.open(url);
    // Notices go to stderr, so stdout holds the result alone (and --json stays one JSON document).
    io.err(opened ? "Opening the browser to sign in to Suprema..." : "Open this page to sign in to Suprema:");
    if (!opened) io.err(`  ${url}`);
    const q = await lb.wait(LOGIN_WAIT_MS);
    if (q.get("state") !== state) throw new CliError("The answer did not come from this sign-in. Run suprema login again.", EXIT.failed);
    if (q.get("error")) throw new CliError(q.get("error") === "access_denied" ? "You said no. Nothing was saved." : `Sign-in failed: ${q.get("error")}${q.get("error_description") ? ` (${q.get("error_description")})` : ""}.`, EXIT.failed);
    const code = q.get("code");
    if (!code) throw new CliError("The sign-in came back without a code. Run suprema login again.", EXIT.failed);
    const set = await tokenRequest(io, relay, { grant_type: "authorization_code", code, redirect_uri: lb.redirectUri, client_id: CLI_CLIENT_ID, code_verifier: verifier });
    const cfg = save(io, configOf(set, relay));
    if (flags.json) io.out(JSON.stringify({ client: CLI_CLIENT_ID, relay, scope: cfg.scope }, null, 2));
    else {
      io.out(`Signed in to ${relay} as ${CLI_CLIENT_ID}. Scopes: ${cfg.scope.join(", ") || "none (quoting a run only)"}.`);
      if (cfg.scope.includes("balance")) await balance(io, flags, cfg);
    }
  } finally {
    lb.close();
  }
  return 0;
}

async function logout(io: CliIo, flags: Record<string, string | boolean>): Promise<number> {
  const cfg = loadConfig(io.configDir);
  if (cfg) {
    const relay = relayOf(flags, cfg);
    // An API token has no family to revoke: it goes from this machine only.
    const token = cfg.kind === "oauth" ? cfg.refreshToken ?? cfg.accessToken : "";
    if (token) await io.fetch(`${relay}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, client_id: CLI_CLIENT_ID, token_type_hint: cfg.refreshToken ? "refresh_token" : "access_token" }).toString() }).catch(() => undefined);
    clearConfig(io.configDir);
  }
  io.out("Signed out. The saved sign-in is gone.");
  return 0;
}

async function balance(io: CliIo, flags: Record<string, string | boolean>, cfg?: CliConfig): Promise<number> {
  const { cfg: saved, relay } = cfg ? { cfg, relay: cfg.relay } : needConfig(io, flags);
  const reply = await toolCall(io, saved, "get_balance", {});
  if (reply.isError) throw new CliError(failureText(reply), EXIT.failed);
  if (flags.json) io.out(JSON.stringify(reply.value, null, 2));
  else io.out(`${fmt(Number(reply.value.balance))} credits left on the ${String(reply.value.plan)} plan (${fmtUsd(Number(reply.value.usdValue))}).`);
  return 0;
}

/** A credit is a tenth of a cent: three decimals when they matter, none when they are zero. */
const fmtUsd = (usd: number): string => `$${usd.toFixed(3).replace(/0$/, "")}`;

function recipeOf(flags: Record<string, string | boolean>): string | undefined {
  const r = typeof flags.recipe === "string" ? flags.recipe : undefined;
  if (r !== undefined && !(RECIPES as readonly string[]).includes(r)) throw new CliError(`Unknown recipe: ${r}. Recipes are any of: ${RECIPES.join(", ")}.`, EXIT.usage);
  return r;
}

async function quote(io: CliIo, flags: Record<string, string | boolean>): Promise<number> {
  const { cfg, relay } = needConfig(io, flags);
  const reply = await toolCall(io, { ...cfg, relay }, "quote_run", { ...(recipeOf(flags) ? { recipe: recipeOf(flags) } : {}) });
  if (reply.isError) throw new CliError(failureText(reply), EXIT.failed);
  if (flags.json) io.out(JSON.stringify(reply.value, null, 2));
  else {
    const v = reply.value;
    io.out(`A ${String(v.recipe)} run is estimated at ${fmt(Number(v.quote))} credits (cap ${fmt(Number(v.cap))}, min ${fmt(Number(v.min))}, max ${fmt(Number(v.max))}).`);
    if (reply.left !== null) io.out(costLine(reply));
  }
  return 0;
}

function runInput(positional: string[], flags: Record<string, string | boolean>): Record<string, unknown> {
  const [repo, prompt] = positional;
  if (!repo || !prompt) throw new CliError('Usage: suprema run <owner/repo> "<task>"', EXIT.usage);
  const input: Record<string, unknown> = { repo, prompt };
  const recipe = recipeOf(flags);
  if (recipe) input.recipe = recipe;
  const effort = typeof flags.effort === "string" ? flags.effort : undefined;
  if (effort !== undefined) {
    if (effort !== "low" && effort !== "high") throw new CliError("--effort is low or high.", EXIT.usage);
    input.effort = effort;
  }
  const cap = typeof flags.cap === "string" ? Number(flags.cap) : NaN;
  if (flags.cap !== undefined) {
    if (!Number.isInteger(cap) || cap < 1) throw new CliError("--cap is a whole number of credits.", EXIT.usage);
    input.cap = cap;
  }
  if (typeof flags.key === "string") {
    const key = flags.key.trim();
    if (key.length < 1 || key.length > 200) throw new CliError("--key is 1 to 200 characters.", EXIT.usage);
    input.idempotencyKey = key;
  }
  return input;
}

function runLine(run: Record<string, unknown>): string {
  const parts = [`${String(run.id)}: ${String(run.status)}`, `${fmt(Number(run.chargedCredits ?? 0))} credits charged`];
  if (run.prUrl) parts.push(`pull request ${String(run.prUrl)}`);
  if (run.error) parts.push(`failed: ${String(run.error)}${run.fix ? ` (fix: ${String(run.fix)})` : ""}`);
  return parts.join(", ");
}

async function run(io: CliIo, flags: Record<string, string | boolean>, positional: string[]): Promise<number> {
  const { cfg, relay } = needConfig(io, flags);
  const started = await toolCall(io, { ...cfg, relay }, "create_run", runInput(positional, flags));
  if (started.isError) throw new CliError(failureText(started), EXIT.failed);
  const first = started.value.run as Record<string, unknown>;
  if (flags["no-wait"] === true) {
    if (flags.json) io.out(JSON.stringify(first, null, 2));
    else io.out(`Started ${runLine(first)}.`);
    return 0;
  }
  const waitMs = (typeof flags.wait === "string" ? Number(flags.wait) : RUN_WAIT_SEC) * 1000;
  if (!Number.isFinite(waitMs) || waitMs < 1) throw new CliError("--wait is a number of seconds.", EXIT.usage);
  const end = io.now() + waitMs;
  let last: Record<string, unknown> = first;
  let lastCost: ToolReply = started;
  const asked: string[] = [];
  while (ACTIVE_STATUSES.has(String(last.status)) && io.now() < end) {
    await io.sleep(RUN_POLL_MS);
    const reply = await toolCall(io, cfg, "get_run", { id: last.id });
    if (reply.isError) throw new CliError(failureText(reply), EXIT.failed);
    last = reply.value.run as Record<string, unknown>;
    lastCost = reply;
    // A question of the run is answered from the Suprema app (the inbox); it is said once, as text.
    const approvals = (reply.value.approvals ?? []) as { id: string; question: string }[];
    for (const a of approvals) {
      if (asked.includes(a.id)) continue;
      asked.push(a.id);
      if (!flags.json) io.out(`The run asks: ${a.question} (answer it from the Suprema app, in your inbox)`);
    }
  }
  if (flags.json) io.out(JSON.stringify(last, null, 2));
  else {
    io.out(`${ACTIVE_STATUSES.has(String(last.status)) ? "Still going, check later: " : "Finished: "}${runLine(last)}.`);
    if (lastCost.cost !== null) io.out(costLine(lastCost));
  }
  return 0;
}

async function ask(io: CliIo, flags: Record<string, string | boolean>, positional: string[]): Promise<number> {
  const { cfg, relay } = needConfig(io, flags);
  const question = positional[0];
  if (!question) throw new CliError('Usage: suprema ask "<question>"', EXIT.usage);
  const details = typeof flags.details === "string" ? flags.details : undefined;
  let timeoutSec = typeof flags.timeout === "string" ? Number(flags.timeout) : 120;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 600) throw new CliError("--timeout is 10 to 600 seconds.", EXIT.usage);
  const reply = await toolCall(io, { ...cfg, relay }, "request_approval", { question, ...(details ? { details } : {}), timeoutSec });
  if (reply.isError) throw new CliError(failureText(reply), EXIT.failed);
  const decision = String(reply.value.decision);
  if (flags.json) io.out(JSON.stringify(reply.value, null, 2));
  else io.out(decision === "approved" ? "Approved." : decision === "denied" ? `Denied. ${String(reply.value.fix ?? "")}`.trim() : `Nobody answered in ${timeoutSec} seconds. ${String(reply.value.fix ?? "")}`.trim());
  return decision === "approved" ? 0 : decision === "denied" ? EXIT.failed : EXIT.timeout;
}

async function notify(io: CliIo, flags: Record<string, string | boolean>, positional: string[]): Promise<number> {
  const { cfg, relay } = needConfig(io, flags);
  const [title, body] = positional;
  if (!title || !body) throw new CliError('Usage: suprema notify "<title>" "<body>"', EXIT.usage);
  const reply = await toolCall(io, { ...cfg, relay }, "notify", { title, body, ...(typeof flags.url === "string" ? { url: flags.url } : {}) });
  if (reply.isError) throw new CliError(failureText(reply), EXIT.failed);
  if (flags.json) io.out(JSON.stringify(reply.value, null, 2));
  else {
    io.out("Sent.");
    if (reply.cost !== null) io.out(costLine(reply));
  }
  return 0;
}

export function usage(): string {
  return [
    "suprema, the command line of Suprema's MCP server",
    "",
    "Usage:",
    '  suprema login [--relay URL] [--scope "runs approvals notify balance"] [--no-browser]',
    "  suprema login --token <API token>            (a headless machine)",
    '  suprema run <owner/repo> "<task>" [--recipe R] [--effort low|high] [--cap N] [--key KEY] [--no-wait] [--wait SEC]',
    "  suprema quote [--recipe R]",
    '  suprema ask "<question>" [--details "..."] [--timeout SEC]',
    '  suprema notify "<title>" "<body>" [--url https://...]',
    "  suprema balance",
    "  suprema logout",
    "",
    "Every command takes --json for JSON. Recipes: fix_ci, review_pr, write_tests, update_deps.",
  ].join("\n");
}

/** The entry point behind `suprema <command>`: returns the exit code. */
export async function cliMain(argv: string[], io: CliIo = defaultIo()): Promise<number> {
  try {
    const [command, ...rest] = argv;
    if (command === "help" || command === undefined) {
      io.out(usage());
      return command === undefined ? EXIT.usage : 0;
    }
    if (!(CLI_COMMANDS as readonly string[]).includes(command)) throw new CliError(`Unknown command: ${command}.\n\n${usage()}`, EXIT.usage);
    const { positional, flags, json } = parseArgs(rest);
    const f = { ...flags, json };
    switch (command) {
      case "login": return await login(io, f);
      case "logout": return await logout(io, f);
      case "balance": return await balance(io, f);
      case "quote": return await quote(io, f);
      case "run": return await run(io, f, positional);
      case "ask": return await ask(io, f, positional);
      case "notify": return await notify(io, f, positional);
    }
    return EXIT.usage;
  } catch (e) {
    if (e instanceof CliError) {
      io.err(e.message);
      return e.code;
    }
    io.err(`suprema: ${e instanceof Error ? e.message : String(e)}`);
    return EXIT.failed;
  }
}
