/**
 * v4 H25: the `suprema` CLI of Suprema's MCP server, tested against a small relay stand-in on this machine.
 * The sign-in goes through the real loopback listener (a fake browser follows the redirect); no request leaves.
 */
import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_CLIENT_ID,
  CLI_COMMANDS,
  CliError,
  EXIT,
  cliMain,
  configOf,
  configPath,
  defaultConfigDir,
  loadConfig,
  loopback,
  parseArgs,
  parseScopeList,
  pkcePair,
  relayOf,
  saveConfig,
  type CliConfig,
  type CliIo,
  type TokenSet,
  authorizeUrl,
} from "../cli.js";

const h = {
  authorize: null as URLSearchParams | null,
  tokenForms: [] as URLSearchParams[],
  calls: [] as { jsonrpc: string; id: number; method: string; params: Record<string, unknown> }[],
  bearers: [] as (string | null)[],
  revokes: [] as URLSearchParams[],
  deny: false,
  wrongState: false,
  refreshFails: false,
  accept: "acc_1",
  toolStatus: 200,
  toolBody: null as Record<string, unknown> | null,
  out: [] as string[],
  errs: [] as string[],
  seen: 0,
};

type Tool = { status?: number; body: unknown; headers?: Record<string, string> };

function answer(name: string, args: Record<string, unknown>): Tool {
  const cost = { cost_credits: 0, credits_left: 1234 };
  const result = (structuredContent: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent, isError: false } } });
  switch (name) {
    case "tools/list":
      return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { tools: ["quote_run", "create_run", "get_run", "get_balance"].map((n) => ({ name: n, inputSchema: { type: "object" } })) } } };
    case "get_balance":
      return result({ balance: 1234, plan: "pro", usdValue: 1.234, ...cost });
    case "quote_run":
      return result({ recipe: args.recipe ?? "review_pr", quote: 120, cap: 360, min: 120, max: 1200, ...cost });
    case "request_approval":
      return result({ decision: args.question === "May I?" ? "approved" : args.question === "Later?" ? "timeout" : "denied", ...(args.question === "May I?" ? {} : { fix: "The user said no. Do not do it." }) });
    case "notify":
      return result({ sent: true, client: CLI_CLIENT_ID, ...cost });
    case "create_run":
      return result({ run: { id: "run_1", status: "queued", repo: args.repo, quoteCredits: 120, capCredits: 360, chargedCredits: 0 }, ...cost });
    case "get_run": {
      h.seen += 1;
      const run = h.seen === 1 ? { id: "run_1", status: "running", chargedCredits: 3 } : { id: "run_1", status: "done", chargedCredits: 12, prUrl: "https://github.com/octo/widget/pull/7" };
      // Like the relay: the run, its open questions, and what it cost so far (also in the headers).
      const value = { run, approvals: h.seen === 1 ? [{ id: "ap_1", question: "Drop the index?" }] : [], cost_credits: run.chargedCredits, credits_left: 1234 - run.chargedCredits };
      return { status: 200, headers: { "x-suprema-cost": String(run.chargedCredits), "x-suprema-credits-left": String(1234 - run.chargedCredits) }, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: false } } };
    }
    default:
      return { status: 404, body: { error: "not_found" } };
  }
}

let server: Server;
let base = "";

async function bodyOf(req: import("node:http").IncomingMessage): Promise<string> {
  let data = "";
  for await (const chunk of req) data += String(chunk);
  return data;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/oauth/authorize" && req.method === "GET") {
      h.authorize = url.searchParams;
      const back = `${url.searchParams.get("redirect_uri")}?${h.deny ? "error=access_denied" : "code=code_1"}&state=${h.wrongState ? "another" : url.searchParams.get("state")}`;
      res.writeHead(302, { location: back });
      res.end();
      return;
    }
    if (url.pathname === "/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams(await bodyOf(req));
      h.tokenForms.push(form);
      if (form.get("grant_type") === "refresh_token" && h.refreshFails) return send(400, { error: "invalid_grant", error_description: "The refresh token is invalid or expired." });
      const n = form.get("grant_type") === "refresh_token" ? 2 : 1;
      const set: TokenSet = { access_token: `acc_${n}`, token_type: "Bearer", expires_in: 3600, scope: form.get("grant_type") === "refresh_token" ? "runs balance" : h.authorize?.get("scope") ?? "", refresh_token: `ref_${n}`, refresh_token_expires_in: 2592000 };
      return send(200, set, { "cache-control": "no-store" });
    }
    if (url.pathname === "/oauth/revoke" && req.method === "POST") {
      h.revokes.push(new URLSearchParams(await bodyOf(req)));
      return send(200, { ok: true });
    }
    if (url.pathname === "/mcp/suprema" && req.method === "POST") {
      h.bearers.push(req.headers.authorization ?? null);
      if (req.headers.authorization !== `Bearer ${h.accept}`) return send(401, { error: "unauthorized", message: "Sign in to Suprema to use this server." }, { "www-authenticate": 'Bearer realm="suprema"' });
      const rpc = JSON.parse(await bodyOf(req)) as (typeof h.calls)[number];
      h.calls.push(rpc);
      const name = String(rpc.params.name ?? "");
      if (h.toolBody) return send(h.toolStatus, h.toolBody);
      const tool = rpc.method === "tools/list" ? answer("tools/list", {}) : answer(name, (rpc.params.arguments ?? {}) as Record<string, unknown>);
      return send(tool.status ?? 200, tool.body, tool.headers ?? {});
    }
    send(404, { error: "not_found" });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

let dir = "";

beforeEach(() => {
  h.authorize = null;
  h.tokenForms = [];
  h.calls = [];
  h.bearers = [];
  h.revokes = [];
  h.deny = h.wrongState = h.refreshFails = false;
  h.accept = "acc_1";
  h.toolStatus = 200;
  h.toolBody = null;
  h.out = [];
  h.errs = [];
  h.seen = 0;
  dir = mkdtempSync(join(tmpdir(), "cli-"));
});

/** The CLI wired to the stand-in; `browser` plays the user who follows the redirect. */
function io(over: Partial<CliIo> = {}): CliIo {
  return {
    fetch: (input, init) => fetch(input, init),
    out: (line) => { h.out.push(line); },
    err: (line) => { h.errs.push(line); },
    now: () => Date.now(),
    configDir: dir,
    open: async (url) => {
      const first = await fetch(url, { redirect: "manual" });
      const location = first.headers.get("location");
      if (!location) return false;
      await fetch(location);
      return true;
    },
    listen: loopback,
    sleep: async () => {},
    ...over,
  };
}

async function signedIn(kind: "oauth" | "api" = "oauth"): Promise<CliConfig> {
  const cfg: CliConfig = kind === "oauth"
    ? { relay: base, kind, accessToken: "acc_1", refreshToken: "ref_1", expiresAt: Date.now() + 3_600_000, scope: ["runs", "approvals", "notify", "balance"] }
    : { relay: base, kind, accessToken: "sk-sup-" + "a".repeat(48), scope: ["runs", "balance"] };
  saveConfig(cfg, dir);
  if (kind === "api") h.accept = cfg.accessToken;
  return cfg;
}

const main = (argv: string[], over: Partial<CliIo> = {}) => cliMain(argv, io(over));
/** What the browser does: loads the authorize address, then goes where the relay sends it. */
async function follow(url: string): Promise<void> {
  const first = await fetch(url, { redirect: "manual" });
  const location = first.headers.get("location");
  if (!location) throw new Error("the stand-in did not redirect");
  await fetch(location);
}
const NO_MARKS = /—|·/;

describe("arguments", () => {
  it("splits positionals, options with a value and switches", () => {
    const a = parseArgs(["octo/widget", "Add a README", "--recipe", "review_pr", "--json", "--no-wait", "--cap", "500"]);
    expect(a.positional).toEqual(["octo/widget", "Add a README"]);
    expect(a.flags).toEqual({ recipe: "review_pr", json: true, "no-wait": true, cap: "500" });
    expect(parseArgs([]).positional).toEqual([]);
  });

  it("refuses an unknown option, and an option without its value", () => {
    expect(() => parseArgs(["--recipe"])).toThrow(CliError);
    try { parseArgs(["--nope", "x"]); throw new Error("should have thrown"); } catch (e) { expect((e as CliError).code).toBe(EXIT.usage); expect((e as CliError).message).toBe("Unknown option: --nope"); }
    try { parseArgs(["--cap", "--json"]); throw new Error("should have thrown"); } catch (e) { expect((e as CliError).message).toBe("Option --cap needs a value."); }
  });

  it("reads the scope list, and names an unknown scope", () => {
    expect(parseScopeList("runs approvals notify balance")).toEqual(["runs", "approvals", "notify", "balance"]);
    expect(parseScopeList("runs, runs balance")).toEqual(["runs", "balance"]);
    try { parseScopeList("runs admin"); throw new Error("should have thrown"); } catch (e) { expect((e as CliError).code).toBe(EXIT.usage); expect((e as CliError).message).toContain("Unknown scope: admin"); }
  });

  it("picks the relay: the option, then the env, then the saved one, then the bridge's, then the public one", () => {
    expect(relayOf({ relay: "https://relay.example/" }, null, {})).toBe("https://relay.example");
    expect(relayOf({}, null, { SUPREMA_RELAY_URL: "https://env.example" })).toBe("https://env.example");
    expect(relayOf({}, { relay: "https://saved.example", kind: "oauth", accessToken: "x", scope: [] }, {})).toBe("https://saved.example");
    expect(relayOf({}, null, { RELAY_URL: "http://localhost:4000" })).toBe("http://localhost:4000");
    expect(relayOf({}, null, {})).toBe("https://relay.supremanode.com");
    expect(relayOf({ relay: "http://127.0.0.1:4000" }, null, {})).toBe("http://127.0.0.1:4000");
    try { relayOf({ relay: "http://relay.example" }, null, {}); throw new Error("should have thrown"); } catch (e) { expect((e as CliError).code).toBe(EXIT.usage); }
  });
});

describe("the sign-in record", () => {
  it("lives in the user's config directory, mode 0600, and reads back", () => {
    const cfg = configOf({ access_token: "acc_1", token_type: "Bearer", expires_in: 3600, scope: "runs  balance", refresh_token: "ref_1", refresh_token_expires_in: 2592000 }, "https://relay.example");
    expect(cfg).toMatchObject({ relay: "https://relay.example", kind: "oauth", accessToken: "acc_1", refreshToken: "ref_1", scope: ["runs", "balance"] });
    expect(cfg.expiresAt! - Date.now()).toBeGreaterThan(3_500_000);
    expect(cfg.refreshExpiresAt! - Date.now()).toBeGreaterThan(2_590_000_000);
    saveConfig(cfg, dir);
    expect(statSync(configPath(dir)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(loadConfig(dir)).toEqual(cfg);
    expect(configPath(join("x", "y"))).toBe(join("x", "y", "cli.json"));
    expect(defaultConfigDir({ XDG_CONFIG_HOME: "/xdg" })).toBe(join("/xdg", "suprema"));
    expect(defaultConfigDir({ HOME: "/home/u" })).toBe(join("/home/u", ".config", "suprema"));
  });

  it("is null without a file, or with a file that does not parse, and a file that existed becomes 0600", () => {
    expect(loadConfig(dir)).toBeNull();
    saveConfig({ relay: base, kind: "api", accessToken: "sk", scope: [] }, dir);
    const file = configPath(dir);
    rmSync(file);
    writeFileSync(file, "{not json", { mode: 0o644 });
    expect(loadConfig(dir)).toBeNull();
    saveConfig({ relay: base, kind: "api", accessToken: "sk-sup-1", scope: [] }, dir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadConfig(dir)).toMatchObject({ kind: "api", accessToken: "sk-sup-1", scope: [] });
  });
});

describe("PKCE and the loopback redirect", () => {
  it("makes a verifier of 43 characters and the S256 challenge of it", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(pkcePair().verifier).not.toBe(verifier);
  });

  it("builds the authorize address with the loopback redirect, the state and S256", () => {
    const url = new URL(authorizeUrl("https://relay.example/", "http://127.0.0.1:51337/callback", ["runs", "balance"], "st_1", "ch_1"));
    expect(`${url.origin}${url.pathname}`).toBe("https://relay.example/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "suprema-cli",
      redirect_uri: "http://127.0.0.1:51337/callback",
      response_type: "code",
      scope: "runs balance",
      state: "st_1",
      code_challenge: "ch_1",
      code_challenge_method: "S256",
    });
  });

  it("listens on 127.0.0.1 with a random port, answers /callback once and nothing else", async () => {
    const lb = await loopback();
    expect(lb.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/callback$/);
    const waiting = lb.wait(5_000);
    expect((await fetch(`${lb.redirectUri.replace("/callback", "/other")}?x=1`)).status).toBe(404);
    expect((await fetch(lb.redirectUri)).status).toBe(404); // nothing to carry back: not an answer
    const page = await fetch(`${lb.redirectUri}?code=abc&state=xyz`);
    expect(await page.text()).toContain("Signed in to Suprema.");
    expect(Object.fromEntries(await waiting)).toEqual({ code: "abc", state: "xyz" });
    const refused = await fetch(`${lb.redirectUri}?error=access_denied`);
    expect(refused.status).toBe(400);
    lb.close();
    const second = await loopback();
    expect(second.redirectUri).not.toBe(lb.redirectUri);
    await expect(second.wait(20)).rejects.toThrow("Nobody answered in 0 minutes. Run suprema login again.");
    second.close();
  });
});

describe("suprema login", () => {
  it("signs in with the authorization code and PKCE over the loopback redirect, and saves the tokens", async () => {
    expect(await main(["login", "--relay", base])).toBe(0);
    const a = h.authorize!;
    expect(a.get("client_id")).toBe("suprema-cli");
    expect(a.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(a.get("code_challenge_method")).toBe("S256");
    expect(a.get("scope")).toBe("runs approvals notify balance");
    expect(a.get("state")).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(h.tokenForms).toHaveLength(1);
    const form = h.tokenForms[0]!;
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: "authorization_code", code: "code_1", client_id: "suprema-cli", redirect_uri: a.get("redirect_uri") });
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(a.get("code_challenge"));
    expect(loadConfig(dir)).toMatchObject({ relay: base, kind: "oauth", accessToken: "acc_1", refreshToken: "ref_1", scope: ["runs", "approvals", "notify", "balance"] });
    expect(h.out).toEqual(["Signed in to " + base + " as suprema-cli. Scopes: runs, approvals, notify, balance.", "1,234 credits left on the pro plan ($1.234)."]);
    expect(h.errs).toEqual(["Opening the browser to sign in to Suprema..."]);
    expect(h.bearers).toEqual(["Bearer acc_1"]);
  });

  it("prints the page to open when no browser opened, and --json prints the sign-in only", async () => {
    let page = "";
    const pending = main(["login", "--relay", base], { open: async (url) => { page = url; return false; } });
    await vi.waitFor(() => { if (!page) throw new Error("the page address was not printed yet"); });
    await follow(page);
    expect(await pending).toBe(0);
    expect(h.out).toEqual(["Signed in to " + base + " as suprema-cli. Scopes: runs, approvals, notify, balance.", "1,234 credits left on the pro plan ($1.234)."]);
    expect(h.errs).toEqual(["Open this page to sign in to Suprema:", `  ${page}`]);
    expect(page).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?client_id=suprema-cli/);
    expect(await main(["login", "--relay", base, "--json", "--scope", "runs"], { open: async (url) => { await fetch(url, { redirect: "manual" }).then((r) => fetch(r.headers.get("location")!)); return true; } })).toBe(0);
    // --json prints the sign-in alone: one line after the two lines above, and it parses.
    expect(h.out).toHaveLength(3);
    expect(JSON.parse(h.out[2]!)).toEqual({ client: "suprema-cli", relay: base, scope: ["runs"] });
  });

  it("saves nothing when the user says no, or when the answer is not this request's", async () => {
    h.deny = true;
    expect(await main(["login", "--relay", base])).toBe(1);
    expect(h.errs).toEqual(["Opening the browser to sign in to Suprema...", "You said no. Nothing was saved."]);
    expect(existsSync(configPath(dir))).toBe(false);
    h.deny = false;
    h.wrongState = true;
    expect(await main(["login", "--relay", base])).toBe(1);
    expect(h.errs.slice(2)).toEqual(["Opening the browser to sign in to Suprema...", "The answer did not come from this sign-in. Run suprema login again."]);
    expect(h.tokenForms).toHaveLength(0);
    expect(existsSync(configPath(dir))).toBe(false);
  });

  it("stops by itself when nobody answers", async () => {
    const code = await main(["login", "--relay", base], { open: async () => false, listen: async () => ({ redirectUri: "http://127.0.0.1:41000/callback", wait: () => Promise.reject(new CliError("Nobody answered in 5 minutes. Run suprema login again.", EXIT.failed)), close: () => {} }) });
    expect(code).toBe(1);
    expect(h.errs.at(-1)).toBe("Nobody answered in 5 minutes. Run suprema login again.");
    expect(existsSync(configPath(dir))).toBe(false);
  });

  it("--token saves an API token after the relay accepted it, and refuses one the relay does not know", async () => {
    h.accept = "sk-sup-" + "b".repeat(48);
    expect(await main(["login", "--relay", base, "--token", h.accept])).toBe(0);
    expect(h.out).toEqual([`API token saved for ${base}. It may: quote runs, runs, balance.`]);
    expect(loadConfig(dir)).toMatchObject({ kind: "api", accessToken: h.accept, scope: ["runs", "balance"] });
    rmSync(configPath(dir));
    h.accept = "acc_1";
    expect(await main(["login", "--relay", base, "--token", "sk-sup-" + "c".repeat(48)])).toBe(EXIT.signIn);
    expect(h.errs[0]).toContain("Sign in first: suprema login");
    expect(existsSync(configPath(dir))).toBe(false);
    expect(await main(["login", "--relay", base, "--token", "short"])).toBe(EXIT.usage);
  });
});

describe("the commands over the MCP server", () => {
  it("balance", async () => {
    await signedIn();
    expect(await main(["balance"])).toBe(0);
    expect(h.out).toEqual(["1,234 credits left on the pro plan ($1.234)."]);
    expect(h.calls[0]).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "get_balance", arguments: {} } });
    expect(h.bearers).toEqual(["Bearer acc_1"]);
    expect(await main(["balance", "--json"])).toBe(0);
    expect(JSON.parse(h.out[1]!)).toEqual({ balance: 1234, plan: "pro", usdValue: 1.234, cost_credits: 0, credits_left: 1234 });
  });

  it("balance without a sign-in says so", async () => {
    expect(await main(["balance"])).toBe(EXIT.signIn);
    expect(h.errs).toEqual(["Sign in first: suprema login"]);
    expect(h.calls).toHaveLength(0);
  });

  it("quote", async () => {
    await signedIn();
    expect(await main(["quote", "--recipe", "review_pr"])).toBe(0);
    expect(h.out).toEqual(["A review_pr run is estimated at 120 credits (cap 360, min 120, max 1,200).", "Cost 0 credits, 1,234 left."]);
    expect(h.calls[0]!.params).toEqual({ name: "quote_run", arguments: { recipe: "review_pr" } });
    expect(await main(["quote", "--recipe", "nope"])).toBe(EXIT.usage);
    expect(h.calls).toHaveLength(1);
  });

  it("ask: the decision and its fix, as text; denied and timeout have their own exit codes", async () => {
    await signedIn();
    expect(await main(["ask", "May I?", "--details", "It rewrites the lock file.", "--timeout", "60"])).toBe(0);
    expect(h.out).toEqual(["Approved."]);
    expect(h.calls[0]!.params).toEqual({ name: "request_approval", arguments: { question: "May I?", details: "It rewrites the lock file.", timeoutSec: 60 } });
    expect(await main(["ask", "Drop the table?"])).toBe(EXIT.failed);
    expect(h.out[1]).toBe("Denied. The user said no. Do not do it.");
    expect(await main(["ask", "Later?"])).toBe(EXIT.timeout);
    expect(h.out[2]).toBe("Nobody answered in 120 seconds. The user said no. Do not do it.");
    expect(await main(["ask", "Later?", "--json"])).toBe(EXIT.timeout);
    expect(JSON.parse(h.out[3]!)).toMatchObject({ decision: "timeout" });
    expect(await main(["ask", "May I?", "--timeout", "5"])).toBe(EXIT.usage);
    expect(await main(["ask", "--timeout", "300"])).toBe(EXIT.usage);
  });

  it("notify", async () => {
    await signedIn();
    expect(await main(["notify", "Build done", "The tests pass on main.", "--url", "https://app.example.test/app/runs/run_1"])).toBe(0);
    expect(h.out).toEqual(["Sent.", "Cost 0 credits, 1,234 left."]);
    expect(h.calls[0]!.params).toEqual({ name: "notify", arguments: { title: "Build done", body: "The tests pass on main.", url: "https://app.example.test/app/runs/run_1" } });
    expect(await main(["notify", "Only a title"])).toBe(EXIT.usage);
    expect(h.calls).toHaveLength(1);
  });

  it("run starts a run, says what it asks, waits for the end and prints the result", async () => {
    await signedIn();
    const code0 = await main(["run", "octo/widget", "Add a README", "--recipe", "write_tests", "--effort", "low", "--cap", "500", "--key", "job-7"]);
    expect(code0).toBe(0);
    expect(h.calls[0]!.params).toEqual({ name: "create_run", arguments: { repo: "octo/widget", prompt: "Add a README", recipe: "write_tests", effort: "low", cap: 500, idempotencyKey: "job-7" } });
    expect(h.calls[1]!.params).toEqual({ name: "get_run", arguments: { id: "run_1" } });
    expect(h.out).toEqual([
      "The run asks: Drop the index? (answer it from the Suprema app, in your inbox)",
      "Finished: run_1: done, 12 credits charged, pull request https://github.com/octo/widget/pull/7.",
      "Cost 12 credits, 1,222 left.",
    ]);
    expect(h.bearers.every((b) => b === "Bearer acc_1")).toBe(true);
  });

  it("run --no-wait and run --json answer with the run alone; a refused start says why", async () => {
    await signedIn();
    expect(await main(["run", "octo/widget", "Add a README", "--no-wait"])).toBe(0);
    expect(h.out).toEqual(["Started run_1: queued, 0 credits charged."]);
    expect(h.calls).toHaveLength(1);
    expect(await main(["run", "octo/widget", "Add a README", "--no-wait", "--json"])).toBe(0);
    expect(JSON.parse(h.out[1]!)).toMatchObject({ id: "run_1", status: "queued" });
    h.toolBody = { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: { error: "invalid_run_cap", fix: "Choose a cap of at least the quote." }, isError: true } };
    expect(await main(["run", "octo/widget", "Add a README", "--no-wait"])).toBe(EXIT.failed);
    expect(h.errs[0]).toBe("invalid_run_cap Fix: Choose a cap of at least the quote.");
    h.toolBody = null;
    expect(await main(["run", "octo/widget"])).toBe(EXIT.usage);
    expect(await main(["run", "octo/widget", "x", "--cap", "2.5"])).toBe(EXIT.usage);
    expect(await main(["run", "octo/widget", "x", "--effort", "medium"])).toBe(EXIT.usage);
  });

  it("keeps waiting when the run is still going at the end of the wait", async () => {
    await signedIn();
    expect(await main(["run", "octo/widget", "Add a README", "--wait", "0.001"])).toBe(0);
    expect(h.out.some((l) => l.startsWith("Still going, check later: run_1: running"))).toBe(true);
    expect(await main(["run", "octo/widget", "x", "--wait", "abc"])).toBe(EXIT.usage);
  });
});

describe("tokens", () => {
  it("refreshes a sign-in near its end, and the next call carries the new token", async () => {
    const cfg = await signedIn();
    cfg.expiresAt = Date.now() + 1000;
    saveConfig(cfg, dir);
    h.accept = "acc_2";
    expect(await main(["balance"])).toBe(0);
    expect(h.tokenForms).toHaveLength(1);
    expect(Object.fromEntries(h.tokenForms[0]!)).toEqual({ grant_type: "refresh_token", refresh_token: "ref_1", client_id: "suprema-cli" });
    expect(loadConfig(dir)).toMatchObject({ accessToken: "acc_2", refreshToken: "ref_2" });
    expect(h.bearers).toEqual(["Bearer acc_2"]);
  });

  it("refreshes once and retries when an access token ran out", async () => {
    await signedIn();
    h.accept = "acc_2";
    expect(await main(["balance"])).toBe(0);
    expect(h.bearers).toEqual(["Bearer acc_1", "Bearer acc_2"]);
    expect(h.tokenForms).toHaveLength(1);
  });

  it("asks for a new sign-in when the refresh token is dead, and never prints a token", async () => {
    const cfg = await signedIn();
    cfg.expiresAt = Date.now() - 1000;
    saveConfig(cfg, dir);
    h.refreshFails = true;
    expect(await main(["balance"])).toBe(EXIT.signIn);
    expect(h.errs).toEqual(["Sign-in refused: The refresh token is invalid or expired."]);
    expect(h.calls).toHaveLength(0);
    h.refreshFails = false;
    h.accept = "nobody";
    expect(await main(["balance"])).toBe(EXIT.signIn);
    expect(h.errs[1]).toBe("This sign-in is not accepted. Sign in first: suprema login");
    expect(JSON.stringify([h.out, h.errs])).not.toMatch(/acc_1|ref_1/);
  });

  it("an API token is used as it is, never refreshed", async () => {
    await signedIn("api");
    expect(await main(["balance"])).toBe(0);
    expect(h.tokenForms).toHaveLength(0);
    expect(h.bearers).toEqual(["Bearer sk-sup-" + "a".repeat(48)]);
    h.accept = "acc_1";
    expect(await main(["balance"])).toBe(EXIT.signIn);
    expect(h.tokenForms).toHaveLength(0);
  });

  it("logout revokes the sign-in and removes the file; with an API token it only removes it", async () => {
    await signedIn();
    expect(await main(["logout"])).toBe(0);
    expect(h.revokes).toHaveLength(1);
    expect(Object.fromEntries(h.revokes[0]!)).toEqual({ token: "ref_1", client_id: "suprema-cli", token_type_hint: "refresh_token" });
    expect(existsSync(configPath(dir))).toBe(false);
    await signedIn("api");
    expect(await main(["logout"])).toBe(0);
    expect(h.revokes).toHaveLength(1);
    expect(existsSync(configPath(dir))).toBe(false);
    expect(h.out).toEqual(["Signed out. The saved sign-in is gone.", "Signed out. The saved sign-in is gone."]);
  });
});

describe("refusals of the relay", () => {
  it("a missing scope names it and the way to get it", async () => {
    await signedIn();
    h.toolStatus = 403;
    h.toolBody = { error: "insufficient_scope", scope: "runs", message: "This call needs the runs scope. Sign in again and allow it." };
    expect(await main(["run", "octo/widget", "x", "--no-wait"])).toBe(EXIT.scope);
    expect(h.errs).toEqual(["This call needs the runs scope. Sign in again and allow it: suprema login --scope runs"]);
    h.toolBody = { error: "feature_disabled", key: "hosted_runs", message: "Hosted runs are not open for this account yet." };
    expect(await main(["quote"])).toBe(EXIT.failed);
    expect(h.errs[1]).toBe("Hosted runs are not open for this account yet.");
    h.toolStatus = 404;
    h.toolBody = { error: "not_found" };
    expect(await main(["balance"])).toBe(EXIT.failed);
    expect(h.errs[2]).toContain("no Suprema MCP server");
  });

  it("the usage, an unknown command, and help", async () => {
    expect(await main([])).toBe(EXIT.usage);
    expect(h.out[0]).toContain("Usage:");
    expect(await main(["deploy"])).toBe(EXIT.usage);
    expect(h.errs[0]).toContain("Unknown command: deploy");
    expect(await main(["help"])).toBe(0);
    expect(h.out[1]).toContain("suprema login --token <API token>");
    expect([...CLI_COMMANDS]).toEqual(["login", "logout", "run", "quote", "ask", "notify", "balance"]);
  });

  it("an error that is not the CLI's own is reported, not thrown", async () => {
    await signedIn();
    expect(await main(["balance"], { fetch: async () => { throw new TypeError("fetch failed"); } })).toBe(EXIT.failed);
    expect(h.errs).toEqual(["suprema: fetch failed"]);
  });
});

describe("words and wiring", () => {
  it("the lines a person reads have no em dash and no middle dot", async () => {
    await signedIn();
    await main(["quote"]);
    await main(["ask", "May I?"]);
    await main(["notify", "Build done", "The tests pass."]);
    await main(["run", "octo/widget", "Add a README"]);
    await main(["help"]);
    await main([]);
    for (const line of h.out) expect(line, line).not.toMatch(NO_MARKS);
    for (const line of h.errs) expect(line, line).not.toMatch(NO_MARKS);
  });

  it("the CLI is one module of node built-ins behind the suprema command of the bridge", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "cli.ts"), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((i) => i.startsWith("node:"))).toBe(true);
    const index = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");
    expect(index.startsWith("#!/usr/bin/env node\n")).toBe(true);
    // `suprema help` must take the CLI's branch too: before the fix it fell through and started the bridge's loop.
    const dispatch = index.indexOf('if (arg[0] === "help" || (CLI_COMMANDS as readonly string[]).includes(arg[0] ?? "")) {');
    expect(dispatch).toBeGreaterThan(0);
    expect(dispatch).toBeGreaterThan(0);
    expect(dispatch).toBeLessThan(index.indexOf('if (arg[0] === "rotate-key")'));
    expect(dispatch).toBeLessThan(index.indexOf("} else {\n  main();\n}"));
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8")) as { bin?: Record<string, string> };
    expect(pkg.bin).toEqual({ suprema: "dist/index.js" });
  });
});
