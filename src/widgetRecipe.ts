/**
 * Widget recipes, version 1 (Widgets v2, W01).
 *
 * A recipe is DATA: it names one local port on the user's own machine and a
 * list of actions, each an HTTP call to that port. The bridge reads recipes
 * and performs the calls (apps/bridge/src/recipes.ts); it never runs code that
 * comes with a recipe. The relay checks a recipe before it lists it and the
 * bridge checks it again before it uses it, with this one function.
 *
 * Everything here is plain TypeScript with no imports, so the file can be
 * used from the relay and the bridge as it is.
 *
 * The bridge package is also published on its own (supremanode/bridge), where
 * this package does not exist, so apps/bridge/src/widgetRecipe.ts is an exact
 * copy. Change both together; apps/bridge/src/__tests__/recipes.test.ts checks
 * that they are identical.
 */

export const RECIPE_SCHEMA = 1;

/** Limits the validator and the bridge runner share. */
export const RECIPE_LIMITS = {
  idPattern: /^[a-z0-9-]{2,40}$/,
  actionIdPattern: /^[a-z0-9-]{1,40}$/,
  fieldKeyPattern: /^[a-z][a-z0-9_]{0,31}$/,
  maxActions: 12,
  maxQuick: 4,
  maxFields: 16,
  maxStringLength: 200,
  defaultTimeoutS: 60,
  maxTimeoutS: 900,
  maxValueBytes: 100 * 1024,
  maxResponseBytes: 5 * 1024 * 1024,
  maxImageBytes: 3 * 1024 * 1024,
  recipeFileBytes: 64 * 1024,
} as const;

export type InstallManager = "brew" | "apt" | "pip" | "npm" | "docker" | "script";
export type FieldType = "text" | "number" | "select" | "toggle" | "file";
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";
export type ResultType = "text" | "image" | "table" | "file" | "status";

export interface InstallStep {
  manager: InstallManager;
  args: string[];
  /** Manager "script" only: the https address of the script and its SHA-256, both required. */
  scriptUrl?: string;
  sha256?: string;
}

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  /** For "select": the choices, either listed here or fetched with optionsFrom. */
  options?: string[];
  /** For "select": GET this path on the recipe's port and pick the values at `pick` (a dot path). */
  optionsFrom?: { path: string; pick: string };
}

export interface WidgetActionDef {
  id: string;
  label: string;
  /** Shown as a button on the card (at most RECIPE_LIMITS.maxQuick per recipe). */
  quick?: boolean;
  fields: FieldDef[];
  request: {
    method: HttpMethod;
    /** Starts with "/"; "{{key}}" stands for a field's value. */
    path: string;
    query?: Record<string, string>;
    /** JSON; "{{key}}" inside string values stands for a field's value. */
    body?: unknown;
  };
  result: { type: ResultType; from?: string };
  /** Seconds; RECIPE_LIMITS.defaultTimeoutS when left out. */
  timeoutS?: number;
}

export interface WidgetRecipe {
  schema: 1;
  id: string;
  name: string;
  homepage: string;
  maintainer: string;
  /** The one local port this recipe may call. */
  port: number;
  /** Default "/". */
  basePath?: string;
  /** Called to tell whether the widget is running; also used by auto-detect. */
  detect?: { path: string; expectStatus?: number; expectJsonKey?: string };
  /** Present = "Open full app" is allowed. */
  fullApp?: { path: string };
  install?: { macos?: InstallStep; linux?: InstallStep; windows?: InstallStep };
  actions: WidgetActionDef[];
}

export type RecipeValidation = { ok: true; recipe: WidgetRecipe } | { ok: false; errors: string[] };

const PLACEHOLDER = /\{\{([^{}]+)\}\}/g;
const DOT_PATH = /^[A-Za-z_$][\w$]*(\[\])?(\.[A-Za-z_$][\w$]*(\[\])?)*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MANAGERS: InstallManager[] = ["brew", "apt", "pip", "npm", "docker", "script"];
const METHODS: HttpMethod[] = ["GET", "POST", "PUT", "DELETE"];
const RESULT_TYPES: ResultType[] = ["text", "image", "table", "file", "status"];
const FIELD_TYPES: FieldType[] = ["text", "number", "select", "toggle", "file"];
const PLATFORMS = ["macos", "linux", "windows"] as const;

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

/** A request path: absolute, and nothing in it can change the host or leave the port. */
export function isSafePath(p: string): boolean {
  return typeof p === "string" && p.startsWith("/") && p.length <= 500
    && !p.includes("//") && !p.includes("..") && !p.includes("://") && !p.includes("@")
    && !p.includes("%") && !p.includes("\\") && !p.includes("?") && !p.includes("#")
    && !/[\s\x00-\x1f\x7f]/.test(p);
}

/** `{{key}}` names used in a piece of text. */
export function placeholdersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) out.push(m[1].trim());
  return out;
}

function stripPlaceholders(p: string): string {
  return p.replace(PLACEHOLDER, "x");
}

function text(x: unknown, max: number = RECIPE_LIMITS.maxStringLength): string | null {
  return typeof x === "string" && x.trim().length > 0 && x.length <= max && !/[\x00-\x1f\x7f]/.test(x) ? x : null;
}

function checkField(f: unknown, where: string, errors: string[]): void {
  if (!isPlainObject(f)) { errors.push(`${where}: not an object`); return; }
  const key = text(f.key, 40);
  if (!key || !RECIPE_LIMITS.fieldKeyPattern.test(key)) errors.push(`${where}.key: must match ${RECIPE_LIMITS.fieldKeyPattern}`);
  if (!text(f.label, 80)) errors.push(`${where}.label: a short text is required`);
  if (!FIELD_TYPES.includes(f.type as FieldType)) errors.push(`${where}.type: one of ${FIELD_TYPES.join(", ")}`);
  if (f.required !== undefined && typeof f.required !== "boolean") errors.push(`${where}.required: true or false`);
  if (f.type === "select") {
    const listed = Array.isArray(f.options) ? f.options : null;
    const fetched = isPlainObject(f.optionsFrom) ? f.optionsFrom : null;
    if (!listed && !fetched) errors.push(`${where}: a select field needs options or optionsFrom`);
    if (listed && (listed.length === 0 || listed.length > 500 || !listed.every((o) => text(o, 200)))) errors.push(`${where}.options: 1 to 500 short texts`);
    if (fetched) {
      if (!isSafePath(String(fetched.path ?? ""))) errors.push(`${where}.optionsFrom.path: not a safe path`);
      if (!DOT_PATH.test(String(fetched.pick ?? ""))) errors.push(`${where}.optionsFrom.pick: a dot path such as models[].name`);
    }
  } else if (f.options !== undefined || f.optionsFrom !== undefined) {
    errors.push(`${where}: only a select field has options`);
  }
}

function checkAction(a: unknown, i: number, errors: string[]): void {
  const where = `actions[${i}]`;
  if (!isPlainObject(a)) { errors.push(`${where}: not an object`); return; }
  const id = text(a.id, 40);
  if (!id || !RECIPE_LIMITS.actionIdPattern.test(id)) errors.push(`${where}.id: must match ${RECIPE_LIMITS.actionIdPattern}`);
  if (!text(a.label, 80)) errors.push(`${where}.label: a short text is required`);
  if (a.quick !== undefined && typeof a.quick !== "boolean") errors.push(`${where}.quick: true or false`);
  const fields = a.fields;
  if (!Array.isArray(fields) || fields.length > RECIPE_LIMITS.maxFields) { errors.push(`${where}.fields: an array of at most ${RECIPE_LIMITS.maxFields} fields`); return; }
  fields.forEach((f, j) => checkField(f, `${where}.fields[${j}]`, errors));
  const keys = new Set(fields.map((f: any) => f?.key).filter((k: unknown) => typeof k === "string"));
  if (keys.size !== fields.length) errors.push(`${where}.fields: keys must be unique`);

  const req = a.request;
  if (!isPlainObject(req)) { errors.push(`${where}.request: not an object`); return; }
  if (!METHODS.includes(req.method as HttpMethod)) errors.push(`${where}.request.method: one of ${METHODS.join(", ")}`);
  if (typeof req.path !== "string" || !isSafePath(stripPlaceholders(req.path))) errors.push(`${where}.request.path: must start with "/" and contain no "//", "..", "://", "@", "%", "?" or "#"`);
  const used: string[] = typeof req.path === "string" ? placeholdersIn(req.path) : [];
  if (req.query !== undefined) {
    if (!isPlainObject(req.query)) errors.push(`${where}.request.query: an object of strings`);
    else for (const [k, v] of Object.entries(req.query)) {
      if (!RECIPE_LIMITS.fieldKeyPattern.test(k)) errors.push(`${where}.request.query.${k}: not a usable name`);
      if (typeof v !== "string" || v.length > 2000) errors.push(`${where}.request.query.${k}: a string`);
      else used.push(...placeholdersIn(v));
    }
  }
  if (req.body !== undefined) {
    try {
      const encoded = JSON.stringify(req.body);
      if (encoded === undefined || encoded.length > 16 * 1024) errors.push(`${where}.request.body: JSON under 16 KB`);
      else used.push(...placeholdersIn(encoded.replace(/\\./g, "")));
    } catch { errors.push(`${where}.request.body: must be JSON`); }
  }
  for (const name of used) if (!keys.has(name)) errors.push(`${where}: placeholder {{${name}}} names no field of this action`);

  const res = a.result;
  if (!isPlainObject(res)) errors.push(`${where}.result: not an object`);
  else {
    if (!RESULT_TYPES.includes(res.type as ResultType)) errors.push(`${where}.result.type: one of ${RESULT_TYPES.join(", ")}`);
    if (res.from !== undefined && !DOT_PATH.test(String(res.from ?? ""))) errors.push(`${where}.result.from: a dot path such as response or models[].name`);
  }
  if (a.timeoutS !== undefined && !(typeof a.timeoutS === "number" && Number.isInteger(a.timeoutS) && a.timeoutS >= 1 && a.timeoutS <= RECIPE_LIMITS.maxTimeoutS)) {
    errors.push(`${where}.timeoutS: 1 to ${RECIPE_LIMITS.maxTimeoutS}`);
  }
}

function checkInstall(step: unknown, platform: string, errors: string[]): void {
  const where = `install.${platform}`;
  if (!isPlainObject(step)) { errors.push(`${where}: not an object`); return; }
  if (!MANAGERS.includes(step.manager as InstallManager)) { errors.push(`${where}.manager: one of ${MANAGERS.join(", ")}`); return; }
  if (!Array.isArray(step.args) || step.args.length > 50 || !step.args.every((x) => text(x, 200))) errors.push(`${where}.args: up to 50 short texts`);
  if (step.manager === "script") {
    const url = text(step.scriptUrl, 500);
    if (!url || !/^https:\/\/[^\s/]+/.test(url)) errors.push(`${where}.scriptUrl: an https address is required for a script`);
    if (typeof step.sha256 !== "string" || !SHA256.test(step.sha256)) errors.push(`${where}.sha256: 64 hex characters are required for a script`);
  } else if (step.scriptUrl !== undefined || step.sha256 !== undefined) {
    errors.push(`${where}: scriptUrl and sha256 belong to the "script" manager only`);
  }
}

/**
 * Checks a recipe and returns it with its defaults filled in, or every rule it
 * breaks. Never throws.
 */
export function validateRecipe(x: unknown): RecipeValidation {
  const errors: string[] = [];
  if (!isPlainObject(x)) return { ok: false, errors: ["recipe: not an object"] };
  if (x.schema !== RECIPE_SCHEMA) errors.push(`schema: must be ${RECIPE_SCHEMA}`);
  const id = text(x.id, 40);
  if (!id || !RECIPE_LIMITS.idPattern.test(id)) errors.push(`id: must match ${RECIPE_LIMITS.idPattern}`);
  if (!text(x.name, 80)) errors.push("name: a short text is required");
  const homepage = text(x.homepage, 300);
  if (!homepage || !/^https?:\/\/[^\s/]+/.test(homepage)) errors.push("homepage: an http(s) address is required");
  if (!text(x.maintainer, 80)) errors.push("maintainer: a short text is required");
  if (!(typeof x.port === "number" && Number.isInteger(x.port) && x.port >= 1 && x.port <= 65535)) errors.push("port: 1 to 65535");
  if (x.basePath !== undefined && !isSafePath(String(x.basePath ?? ""))) errors.push("basePath: not a safe path");
  if (x.detect !== undefined) {
    const d = x.detect;
    if (!isPlainObject(d)) errors.push("detect: not an object");
    else {
      if (!isSafePath(String(d.path ?? ""))) errors.push("detect.path: not a safe path");
      if (d.expectStatus !== undefined && !(typeof d.expectStatus === "number" && Number.isInteger(d.expectStatus) && d.expectStatus >= 100 && d.expectStatus <= 599)) errors.push("detect.expectStatus: 100 to 599");
      if (d.expectJsonKey !== undefined && !DOT_PATH.test(String(d.expectJsonKey ?? ""))) errors.push("detect.expectJsonKey: a dot path");
    }
  }
  if (x.fullApp !== undefined) {
    if (!isPlainObject(x.fullApp)) errors.push("fullApp: not an object");
    else if (!isSafePath(String(x.fullApp.path ?? ""))) errors.push("fullApp.path: not a safe path");
  }
  if (x.install !== undefined) {
    if (!isPlainObject(x.install)) errors.push("install: not an object");
    else {
      for (const k of Object.keys(x.install)) if (!(PLATFORMS as readonly string[]).includes(k)) errors.push(`install.${k}: one of ${PLATFORMS.join(", ")}`);
      for (const p of PLATFORMS) if (x.install[p] !== undefined) checkInstall(x.install[p], p, errors);
    }
  }
  const actions = x.actions;
  if (!Array.isArray(actions) || actions.length > RECIPE_LIMITS.maxActions) errors.push(`actions: an array of at most ${RECIPE_LIMITS.maxActions}`);
  else {
    actions.forEach((a, i) => checkAction(a, i, errors));
    const ids = actions.map((a: any) => a?.id).filter((v: unknown) => typeof v === "string");
    if (new Set(ids).size !== ids.length) errors.push("actions: ids must be unique");
    const quick = actions.filter((a: any) => a?.quick === true).length;
    if (quick > RECIPE_LIMITS.maxQuick) errors.push(`actions: at most ${RECIPE_LIMITS.maxQuick} quick actions (found ${quick})`);
  }
  if (errors.length) return { ok: false, errors };
  const recipe = x as unknown as WidgetRecipe;
  if (recipe.basePath === undefined) recipe.basePath = "/";
  return { ok: true, recipe };
}
