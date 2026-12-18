/**
 * v4 T31 — what each coding agent's plan has left, read on the user's own machine.
 *
 * One reader per agent, built on `research/agent-usage-signals.md` (v4 T30).
 * The rules of that page apply here:
 *
 * - Files only. No prompt is sent to read a number, and no credential file is
 *   opened. Nothing here can cost the user a request or a cent.
 * - A reader returns `null` when it has nothing true to say. An old limit that
 *   has already reset is nothing: it is not reported.
 * - Only Claude Code and Codex record their plan's windows. pi, OpenCode, Qwen
 *   Code and Goose record what they used, not what is left (`NO_PLAN_WINDOWS`).
 * - The shapes come from the agents' own files and are not documented by their
 *   makers, so every step is optional and a missing field ends the reading.
 *
 * What the bridge can see for Claude Code from files is a limit that was hit:
 * the entry the session log writes with the 429 carries the window and the
 * time it resets. The percentage used *before* that is not in any file.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** One window of a plan: how much of it is used and when it resets. */
export interface UsageWindow {
  /** "5-hour", "weekly", or the window's length in minutes. */
  name: string;
  /** 0–100. */
  usedPct: number;
  /** Unix time in seconds. 0 when the agent did not say. */
  resetsAt: number;
}

/** What one agent's files say right now. */
export interface UsageReading {
  /** Harness id as the relay knows it ("claude-code", "codex"). */
  agent: string;
  /** The plan's name when an agent's plain files say it (none does today). */
  plan?: string;
  windows: UsageWindow[];
  /** When the files were read (ISO). */
  at: string;
  /** Why the windows are known: today only "Limit reached". */
  note?: string;
}

export interface ReaderOptions {
  /** The user's home folder. */
  home?: string;
  /** Now, in milliseconds. */
  now?: number;
}

/** How often the bridge reads the files again. */
export const USAGE_EVERY_MS = 5 * 60_000;
/** Agents whose files record usage but not the plan's windows. */
export const NO_PLAN_WINDOWS: readonly string[] = ["pi", "opencode", "qwen", "goose", "gemini"];

const TAIL_BYTES = 128 * 1024;
const MAX_FILES = 6;
const RECENT_MS = 48 * 3_600_000;
const MAX_WINDOWS = 3;
const MAX_AGENTS = 4;

/** The last complete lines of a file. The first line is dropped unless the file was read whole (it may be cut). */
export function tailLines(file: string, bytes: number = TAIL_BYTES): string[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    if (start > 0) lines.shift();
    return lines.filter((l) => l.trim() !== "");
  } finally {
    closeSync(fd);
  }
}

/** The last line that is JSON and passes `has`, read from the end. */
export function lastJsonLine(lines: string[], has: (o: any) => boolean): any | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith("{")) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === "object" && has(o)) return o;
    } catch { /* a cut or odd line is skipped */ }
  }
  return null;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The newest files under `dirs` (one level each) that changed in the last two days, newest first. */
function newestFiles(dirs: string[], now: number, filter: (name: string) => boolean): string[] {
  const out: { file: string; mtime: number }[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch { continue; }
    for (const name of names) {
      if (!filter(name)) continue;
      const file = join(dir, name);
      try {
        const mtime = statSync(file).mtimeMs;
        if (now - mtime <= RECENT_MS) out.push({ file, mtime });
      } catch { /* vanished or unreadable */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_FILES).map((f) => f.file);
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

/** "five_hour" → "5-hour", "seven_day" → "weekly"; anything else is passed on. */
export function claudeWindowName(rateLimitType: unknown): string {
  if (rateLimitType === "five_hour") return "5-hour";
  if (rateLimitType === "seven_day") return "weekly";
  return typeof rateLimitType === "string" && rateLimitType ? rateLimitType : "limit";
}

/** The window a session-log entry names when the limit was hit, or null. */
export function claudeLimitOf(entry: any): Omit<UsageReading, "agent" | "at"> | null {
  const q = entry?.quotaLimits;
  if (!q || typeof q !== "object") return null;
  if (entry.apiErrorStatus !== 429 && entry.apiError !== "usage_limit_reached" && entry.error !== "rate_limit") return null;
  if (!isNum(q.resetsAt)) return null;
  return { windows: [{ name: claudeWindowName(q.rateLimitType), usedPct: 100, resetsAt: q.resetsAt }], note: "Limit reached" };
}

/** Claude Code: the newest recent session log's limit, while it has not reset yet. */
export function readClaudeCode(o: ReaderOptions = {}): UsageReading | null {
  const home = o.home ?? homedir();
  const now = o.now ?? Date.now();
  const root = join(home, ".claude", "projects");
  if (!existsSync(root)) return null;
  let projects: string[];
  try {
    projects = readdirSync(root).map((n) => join(root, n));
  } catch { return null; }
  const files = newestFiles(projects, now, (n) => n.endsWith(".jsonl"));
  for (const file of files) {
    let entry: any;
    try {
      entry = lastJsonLine(tailLines(file), (e) => e.quotaLimits !== undefined);
    } catch { continue; }
    const limit = claudeLimitOf(entry);
    if (!limit) continue;
    // A limit that has reset says nothing about now.
    if (limit.windows[0].resetsAt * 1000 <= now) return null;
    return { agent: "claude-code", at: new Date(now).toISOString(), ...limit };
  }
  return null;
}

// ─── Codex ───────────────────────────────────────────────────────────────────

/** The window's name: "5-hour" for 300 minutes, "weekly" for 7 days, else its length. */
export function codexWindowName(windowMinutes: unknown): string {
  if (!isNum(windowMinutes)) return "limit";
  if (windowMinutes === 300) return "5-hour";
  if (windowMinutes === 7 * 24 * 60) return "weekly";
  return windowMinutes % 1440 === 0 ? `${windowMinutes / 1440}-day` : `${windowMinutes}m`;
}

/** The windows in a rollout's `rate_limits` object, or null when there are none. */
export function codexWindowsOf(rateLimits: any): UsageWindow[] | null {
  const out: UsageWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = rateLimits?.[key];
    if (!w || typeof w !== "object" || !isNum(w.used_percent)) continue;
    out.push({
      name: codexWindowName(w.window_minutes),
      usedPct: Math.max(0, Math.min(100, Math.round(w.used_percent * 10) / 10)),
      resetsAt: isNum(w.resets_at) ? w.resets_at : 0,
    });
  }
  return out.length ? out.slice(0, MAX_WINDOWS) : null;
}

/** The `rate_limits` of a rollout entry, when it is a token count that carries them. */
export function codexOf(entry: any): UsageWindow[] | null {
  const p = entry?.payload;
  if (entry?.type !== "event_msg" || p?.type !== "token_count") return null;
  return codexWindowsOf(p.rate_limits);
}

/** Codex: the newest recent rollout file's last rate-limit snapshot. */
export function readCodex(o: ReaderOptions = {}): UsageReading | null {
  const home = o.home ?? homedir();
  const now = o.now ?? Date.now();
  const root = join(home, ".codex", "sessions");
  if (!existsSync(root)) return null;
  // Rollouts live by the day they started: sessions/YYYY/MM/DD/rollout-<…>.jsonl.
  const days: string[] = [];
  for (let back = 0; back < 3; back++) {
    const d = new Date(now - back * 86_400_000);
    days.push(join(root, String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"), String(d.getUTCDate()).padStart(2, "0")));
  }
  const files = newestFiles(days, now, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"));
  for (const file of files) {
    let windows: UsageWindow[] | null;
    try {
      const entry = lastJsonLine(tailLines(file), (e) => e.payload?.rate_limits !== undefined);
      windows = codexOf(entry);
    } catch { continue; }
    if (!windows) continue;
    // The snapshot is the server's figure at that response: a window whose reset time has passed is old.
    const live = windows.filter((w) => !w.resetsAt || w.resetsAt * 1000 > now);
    if (!live.length) return null;
    return { agent: "codex", at: new Date(now).toISOString(), windows: live };
  }
  return null;
}

// ─── all agents ──────────────────────────────────────────────────────────────

/** Reads every agent that records its plan's windows. Never throws. */
export function readAll(o: ReaderOptions = {}): UsageReading[] {
  const out: UsageReading[] = [];
  for (const read of [readClaudeCode, readCodex]) {
    try {
      const r = read(o);
      if (r) out.push(r);
    } catch { /* one agent's unreadable folder must not hide another's */ }
  }
  return out;
}

/** A bounded copy for the poll header: at most four agents, three windows each, finite numbers only. */
export function fitUsage(readings: UsageReading[], maxAgents: number = MAX_AGENTS): UsageReading[] {
  const out: UsageReading[] = [];
  for (const r of readings.slice(0, maxAgents)) {
    if (!r || typeof r.agent !== "string") continue;
    const windows = (Array.isArray(r.windows) ? r.windows : []).slice(0, MAX_WINDOWS).filter((w) => w && isNum(w.usedPct) && isNum(w.resetsAt));
    out.push({ agent: String(r.agent).slice(0, 40), ...(r.plan ? { plan: String(r.plan).slice(0, 40) } : {}), windows, at: r.at, ...(r.note ? { note: String(r.note).slice(0, 80) } : {}) });
  }
  return out;
}

/** v4 L02: the nonce of the relay's `x-relay-usage` header (a short hex token), or null when it is absent or not one. */
export function usageAskOf(header: string | null | undefined): string | null {
  return typeof header === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(header) ? header : null;
}
