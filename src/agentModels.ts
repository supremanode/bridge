/**
 * Block S01: the models each agent on this machine can use, for the model picker of a conversation.
 *
 * One list per agent, never mixed: pi's list, Claude Code's, Codex's, an ACP agent's. Pi shows the
 * user's scoped models (`enabledModels` in pi's settings, set with /scoped-models or --models) when
 * there are any, and everything `pi --list-models` prints otherwise. An agent that cannot be read
 * gives an empty list (the app then shows the model the conversation already has).
 *
 * Display data only: nothing here is trusted for billing, and nothing here is secret.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ModelEntry { id: string; label: string }
export interface AgentModels { models: ModelEntry[]; /** True when the list is the user's own shortlist. */ scoped: boolean; source: string }

export const MODELS_MAX = 200;
export const LIST_TIMEOUT_MS = 10_000;
/** The ACP harness prefix (acpHarness.ts has the same constant; it is not imported so the two files do not import each other). */
const ACP_PREFIX = "acp:";
const EMPTY: AgentModels = { models: [], scoped: false, source: "unknown" };

export interface ModelDeps {
  home?: string;
  /** Runs a program and returns its output; throws when it fails or is too slow. */
  run?: (cmd: string, args: string[], timeoutMs: number) => Promise<string>;
  read?: (file: string) => Promise<string>;
}

const defaultRun = (cmd: string, args: string[], timeoutMs: number): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NO_COLOR: "1" } }, (err, stdout, stderr) => (err ? reject(err) : resolve(`${stdout}\n${stderr}`)));
  });

/** The table `pi --list-models` prints: `provider  model  context  max-out  thinking  images`. Log lines and the header are skipped. */
export function parsePiList(text: string): ModelEntry[] {
  const out: ModelEntry[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("[") || /^provider\s+model\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    // A model line has a provider, a model, then the context size ("1M", "200K", "8192").
    if (cols.length < 3 || !/^\d+(\.\d+)?[KMkm]?$/.test(cols[2])) continue;
    const [provider, model] = cols;
    if (!/^[\w.-]+$/.test(provider) || !/^[\w.~:/@+-]+$/.test(model)) continue;
    out.push({ id: `${provider}/${model}`, label: `${model} (${provider})` });
  }
  return out;
}

/** The entries a list of patterns picks: `provider/model` or `model`, with `*` as a wildcard and an optional `:thinking` suffix. */
export function scopeModels(all: ModelEntry[], patterns: string[]): ModelEntry[] {
  const picked: ModelEntry[] = [];
  for (const raw of patterns) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const pattern = raw.trim().replace(/:(off|minimal|low|medium|high|xhigh)$/i, "");
    const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
    for (const m of all) {
      const bare = m.id.slice(m.id.indexOf("/") + 1);
      if ((re.test(m.id) || re.test(bare)) && !picked.some((p) => p.id === m.id)) picked.push(m);
    }
  }
  return picked;
}

async function readJson(file: string, d: ModelDeps): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse(await (d.read ?? ((f) => readFile(f, "utf8")))(file));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

async function piModels(d: ModelDeps): Promise<AgentModels> {
  const home = d.home ?? homedir();
  let all: ModelEntry[];
  try { all = parsePiList(await (d.run ?? defaultRun)("pi", ["--list-models"], LIST_TIMEOUT_MS)); } catch { return { ...EMPTY, source: "pi --list-models failed" }; }
  const settings = await readJson(join(home, ".pi", "agent", "settings.json"), d);
  const enabled = Array.isArray(settings?.enabledModels) ? (settings!.enabledModels as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const scoped = enabled.length ? scopeModels(all, enabled) : [];
  if (scoped.length) return { models: scoped.slice(0, MODELS_MAX), scoped: true, source: "pi enabledModels" };
  return { models: all.slice(0, MODELS_MAX), scoped: false, source: "pi --list-models" };
}

/** Written 20 Dec 2026: Claude Code takes these aliases on `--model` and has no command that lists models. */
const CLAUDE_ALIASES: ModelEntry[] = [
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "haiku", label: "Haiku" },
];

async function claudeModels(d: ModelDeps): Promise<AgentModels> {
  const settings = await readJson(join(d.home ?? homedir(), ".claude", "settings.json"), d);
  const set = typeof settings?.model === "string" && /^[\w.[\]:-]{1,80}$/.test(settings.model) ? settings.model : "";
  const models = [...CLAUDE_ALIASES];
  if (set && !models.some((m) => m.id === set)) models.unshift({ id: set, label: `${set} (your setting)` });
  return { models, scoped: false, source: "fixed aliases" };
}

async function codexModels(d: ModelDeps): Promise<AgentModels> {
  const home = d.home ?? homedir();
  const models: ModelEntry[] = [];
  // Newer Codex versions keep the catalogue they last fetched here; its shape is read defensively.
  const cache = await readJson(join(home, ".codex", "models_cache.json"), d);
  if (Array.isArray(cache?.models)) {
    for (const m of cache!.models as unknown[]) {
      const o = m && typeof m === "object" ? (m as Record<string, unknown>) : {};
      const slug = typeof o.slug === "string" ? o.slug : "";
      if (slug && /^[\w.:-]{1,80}$/.test(slug) && o.visibility !== "hide" && !models.some((x) => x.id === slug)) models.push({ id: slug, label: typeof o.display_name === "string" && o.display_name ? o.display_name.slice(0, 60) : slug });
    }
  }
  // The model set in config.toml is always offered, even when no catalogue was found.
  try {
    const toml = await (d.read ?? ((f) => readFile(f, "utf8")))(join(home, ".codex", "config.toml"));
    const set = /^\s*model\s*=\s*"([\w.:-]{1,80})"/m.exec(toml)?.[1];
    if (set && !models.some((x) => x.id === set)) models.unshift({ id: set, label: `${set} (your setting)` });
  } catch { /* no config */ }
  return { models: models.slice(0, MODELS_MAX), scoped: false, source: models.length ? "codex models_cache.json / config.toml" : "unknown" };
}

/** ACP agents that told us their models in `session/new` (see `noteAcpModels`). */
const acpNoted = new Map<string, ModelEntry[]>();

/** Called when an ACP agent's `session/new` answer carries `models.availableModels`. */
export function noteAcpModels(harness: string, available: unknown): void {
  if (!Array.isArray(available)) return;
  const out: ModelEntry[] = [];
  for (const m of available) {
    const o = m && typeof m === "object" ? (m as Record<string, unknown>) : {};
    const id = typeof o.modelId === "string" ? o.modelId : typeof o.id === "string" ? o.id : "";
    if (id && id.length <= 120 && !out.some((x) => x.id === id)) out.push({ id, label: typeof o.name === "string" && o.name ? o.name.slice(0, 80) : id });
  }
  if (out.length) acpNoted.set(harness, out.slice(0, MODELS_MAX));
}

/** True when this ACP agent advertised `model`, so `session/set_model` is safe to send. */
export function acpAdvertises(harness: string, model: string): boolean {
  return (acpNoted.get(harness) ?? []).some((m) => m.id === model);
}

export function resetAcpModels(): void { acpNoted.clear(); }

/** The models of one agent; never throws. */
export async function modelsFor(harness: string, d: ModelDeps = {}): Promise<AgentModels> {
  try {
    if (harness === "pi") return await piModels(d);
    if (harness === "claude-code") return await claudeModels(d);
    if (harness === "codex") return await codexModels(d);
    if (harness.startsWith(ACP_PREFIX)) {
      const noted = acpNoted.get(harness);
      return noted ? { models: noted, scoped: false, source: "the agent's own list" } : { ...EMPTY, source: "the agent has not listed models yet" };
    }
  } catch { /* fall through */ }
  return EMPTY;
}

/** The lists for every agent this machine runs, by harness id. */
export async function allAgentModels(harnesses: string[], d: ModelDeps = {}): Promise<Record<string, AgentModels>> {
  const out: Record<string, AgentModels> = {};
  await Promise.all([...new Set(harnesses)].map(async (h) => { out[h] = await modelsFor(h, d); }));
  return out;
}

/** The part of the lists the status header carries: ids and labels only, so the header stays small. */
export function modelsForHeader(lists: Record<string, AgentModels>, perAgent = 12): Record<string, { models: ModelEntry[]; scoped: boolean; more?: number }> {
  const out: Record<string, { models: ModelEntry[]; scoped: boolean; more?: number }> = {};
  for (const [h, l] of Object.entries(lists)) {
    if (!l.models.length) continue;
    out[h] = { models: l.models.slice(0, perAgent).map((m) => ({ id: m.id, label: m.label.slice(0, 40) })), scoped: l.scoped, ...(l.models.length > perAgent ? { more: l.models.length - perAgent } : {}) };
  }
  return out;
}
