/**
 * Recipes (Widgets v2, W02): which widgets this machine can offer.
 *
 * Two places hold recipes, both files on this machine:
 *   ~/.suprema/widgets/*.json  written by the user (trust "yours", unreviewed)
 *   ~/.suprema/catalog.json    the signed catalog fetched by W24
 *                              (trust "verified" only: Suprema-made, 20 Dec 2026)
 * and, only to offer "Add" when the app is already running (W09), the
 * example recipes shipped next to the compiled files (recipes/).
 * Every recipe is checked with validateRecipe before it is listed. A broken
 * file is skipped with one line in the log; nothing here throws. When the same
 * id is in both places the catalog wins and the local file is listed as
 * "<id>-yours".
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RECIPE_LIMITS, isSafePath, placeholdersIn, validateRecipe, type InstallManager, type WidgetRecipe } from "./widgetRecipe.js";
import type { TailnetServe } from "./tailnetServe.js";
import { portWatcher } from "./portUp.js";

/** "community" is retired (My Apps P10): the store lists only widgets Suprema made. Nothing else reaches this machine through the catalog. */
export type RecipeTrust = "yours" | "verified";
export type RecipeSource = "local" | "catalog" | "bundled";

export interface LoadedRecipe {
  recipe: WidgetRecipe;
  trust: RecipeTrust;
  source: RecipeSource;
  /** File the recipe was read from. */
  file: string;
  /** sha256 of the canonical JSON; what W04 announces and W24 checks. */
  hash: string;
}

/** What W24 writes: the catalog endpoint's answer, kept as it came. */
export interface CatalogFile {
  v?: number;
  issuedAt?: string;
  signature?: string;
  revoked?: { id: string; sha256: string; reason?: string }[];
  recipes?: { recipe: unknown; trust?: string; sha256?: string }[];
}

export function recipeDirs(home: string = process.env.HOME || homedir()): { local: string; catalog: string } {
  return { local: join(home, ".suprema", "widgets"), catalog: join(home, ".suprema", "catalog.json") };
}

/** Keys sorted, no spaces: two files with the same recipe give the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) out[k] = sortKeys((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

export function recipeHash(recipe: WidgetRecipe): string {
  return createHash("sha256").update(canonicalJson(recipe)).digest("hex");
}

/** The list as the bridge announces it (W04): no request details. */
export function recipeSummary(r: LoadedRecipe, reachable: boolean): Record<string, unknown> {
  return {
    id: r.recipe.id,
    name: r.recipe.name,
    trust: r.trust,
    hash: r.hash,
    port: r.recipe.port,
    reachable,
    hasFullApp: !!r.recipe.fullApp,
    actions: r.recipe.actions.map((a) => ({ id: a.id, label: a.label, quick: a.quick === true })),
  };
}

interface FileCacheEntry {
  mtimeMs: number;
  size: number;
  recipes: LoadedRecipe[];
}

/** mtime + size per file: a file is re-read only when it changed. */
const fileCache = new Map<string, FileCacheEntry>();

/** For tests and for "reload everything now". */
export function resetRecipeCache(): void {
  fileCache.clear();
}

type Log = (line: string) => void;

function readJsonFile(file: string, log: Log): unknown {
  let text: string;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > RECIPE_LIMITS.recipeFileBytes) {
      log(`[recipes] skipped ${file}: not a file under ${RECIPE_LIMITS.recipeFileBytes} bytes`);
      return undefined;
    }
    text = readFileSync(file, "utf8");
  } catch (e: any) {
    log(`[recipes] skipped ${file}: ${e?.code ?? "cannot read"}`);
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (e: any) {
    log(`[recipes] skipped ${file}: not JSON (${String(e?.message ?? e).slice(0, 80)})`);
    return undefined;
  }
}

function one(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object" && Array.isArray((data as any).recipes)) return (data as any).recipes;
  return [data];
}

function loadCached(file: string, parse: (data: unknown) => LoadedRecipe[]): LoadedRecipe[] {
  let st;
  try {
    st = statSync(file);
    if (!st.isFile()) return [];
  } catch {
    fileCache.delete(file);
    return [];
  }
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.recipes;
  const recipes = parse(readJsonFile(file, console.warn));
  fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, recipes });
  return recipes;
}

function parseOwnRecipes(data: unknown, file: string, source: RecipeSource): LoadedRecipe[] {
  const out: LoadedRecipe[] = [];
  if (data === undefined) return out; // already reported by readJsonFile
  for (const raw of one(data)) {
    const v = validateRecipe(raw);
    if (!v.ok) {
      console.warn(`[recipes] skipped ${file}: ${v.errors[0]}${v.errors.length > 1 ? ` (+${v.errors.length - 1} more)` : ""}`);
      continue;
    }
    out.push({ recipe: v.recipe, trust: "yours", source, file, hash: recipeHash(v.recipe) });
  }
  return out;
}

function loadLocalFile(file: string): LoadedRecipe[] {
  return loadCached(file, (data) => parseOwnRecipes(data, file, "local"));
}

function loadCatalogFile(file: string): LoadedRecipe[] {
  return loadCached(file, (data) => {
    const out: LoadedRecipe[] = [];
    if (!data || typeof data !== "object" || !Array.isArray((data as any).recipes)) return out;
    for (const item of (data as any).recipes) {
      if (!item || typeof item !== "object") continue;
      const trust: RecipeTrust | null = item.trust === "verified" ? "verified" : null;
      if (!trust) {
        console.warn(`[recipes] skipped a catalog entry: only verified entries are listed`);
        continue;
      }
      const v = validateRecipe(item.recipe);
      if (!v.ok) {
        console.warn(`[recipes] skipped catalog recipe ${String(item?.recipe?.id ?? "?")}: ${v.errors[0]}`);
        continue;
      }
      out.push({ recipe: v.recipe, trust, source: "catalog", file, hash: recipeHash(v.recipe) });
    }
    return out;
  });
}

/**
 * Every recipe this machine offers, catalog first. Reads the files again on
 * each call, but parses a file only when its size or modification time
 * changed. Never throws.
 */
export function loadRecipes(o: { home?: string } = {}): LoadedRecipe[] {
  const { local, catalog } = recipeDirs(o.home);
  const fromCatalog = loadCatalogFile(catalog);
  const taken = new Set(fromCatalog.map((r) => r.recipe.id));
  const fromLocal: LoadedRecipe[] = [];
  try {
    for (const name of readdirSync(local).sort()) {
      if (!name.endsWith(".json")) continue;
      for (const r of loadLocalFile(join(local, name))) {
        if (taken.has(r.recipe.id)) r.recipe.id = `${r.recipe.id}-yours`;
        taken.add(r.recipe.id);
        fromLocal.push(r);
      }
    }
  } catch {
    // No ~/.suprema/widgets yet: nothing of the user's own.
  }
  return [...fromCatalog, ...fromLocal];
}

export function findRecipe(list: LoadedRecipe[], id: string): LoadedRecipe | undefined {
  return list.find((r) => r.recipe.id === id);
}

// ─── running one action (W03) ───────────────────────────────────────────────
//
// A recipe only names a port on this machine. Every call goes to
// http://127.0.0.1:<port>; nothing that comes from the recipe or from the
// values can change the host, and a redirect is never followed.

export type ActionOutcome =
  | { ok: true; result: unknown; ms: number }
  | { ok: false; result: null; error: string; ms: number };

/** Pseudo-actions: not listed on the card, called by the bridge and the relay. */
export const RECIPE_PSEUDO_ACTIONS = ["status", "__describe__", "__options__", "__add__", "__install__", "__serve__", "__serve_port__"] as const;

const PLACEHOLDER = /\{\{([^{}]+)\}\}/g;
/** A base64 file value may hold 3 MB of binary. */
const MAX_FILE_VALUE_CHARS = Math.ceil((RECIPE_LIMITS.maxImageBytes * 4) / 3) + 16;

type Fetch = typeof fetch;

export interface RunOptions {
  /** For the tests: a fetch that never leaves the process. */
  fetch?: Fetch;
  log?: (m: string) => void;
}

function fail(error: string, started: number): ActionOutcome {
  return { ok: false, result: null, error, ms: Date.now() - started };
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

/** The value of one field, in its own type, or null with the reason. */
function typedValue(field: WidgetRecipe["actions"][number]["fields"][number], raw: unknown): { value: unknown } | { error: string } {
  const none = field.required !== true && (raw === undefined || raw === null || raw === "");
  if (none) return { value: "" };
  if (raw === undefined || raw === null || raw === "") return { error: `field ${field.key} is required` };
  switch (field.type) {
    case "number": {
      const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
      return Number.isFinite(n) ? { value: n } : { error: `field ${field.key}: a number is required` };
    }
    case "toggle": {
      if (typeof raw === "boolean") return { value: raw };
      if (raw === "true" || raw === "false") return { value: raw === "true" };
      return { error: `field ${field.key}: true or false is required` };
    }
    default: {
      if (typeof raw !== "string") return { error: `field ${field.key}: text is required` };
      const max = field.type === "file" ? MAX_FILE_VALUE_CHARS : RECIPE_LIMITS.maxValueBytes;
      if (raw.length > max) return { error: `field ${field.key}: over ${field.type === "file" ? "4 MB" : "100 KB"}` };
      return { value: raw };
    }
  }
}

/** Values for the placeholders of an action, or the first reason they are refused. */
function resolveValues(action: WidgetRecipe["actions"][number], values: unknown): { values: Record<string, unknown> } | { error: string } {
  if (values === undefined || values === null) values = {};
  if (!isPlainObject(values)) return { error: "values: an object keyed by field name is required" };
  const out: Record<string, unknown> = {};
  const fields = new Map(action.fields.map((f) => [f.key, f]));
  for (const [key, raw] of Object.entries(values)) {
    const field = fields.get(key);
    if (!field) return { error: `values.${key}: not a field of this action` };
    const t = typedValue(field, raw);
    if ("error" in t) return t;
    out[key] = t.value;
  }
  for (const field of action.fields) {
    if (field.key in out) continue;
    const t = typedValue(field, undefined);
    if ("error" in t) return t;
    out[field.key] = t.value;
  }
  return { values: out };
}

function fillText(template: string, values: Record<string, unknown>, encode: (s: string) => string): string {
  return template.replace(PLACEHOLDER, (_m, key: string) => encode(String(values[key.trim()] ?? "")));
}

/** A body template with every placeholder replaced. A string that is only
 *  "{{key}}" becomes the value itself (a number stays a number); inside longer
 *  text the value's text is inserted. The result is sent as JSON. */
function fillBody(node: unknown, values: Record<string, unknown>): unknown {
  if (typeof node === "string") {
    const exact = /^\{\{([^{}]+)\}\}$/.exec(node.trim());
    if (exact) return values[exact[1].trim()] ?? "";
    return fillText(node, values, (s) => s);
  }
  if (Array.isArray(node)) return node.map((n) => fillBody(n, values));
  if (isPlainObject(node)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = fillBody(v, values);
    return out;
  }
  return node;
}

/** Parses `a.b`, `a[].b` (every element) and `a[0].b`; returns undefined when a step is missing. */
export function pickPath(root: unknown, path: string): unknown {
  return walkPath(root, path.split(".").map((s) => s.trim()).filter((s) => s !== ""));
}

function walkPath(cur: unknown, steps: string[]): unknown {
  if (steps.length === 0) return cur;
  const [step, ...rest] = steps;
  const each = step.endsWith("[]") ? step.slice(0, -2) : null; // a[] → every element
  const one = each === null ? /^(.*)\[(\d+)\]$/.exec(step) : null; // a[2] → one element
  const key = each !== null ? each : one ? one[1] : step;
  const next = key === "" ? cur : pickStep(cur, key);
  if (each !== null) {
    if (!Array.isArray(next)) return undefined;
    const out = next.map((x) => walkPath(x, rest));
    return out.some((v) => v === undefined) ? undefined : out;
  }
  const value = one ? (Array.isArray(next) ? next[Number(one[2])] : undefined) : next;
  return value === undefined ? undefined : walkPath(value, rest);
}

function pickStep(cur: unknown, key: string): unknown {
  if (key === "") return cur;
  if (isPlainObject(cur)) return cur[key];
  return undefined;
}

/** `result.from` is read in the app's answer (`models[].name`); `response`,
 *  `status` and `headers` at the start name the envelope around it. */
function pickFrom(context: { response: unknown; status: number; headers: Record<string, string> }, from: string): unknown {
  const top = from.trim().split(/[.[]/)[0];
  return top === "response" || top === "status" || top === "headers" ? pickPath(context, from) : pickPath(context.response, from);
}

/** Reads a body up to `cap` bytes and stops there. */
async function readBounded(body: ReadableStream<Uint8Array> | null, cap: number): Promise<{ buf: Buffer; tooLarge: boolean }> {
  if (!body) return { buf: Buffer.alloc(0), tooLarge: false };
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return { buf: Buffer.alloc(0), tooLarge: true };
    }
    chunks.push(Buffer.from(value));
  }
  return { buf: Buffer.concat(chunks), tooLarge: false };
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** GET the recipe's detect path once: is the app running? */
export async function probeRecipe(recipe: WidgetRecipe, o: RunOptions & { timeoutMs?: number } = {}): Promise<{ reachable: boolean; status?: number }> {
  const doFetch = o.fetch ?? fetch;
  try {
    const detect = recipe.detect ?? { path: "/" };
    const url = `http://127.0.0.1:${recipe.port}${joinPath(recipe.basePath ?? "/", detect.path)}`;
    const r = await doFetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 2_000) });
    const wanted = detect.expectStatus ?? 200;
    let reachable = r.status === wanted || (detect.expectStatus === undefined && r.status >= 200 && r.status < 300);
    if (reachable && detect.expectJsonKey) {
      const { buf } = await readBounded(r.body, RECIPE_LIMITS.maxResponseBytes);
      reachable = pickPath(parseJson(buf.toString("utf8")), detect.expectJsonKey) !== undefined;
    } else {
      await r.body?.cancel().catch(() => {});
    }
    return { reachable, status: r.status };
  } catch {
    return { reachable: false };
  }
}

function joinPath(base: string, path: string): string {
  if (base === "/" || base === "") return path;
  return base.replace(/\/$/, "") + path;
}

/**
 * Runs one action of a recipe, or a pseudo-action:
 *   "status"       → { reachable, status }   (calls detect)
 *   "__describe__" → the full recipe
 *   "__options__"  → values { action, field }: the choices of a select field
 *                    that fetches them with optionsFrom
 * Never throws, never leaves 127.0.0.1, never follows a redirect.
 */
export async function runAction(recipe: WidgetRecipe, actionId: string, values?: unknown, o: RunOptions = {}): Promise<ActionOutcome> {
  const started = Date.now();
  const doFetch = o.fetch ?? fetch;

  if (actionId === "__describe__") return { ok: true, result: recipe, ms: Date.now() - started };
  if (actionId === "status") {
    const probe = await probeRecipe(recipe, o);
    return { ok: true, result: probe, ms: Date.now() - started };
  }
  if (actionId === "__options__") {
    const v = isPlainObject(values) ? values : {};
    const action = recipe.actions.find((a) => a.id === v.action);
    const field = action?.fields.find((f) => f.key === v.field);
    if (!action || !field?.optionsFrom) return fail("this field does not fetch its choices", started);
    const r = await callLocal(recipe, joinPath(recipe.basePath ?? "/", field.optionsFrom.path), "GET", undefined, 15, doFetch);
    if (!r.ok) return fail(r.error, started);
    const picked = pickFrom({ response: r.json !== undefined ? r.json : r.text, status: r.status, headers: r.headers }, field.optionsFrom.pick);
    if (!Array.isArray(picked)) return fail("the choices could not be read at that path", started);
    const options = picked.map((x) => (typeof x === "string" || typeof x === "number" ? String(x) : null)).filter((x): x is string => x !== null);
    return { ok: true, result: options.slice(0, 500), ms: Date.now() - started };
  }

  const action = recipe.actions.find((a) => a.id === actionId);
  if (!action) return fail(`unknown action ${actionId}`, started);

  // The recipe is checked again here: this function never trusts its caller.
  if (!isSafePath(recipe.basePath ?? "/") || !isSafePath(stripPlaceholders(action.request.path))) return fail("the action's path is not allowed", started);
  const used: string[] = [...placeholdersIn(action.request.path), ...Object.values(action.request.query ?? {}).flatMap((q) => placeholdersIn(q))];
  if (action.request.body !== undefined) used.push(...placeholdersIn(JSON.stringify(action.request.body).replace(/\\./g, "")));
  const declared = new Set(action.fields.map((f) => f.key));
  for (const key of used) if (!declared.has(key)) return fail(`placeholder {{${key}}} names no field of this action`, started);

  const rv = resolveValues(action, values);
  if ("error" in rv) return fail(rv.error, started);
  const vals = rv.values;

  const path = fillText(joinPath(recipe.basePath ?? "/", action.request.path), vals, encodeURIComponent);
  let query = "";
  for (const [k, template] of Object.entries(action.request.query ?? {})) {
    query += (query ? "&" : "?") + `${encodeURIComponent(k)}=${fillText(template, vals, encodeURIComponent)}`;
  }
  const timeoutMs = (action.timeoutS ?? RECIPE_LIMITS.defaultTimeoutS) * 1000;

  // The URL is built from parts that cannot carry a host, and checked anyway:
  // whatever a value contained, the call goes to 127.0.0.1 and the declared port.
  let url: URL;
  try {
    url = new URL(`http://127.0.0.1:${recipe.port}${path}${query}`);
  } catch {
    return fail("the action's address could not be built", started);
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== String(recipe.port)) return fail("refused: the call does not stay on 127.0.0.1", started);

  let body: string | undefined;
  if (action.request.body !== undefined && action.request.method !== "GET") {
    try { body = JSON.stringify(fillBody(action.request.body, vals)); } catch { return fail("the action's body could not be built", started); }
  }

  const r = await callLocal(recipe, `${url.pathname}${url.search}`, action.request.method, body, action.timeoutS, doFetch);
  if (!r.ok) return fail(r.error, started);

  const type = action.result.type;
  try {
    if (type === "image") {
      const picked = action.result.from ? pickFrom(r.context, action.result.from) : undefined;
      if (action.result.from && typeof picked !== "string") return fail(`no image at ${action.result.from}`, started);
      if (typeof picked === "string") {
        if (picked.length > MAX_FILE_VALUE_CHARS) return fail("image over 3 MB", started);
        return { ok: true, result: picked, ms: Date.now() - started };
      }
      if (r.buf.byteLength > RECIPE_LIMITS.maxImageBytes) return fail("image over 3 MB", started);
      const mime = (r.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim();
      return { ok: true, result: { base64: r.buf.toString("base64"), mime }, ms: Date.now() - started };
    }
    const picked = action.result.from ? pickFrom(r.context, action.result.from) : r.json !== undefined ? r.json : r.text;
    if (action.result.from && picked === undefined) return fail(`nothing at ${action.result.from}`, started);
    if (type === "text") return { ok: true, result: typeof picked === "string" ? picked : JSON.stringify(picked, null, 2), ms: Date.now() - started };
    if (type === "table") return { ok: true, result: Array.isArray(picked) ? picked.slice(0, 200) : picked, ms: Date.now() - started };
    if (type === "file") {
      const tooLarge = r.buf.byteLength > RECIPE_LIMITS.maxImageBytes;
      return { ok: true, result: { mime: (r.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim(), size: r.buf.byteLength, name: fileNameFrom(r.headers["content-disposition"]), tooLarge, base64: tooLarge ? undefined : r.buf.toString("base64") }, ms: Date.now() - started };
    }
    // status: the app answered; `from` may pick one value to show next to the dot
    return { ok: true, result: { reachable: true, status: r.status, value: action.result.from ? pickFrom(r.context, action.result.from) : undefined }, ms: Date.now() - started };
  } catch (e: any) {
    return fail(`the result could not be read (${e?.message ?? "error"})`, started);
  }
}

function stripPlaceholders(p: string): string {
  return p.replace(PLACEHOLDER, "x");
}

function fileNameFrom(disposition: unknown): string | undefined {
  const m = typeof disposition === "string" ? /filename="([^"]+)"/i.exec(disposition) : null;
  return m?.[1];
}

/** One call to 127.0.0.1:<port>. Redirects are refused, the body is capped, the time is limited. */
async function callLocal(recipe: WidgetRecipe, pathAndQuery: string, method: string, body: string | undefined, timeoutS: number | undefined, doFetch: Fetch): Promise<{ ok: false; error: string } | { ok: true; status: number; headers: Record<string, string>; buf: Buffer; text: string; json: unknown; context: { response: unknown; status: number; headers: Record<string, string> } }> {
  const timeoutMs = (timeoutS ?? RECIPE_LIMITS.defaultTimeoutS) * 1000;
  try {
    const r = await doFetch(`http://127.0.0.1:${recipe.port}${pathAndQuery}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body,
    });
    if (r.status >= 300 && r.status < 400) {
      await r.body?.cancel().catch(() => {});
      return { ok: false, error: `redirect refused (${r.status})` };
    }
    const headers: Record<string, string> = {};
    r.headers.forEach((v, k) => { headers[k] = v; });
    const { buf, tooLarge } = await readBounded(r.body, RECIPE_LIMITS.maxResponseBytes);
    if (tooLarge) return { ok: false, error: "response over 5 MB" };
    const text = buf.toString("utf8");
    const json = /^application\/json\b|^\w+\/[\w.+-]*\+json\b/i.test(headers["content-type"] ?? "") ? parseJson(text) : undefined;
    return { ok: true, status: r.status, headers, buf, text, json, context: { response: json !== undefined ? json : text, status: r.status, headers } };
  } catch (e: any) {
    const name = e?.name ?? "";
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)} s` };
    return { ok: false, error: `the app did not answer (${e?.cause?.code ?? e?.code ?? e?.message ?? "no connection"})` };
  }
}

/**
 * Block B03: `tailscale serve` for one previewed port. The port is the user's own pick, so the
 * bridge decides here, once more, whether it is one a preview may use on this machine (`allowed`).
 */
export async function servePort(values: unknown, o: RunOptions & { serve?: TailnetServe; allowed?: (port: number) => boolean } = {}): Promise<ActionOutcome> {
  const started = Date.now();
  const port = isPlainObject(values) && typeof values.port === "number" ? values.port : NaN;
  if (!o.serve) return fail("this machine cannot serve previews over a tailnet", started);
  if (!o.allowed || !Number.isInteger(port) || !o.allowed(port)) return fail("that port is not for previews on this machine", started);
  const served = await o.serve.serve(port);
  return served.ok ? { ok: true, result: served, ms: Date.now() - started } : fail(served.error, started);
}

/** Runs a pseudo-action or an action of a recipe the bridge has loaded. */
export async function runRecipe(
  recipeId: string, actionId: string, values?: unknown,
  o: RunOptions & { home?: string; bundledDir?: string; ask?: InstallOptions["ask"]; serve?: TailnetServe; allowed?: (port: number) => boolean; platform?: string; uid?: number } = {},
): Promise<ActionOutcome> {
  const started = Date.now();
  // A previewed port has no recipe: it is the user's pick, answered before any recipe is looked up.
  if (actionId === "__serve_port__") return servePort(values, { serve: o.serve, allowed: o.allowed, ...(o.log ? { log: o.log } : {}) });
  const added = findRecipe(loadRecipes({ home: o.home }), recipeId);
  // A shipped example that is not added yet answers __describe__ and __add__ only (W09).
  const known = added ? undefined : findKnownRecipe(recipeId, o);
  if (!added && !known) return fail(`unknown recipe ${recipeId}`, started);
  if (actionId === "__add__") return addKnownRecipe(known, added, { ...o, started });
  if (!added) return fail(`${recipeId} is not added yet`, started);
  if (actionId === "__install__") {
    // W11: an install always asks on the machine first. Without the approval channel nobody could answer.
    if (!o.ask) return fail("there is nobody here to approve an install", started);
    return runInstall(added.recipe, { ask: o.ask, platform: o.platform, uid: o.uid, log: o.log });
  }
  if (actionId === "__serve__") {
    // W19: the machine publishes the whole app over its own tailnet. The port comes from the recipe, never from the caller.
    if (!o.serve) return fail("this machine cannot serve apps over a tailnet", started);
    if (!added.recipe.fullApp) return fail(`${added.recipe.name} cannot be opened as a full app`, started);
    const served = await o.serve.serve(added.recipe.port);
    return served.ok ? { ok: true, result: served, ms: Date.now() - started } : fail(served.error, started);
  }
  return runAction(added.recipe, actionId, values, o);
}

// ─── install (W11) ─────────────────────────────────────────────────────────
//
// A recipe may say how its app is installed. The bridge runs that one step
// with execFile (never a shell string), after the machine's owner approved
// the exact command in the app. Only these command forms exist:
//
//   brew install <args>       apt-get install -y <args>   pip install --user <args>
//   npm install -g <args>     docker pull <args>          bash <downloaded script>
//
// Each argument is a plain word (INSTALL_ARG): no spaces, quotes or shell
// characters can reach the command line. A script must match the SHA-256 the
// recipe names, and it is deleted afterwards.

/** What one install argument may look like. */
export const INSTALL_ARG = /^[A-Za-z0-9@._/:=+-]{1,200}$/;
export const INSTALL_TIMEOUT_MS = 15 * 60_000;
export const INSTALL_SCRIPT_MAX_BYTES = 5 * 1024 * 1024;

export type InstallChoice = "approve" | "always" | "deny" | "timeout";
/** The machine's approval channel (gate.mjs createAsk): one question in the app, then the answer. */
export type InstallAsk = (question: string) => Promise<InstallChoice>;

export interface InstallPlan {
  file: string;
  args: string[];
  /** Exactly what would run; the user approves this text. */
  command: string;
  sha256?: string;
  scriptUrl?: string;
}

export interface InstallOptions {
  ask: InstallAsk;
  /** For the tests: the system to plan for, the user id, a fetch and a runner that never leave the process. */
  platform?: string;
  uid?: number;
  fetchImpl?: typeof fetch;
  tmpDir?: string;
  run?: (file: string, args: string[], opts: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;
  log?: (m: string) => void;
}
/** What the installer was asked to do; a failed install reports it too, so the card can show the command. */
export interface InstallInfo { installed: boolean; recipeId: string; name: string; command: string }
/** Sent with a finished install, whether it worked or not, so the card can show both. */
export interface InstallTrace {
  /** The exact command the owner approved; empty when nothing was ever planned. */
  command: string;
  /** The app's name, so a failed install can still say whose it was. */
  name?: string;
  /** The end of what the installer printed, as runWidget returns it. */
  log: string;
}
export type InstallOutcome =
  | ({ ok: true; result: InstallInfo; ms: number } & InstallTrace)
  | ({ ok: false; result: null; error: string; ms: number } & InstallTrace);

const OS_OF: Record<string, "macos" | "linux" | "windows"> = { darwin: "macos", linux: "linux", win32: "windows" };
const MANAGER_FORM: Record<Exclude<InstallManager, "script">, { file: string; pre: string[] }> = {
  brew: { file: "brew", pre: ["install"] },
  apt: { file: "apt-get", pre: ["install", "-y"] },
  pip: { file: "pip", pre: ["install", "--user"] },
  npm: { file: "npm", pre: ["install", "-g"] },
  docker: { file: "docker", pre: ["pull"] },
};
const SCRIPT_PLACEHOLDER = "<script>";

/**
 * The one command an install step would run on this system, or why it would
 * run nothing. Never throws.
 */
export function installPlan(
  recipe: WidgetRecipe, platform: string = process.platform,
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): { ok: true; plan: InstallPlan } | { ok: false; error: string } {
  const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
  const os = OS_OF[platform];
  if (!os) return fail(`${recipe.id} has no install step for ${platform}`);
  const step = recipe.install?.[os];
  if (!step) return fail(`${recipe.id} has no install step for ${os}`);
  const bad = step.args.find((a) => !INSTALL_ARG.test(a));
  if (bad !== undefined) return fail(`install arg "${bad.slice(0, 60)}" is not allowed`);
  if (step.manager === "script") {
    const shell = platform === "win32"
      ? { file: "powershell", pre: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] }
      : { file: "bash", pre: [] };
    const args = [...shell.pre, SCRIPT_PLACEHOLDER, ...step.args];
    return { ok: true, plan: { file: shell.file, args, command: `${shell.file} ${args.join(" ")}`, sha256: step.sha256, scriptUrl: step.scriptUrl } };
  }
  // apt-get install is for a normal user: it asks for its own password. Root would skip that question.
  if (step.manager === "apt" && uid === 0) return fail("apt-get install is for a normal user, without sudo; the bridge runs as root here");
  const form = MANAGER_FORM[step.manager];
  const args = [...form.pre, ...step.args];
  return { ok: true, plan: { file: form.file, args, command: `${form.file} ${args.join(" ")}` } };
}

async function fetchScript(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    throw new Error(`the install script could not be downloaded (${String((e as Error)?.message || e).slice(0, 80)})`);
  }
  if (!res.ok) throw new Error(`the install script could not be downloaded (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > INSTALL_SCRIPT_MAX_BYTES) throw new Error("the install script is over 5 MB");
  return buf;
}

const runFile: NonNullable<InstallOptions["run"]> = (file, args, o) => promisify(execFile)(file, args, o);

/**
 * Runs the recipe's install step for this system, after the owner approved the
 * exact command in the app. Never throws; nothing runs without a "yes".
 */
export async function runInstall(recipe: WidgetRecipe, o: InstallOptions): Promise<InstallOutcome> {
  const started = Date.now();
  const log = o.log ?? (() => {});
  const fail = (error: string): InstallOutcome => ({ ok: false, result: null, error, ms: Date.now() - started, command: "", log: "" });
  const planned = installPlan(recipe, o.platform, o.uid);
  if (!planned.ok) return fail(planned.error);
  const plan = planned.plan;
  let tmp: string | null = null;
  try {
    if (plan.scriptUrl) {
      let bytes: Buffer;
      try { bytes = await fetchScript(plan.scriptUrl, o.fetchImpl ?? fetch); }
      catch (e) { return fail(String((e as Error)?.message || e)); }
      if (createHash("sha256").update(bytes).digest("hex") !== String(plan.sha256 ?? "").toLowerCase()) {
        return fail("the downloaded script does not match the sha256 in the recipe; nothing was run");
      }
      tmp = mkdtempSync(join(o.tmpDir ?? tmpdir(), "suprema-install-"));
      const file = join(tmp, o.platform === "win32" ? "install.ps1" : "install.sh");
      writeFileSync(file, bytes, { mode: 0o600 });
      plan.args[plan.args.indexOf(SCRIPT_PLACEHOLDER)] = file;
    }
    const command = `${plan.file} ${plan.args.join(" ")}`;
    log(`asking on the machine: ${command}`);
    let choice: InstallChoice;
    try {
      choice = await o.ask(`Install ${recipe.name} on this machine?\n${command}`);
    } catch (e) {
      return fail(`approval gate failed: ${String((e as Error)?.message || e).slice(0, 160)}`);
    }
    // "Always allow" installs once like "Approve": an install is never remembered.
    if (choice === "timeout") return fail("No answer came from the Suprema app in time, so nothing was run.");
    if (choice !== "approve" && choice !== "always") return fail("denied on the machine; nothing was run");
    log(`approved: ${command}`);
    let text = "";
    let ok = true;
    try {
      const { stdout, stderr } = await (o.run ?? runFile)(plan.file, plan.args, { timeout: INSTALL_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, TERM: "dumb", CI: "1" } });
      text = `$ ${command}\n${stdout}${stderr}`;
    } catch (e: any) {
      text = `$ ${command}\n${e?.stdout ?? ""}${e?.stderr ?? ""}${e?.message ?? ""}`;
      ok = false;
    }
    log(ok ? "install finished" : "install failed");
    const trace = { command, name: recipe.name, log: text.slice(-6000) };
    if (ok) return { ok: true, result: { installed: true, recipeId: recipe.id, name: recipe.name, command }, ms: Date.now() - started, ...trace };
    return { ok: false, result: null, error: `${recipe.name} was not installed. The log says why.`, ms: Date.now() - started, ...trace };
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

// ─── what the bridge announces (W04) ────────────────────────────────────────
//
// Every poll carries a small status header. It says how many recipes this
// machine has and one short line for each; the whole recipe is fetched by the
// relay when a card is opened (W05). Whether each app is running is checked
// once a minute, not on every poll.

const reachability = new Map<string, boolean>(); // source:id:hash → running
let reachabilityFetcher: Fetch = fetch;
let reachabilityRunning = false;

/** For the tests. */
export function setReachabilityFetcher(f: Fetch): void {
  reachabilityFetcher = f;
}

/** For the tests: forget what the last rounds found. */
export function resetReachability(): void {
  reachability.clear();
  knownReach.clear();
}

/** A changed recipe is a new key, so it is checked again. */
function reachKey(r: LoadedRecipe): string {
  return `${r.source}:${r.recipe.id}:${r.hash}`;
}

/** Asks every recipe's detect path once (2 s each, all at the same time). */
export async function refreshReachability(o: { home?: string } = {}): Promise<void> {
  if (reachabilityRunning) return; // the minute is not up; nothing to do twice
  reachabilityRunning = true;
  try {
    const list = loadRecipes(o);
    const live = new Set<string>();
    await Promise.all(list.map(async (r) => {
      const key = reachKey(r);
      live.add(key);
      reachability.set(key, (await probeRecipe(r.recipe, { fetch: reachabilityFetcher, timeoutMs: 2_000 })).reachable);
    }));
    for (const key of reachability.keys()) if (!live.has(key)) reachability.delete(key);
  } catch {
    // A failed round keeps the previous answers; the next one is a minute away.
  } finally {
    reachabilityRunning = false;
  }
}

/** Byte budget of the whole status header before base64: Cloudflare takes ~8 KB. */
export const STATUS_BUDGET_BYTES = 4_500;

/** One line of `detected`: an app that is running here and not added yet. */
export interface DetectedLine {
  recipeId: string;
  name: string;
}

/**
 * `recipes` (the count), `recipeList` (one line each) and `detected` for the
 * poll header. A recipe first seen here is checked in the background, once;
 * the header itself never waits. Never throws.
 */
export function recipeOverview(o: { home?: string; bundledDir?: string } = {}): { count: number; list: Array<Record<string, unknown>>; truncated: boolean; detected: DetectedLine[] } {
  let list: LoadedRecipe[] = [];
  try { list = loadRecipes(o); } catch { list = []; }
  let fresh = false;
  const lines = list.map((r) => {
    const key = reachKey(r);
    if (!reachability.has(key)) fresh = true;
    return recipeSummary(r, reachability.get(key) === true);
  });
  const detected: DetectedLine[] = [];
  let unseen = false; // a shipped example nobody has asked yet
  try {
    const addedIds = new Set(list.map((r) => r.recipe.id));
    for (const k of loadKnownRecipes(o)) {
      if (addedIds.has(k.recipe.id)) continue;
      const key = knownKey(k);
      if (!knownReach.has(key)) unseen = true;
      else if (knownReach.get(key) === true && detected.length < DETECT_MAX_LINES) detected.push({ recipeId: k.recipe.id, name: k.recipe.name });
    }
  } catch {
    // No shipped examples next to the bridge: nothing to detect.
  }
  // My Apps P03: the apps that open whole carry `up`, the answer of a TCP check made in the background.
  const fullApps = list.filter((r) => !!r.recipe.fullApp).map((r) => r.recipe.port);
  if (fullApps.length) {
    portWatcher.touch(fullApps);
    for (const line of lines) {
      if (line.hasFullApp !== true) continue;
      const up = portWatcher.get(line.port as number);
      if (up !== undefined) line.up = up;
    }
  }
  if (fresh) void refreshReachability(o);
  if (unseen) void refreshDetected(o);
  return { count: lines.length, list: lines, truncated: false, detected };
}

/**
 * Keeps the header small when a machine has many recipes or long action names:
 * the end of the list goes first, then the end of `detected`. The count stays
 * true and `recipeListTruncated` says that the relay has to ask for the rest.
 */
export function fitRecipeList<T extends { recipeList: unknown[]; recipeListTruncated?: boolean; detected?: unknown[] }>(status: T, budgetBytes: number = STATUS_BUDGET_BYTES): T & { recipeList: unknown[]; recipeListTruncated?: boolean; detected?: unknown[] } {
  if (Buffer.byteLength(JSON.stringify(status)) <= budgetBytes) return status;
  const list = status.recipeList.slice();
  while (list.length > 1 && Buffer.byteLength(JSON.stringify({ ...status, recipeList: list })) > budgetBytes) list.pop();
  const out = { ...status, recipeList: list, recipeListTruncated: true };
  const detected = (status.detected ?? []).slice();
  while (detected.length > 0 && Buffer.byteLength(JSON.stringify({ ...out, detected })) > budgetBytes) detected.pop();
  return detected.length === (status.detected ?? []).length ? out : { ...out, detected };
}

// ─── apps this machine already runs (W09) ────────────────────────────────────
//
// The bridge ships the example recipes (recipes/ next to these files). Every
// five minutes it asks each one's detect path on 127.0.0.1, one second at
// most. An app that answers and is not added yet is named in the poll header
// as `detected`, so the web and the phone can offer "Add"; `__add__` copies
// the shipped recipe into ~/.suprema/widgets, where it becomes the user's own
// (trust "yours" until the catalog of W24 can vouch for it). Nothing is
// scanned beyond this fixed list: no port range, no other path.

/** How often the shipped examples are asked whether their app is running. */
export const DETECT_EVERY_MS = 5 * 60_000;
/** A detection round never waits longer than this for one app. */
export const DETECT_TIMEOUT_MS = 1_000;
/** Lines of `detected` in the poll header. */
export const DETECT_MAX_LINES = 4;

/** recipes/ next to these files: apps/bridge/recipes in the repo, dist/recipes once built. */
export function bundledRecipeDir(): string {
  return fileURLToPath(new URL("../recipes/", import.meta.url));
}

/** The shipped examples, each checked like a user's file. Never throws. */
export function loadKnownRecipes(o: { bundledDir?: string } = {}): LoadedRecipe[] {
  const dir = o.bundledDir ?? bundledRecipeDir();
  const out: LoadedRecipe[] = [];
  try {
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue;
      const file = join(dir, name);
      for (const r of loadCached(file, (data) => parseOwnRecipes(data, file, "bundled"))) out.push(r);
    }
  } catch {
    // No recipes/ folder next to the bridge: nothing to detect.
  }
  return out;
}

/** One shipped example by id, whether or not it is added. */
export function findKnownRecipe(recipeId: string, o: { bundledDir?: string } = {}): LoadedRecipe | undefined {
  let list: LoadedRecipe[] = [];
  try { list = loadKnownRecipes(o); } catch { list = []; }
  return list.find((r) => r.recipe.id === recipeId);
}

const knownReach = new Map<string, boolean>(); // id:hash → the app answered last round
let detectRunning = false;

/** A changed example is a new key, so it is asked again. */
function knownKey(r: LoadedRecipe): string {
  return `${r.recipe.id}:${r.hash}`;
}

/** Asks every shipped example that is not added yet (1 s each, all at the same time). */
export async function refreshDetected(o: { home?: string; bundledDir?: string } = {}): Promise<void> {
  if (detectRunning) return; // a round is still going; the next one is five minutes away
  detectRunning = true;
  try {
    const added = new Set(loadRecipes({ home: o.home }).map((r) => r.recipe.id));
    const live = new Set<string>();
    await Promise.all(loadKnownRecipes(o).filter((r) => !added.has(r.recipe.id)).map(async (r) => {
      const key = knownKey(r);
      live.add(key);
      knownReach.set(key, (await probeRecipe(r.recipe, { fetch: reachabilityFetcher, timeoutMs: DETECT_TIMEOUT_MS })).reachable);
    }));
    for (const key of knownReach.keys()) if (!live.has(key)) knownReach.delete(key);
  } catch {
    // A failed round keeps the previous answers.
  } finally {
    detectRunning = false;
  }
}

/**
 * `__add__`: the shipped recipe becomes a file of the user's own. The file
 * keeps its shipped name, so a second tap answers "already added".
 */
function addKnownRecipe(known: LoadedRecipe | undefined, added: LoadedRecipe | undefined, o: RunOptions & { home?: string; started: number }): ActionOutcome {
  if (added) return fail(`${added.recipe.id} is already added`, o.started);
  if (!known) return fail("unknown recipe", o.started);
  const { local } = recipeDirs(o.home);
  const name = basename(known.file);
  const target = join(local, name);
  try {
    if (existsSync(target)) return fail(`${name} already exists in ~/.suprema/widgets`, o.started);
    mkdirSync(local, { recursive: true });
    copyFileSync(known.file, target);
  } catch (e: any) {
    return fail(`could not write ${target}: ${e?.code ?? e?.message ?? e}`, o.started);
  }
  resetRecipeCache();
  return {
    ok: true,
    result: { added: true, recipeId: known.recipe.id, name: known.recipe.name, file: target, trust: "yours" },
    ms: Date.now() - o.started,
  };
}
