// v4 T44: a branch of its own for one task, kept until the user decides.
//
// When a task asks for a worktree, the bridge no longer runs it in a detached
// copy that is thrown away afterwards. It adds a branch (`suprema/<time>-<task>`)
// checked out under ~/.suprema/worktrees/<task id>/, runs the agent there, and
// reports the branch with the answer. The branch stays until the user merges it
// into the repository's current branch or discards it. A discarded worktree is
// deleted after KEEP_DAYS days (a daily job), so a wrong tap can be undone.
//
// Every state lives in one JSON file next to the worktree, so the daily job and
// the "merge" / "discard" jobs the relay sends find it again after a restart.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const KEEP_DAYS = 7;
export const DAY_MS = 24 * 60 * 60 * 1000;

export type WorktreeStatus = "kept" | "discarded" | "merging" | "merged" | "conflict" | "missing";

export interface WorktreeState {
  taskId: string;
  repo: string;
  branch: string;
  path: string;
  status: WorktreeStatus;
  createdAt: string;
  updatedAt: string;
  note?: string;
}

/** `execFile` as the bridge uses it (promisified): `{ stdout, stderr }`, or a rejection. */
export type Runner = (cmd: string, args: string[], opts: { cwd: string; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;

export type Opened = { ok: true; branch: string; path: string; reused: boolean } | { ok: false; error: string };
/**
 * audit-S10: the remote for the push report is host and path only. The origin URL may carry
 * credentials (`https://x-access-token:ghs_…@github.com/o/r.git`, `git@github.com:o/r.git`) and the
 * relay passes this text on to the client. A local path is returned as it is.
 */
export function remoteForDisplay(remote: string): string {
  const text = remote.trim();
  if (/^[A-Za-z]:[\\/]/.test(text) || text.includes("\\") || !text.includes(":")) return text;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
    try {
      const url = new URL(text);
      return url.host + url.pathname;
    } catch {
      return text;
    }
  }
  // scp-like: `[user@]host:path`.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(text);
  return scp ? `${scp[1]}/${scp[2]}` : text;
}

/** `push` is set after a push; the relay opens the pull request from it. */
export type Acted = { ok: true; state: WorktreeState; push?: { remote: string; base: string; sha: string } } | { ok: false; error: string; state: WorktreeState | null };
export type WorktreeAction = "merge" | "discard" | "push";

const ID_OK = /^[A-Za-z0-9_-]{1,80}$/;
const STATUSES: WorktreeStatus[] = ["kept", "discarded", "merging", "merged", "conflict", "missing"];

export function root(home: string): string {
  return join(home, ".suprema", "worktrees");
}

export function statePath(home: string, taskId: string): string {
  return join(root(home), `${taskId}.json`);
}

/** The branch a task gets: its time and a piece of its id, nothing the user typed. */
export function branchName(taskId: string, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}`;
  const id = taskId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "task";
  return `suprema/${stamp}-${id}`;
}

function stateOf(raw: unknown): WorktreeState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  if (!ID_OK.test(text(o.taskId)) || !text(o.repo) || !text(o.branch) || !text(o.path)) return null;
  if (!STATUSES.includes(o.status as WorktreeStatus)) return null;
  return {
    taskId: text(o.taskId), repo: text(o.repo), branch: text(o.branch), path: text(o.path),
    status: o.status as WorktreeStatus, createdAt: text(o.createdAt), updatedAt: text(o.updatedAt),
    ...(typeof o.note === "string" ? { note: o.note } : {}),
  };
}

export function readState(home: string, taskId: string): WorktreeState | null {
  if (!ID_OK.test(taskId)) return null;
  const file = statePath(home, taskId);
  if (!existsSync(file)) return null;
  try {
    return stateOf(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function writeState(home: string, s: WorktreeState): void {
  mkdirSync(root(home), { recursive: true });
  writeFileSync(statePath(home, s.taskId), JSON.stringify(s), { mode: 0o600 });
}

export function listStates(home: string): WorktreeState[] {
  const dir = root(home);
  if (!existsSync(dir)) return [];
  const out: WorktreeState[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const s = stateOf(JSON.parse(readFileSync(join(dir, name), "utf8")));
      if (s) out.push(s);
    } catch {
      /* an unreadable file is not a worktree */
    }
  }
  return out;
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n").slice(-3).join(" ").slice(0, 300);

/** Does the branch exist in the repository? */
export async function branchExists(run: Runner, repo: string, branch: string): Promise<boolean> {
  try {
    await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Is a path still a worktree of its repository? */
export async function stillAttached(run: Runner, repo: string, path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  try {
    const r = await run("git", ["worktree", "list", "--porcelain"], { cwd: repo, timeout: 10_000 });
    return r.stdout.split("\n").some((l) => l === `worktree ${path}`);
  } catch {
    return false;
  }
}

/**
 * Add (or take back) the worktree of a task. The agent runs in it; nothing is
 * removed here — that is the user's later choice.
 */
export async function openWorktree(o: { home: string; taskId: string; repo: string; run: Runner; now?: Date }): Promise<Opened> {
  const { home, taskId, repo, run } = o;
  const now = (o.now ?? new Date()).toISOString();
  if (!ID_OK.test(taskId)) return { ok: false, error: "task id is not a name a folder can have" };
  const old = readState(home, taskId);
  const branch = old?.branch ?? branchName(taskId, o.now);
  const path = join(root(home), taskId);
  const exists = await branchExists(run, repo, branch);
  if (old && (await stillAttached(run, repo, path))) {
    const state = { ...old, status: "kept" as WorktreeStatus, updatedAt: now };
    writeState(home, state);
    return { ok: true, branch, path, reused: true };
  }
  try {
    mkdirSync(root(home), { recursive: true });
    if (exists) await run("git", ["worktree", "add", path, branch], { cwd: repo, timeout: 30_000 });
    else await run("git", ["worktree", "add", "-b", branch, path], { cwd: repo, timeout: 30_000 });
  } catch (e) {
    return { ok: false, error: why(e) };
  }
  writeState(home, { taskId, repo, branch, path, status: "kept", createdAt: old?.createdAt ?? now, updatedAt: now });
  return { ok: true, branch, path, reused: exists };
}

function parseList(raw: string): Set<string> {
  return new Set(raw.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)));
}

async function drop(run: Runner, repo: string, s: WorktreeState): Promise<void> {
  try {
    const list = parseList((await run("git", ["worktree", "list", "--porcelain"], { cwd: repo, timeout: 10_000 })).stdout);
    if (list.has(s.path)) await run("git", ["worktree", "remove", "--force", s.path], { cwd: repo, timeout: 30_000 });
  } catch {
    /* the removal below is the back stop */
  }
  try {
    rmSync(s.path, { recursive: true, force: true });
  } catch {
    /* a file the harness still holds goes with the next sweep */
  }
}

/** Merge the branch into the repository's current branch, or mark it discarded. */
export async function actOnWorktree(o: { home: string; taskId: string; action: WorktreeAction; run: Runner; now?: Date }): Promise<Acted> {
  const { home, taskId, action, run } = o;
  const now = (o.now ?? new Date()).toISOString();
  const s = readState(home, taskId);
  if (!s) return { ok: false, error: "this branch is not known on this machine", state: null };
  if (action === "push") return pushBranch(s, run, now);
  if (action === "discard") {
    const state: WorktreeState = { ...s, status: "discarded", updatedAt: now };
    writeState(home, state);
    return { ok: true, state };
  }
  if (s.status === "merged") return { ok: true, state: s };
  const merging: WorktreeState = { ...s, status: "merging", updatedAt: now };
  writeState(home, merging);
  if (!(await stillAttached(run, s.repo, s.path))) {
    const state: WorktreeState = { ...merging, status: "missing", updatedAt: now, note: "The worktree folder is gone; the branch itself is still in the repository." };
    writeState(home, state);
    return { ok: false, error: state.note!, state };
  }
  try {
    await run("git", ["merge", "--no-ff", "--no-edit", s.branch], { cwd: s.repo, timeout: 120_000 });
  } catch (e) {
    try {
      await run("git", ["merge", "--abort"], { cwd: s.repo, timeout: 30_000 });
    } catch {
      /* nothing to abort */
    }
    const state: WorktreeState = { ...merging, status: "conflict", updatedAt: now, note: "The branch and the current branch changed the same lines. Nothing was merged; the branch is still there." };
    writeState(home, state);
    return { ok: false, error: why(e), state };
  }
  await drop(run, s.repo, s);
  try {
    await run("git", ["branch", "-d", s.branch], { cwd: s.repo, timeout: 10_000 });
  } catch {
    /* -d refuses an unmerged branch; that is the safe side */
  }
  const state: WorktreeState = { ...merging, status: "merged", updatedAt: now };
  writeState(home, state);
  return { ok: true, state };
}

/** The git error as git printed it (its first lines: the reason comes before the advice), for the card. */
function whyPush(e: unknown): string {
  const stderr = (e as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : e instanceof Error ? e.message : String(e);
  return text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ").slice(0, 300);
}

/**
 * v4 A03: push the task's branch to `origin` with the user's own git credentials
 * (whatever git on this machine uses; a refusal is reported, never worked around).
 * The branch stays; the relay opens the pull request from what comes back.
 */
export async function pushBranch(s: WorktreeState, run: Runner, now = new Date().toISOString()): Promise<Acted> {
  if (s.status === "merged" || s.status === "discarded") return { ok: false, error: `this branch was already ${s.status}`, state: s };
  if (!(await stillAttached(run, s.repo, s.path))) {
    return { ok: false, error: "The worktree folder is gone; the branch itself is still in the repository.", state: s };
  }
  let remote: string;
  let base: string;
  try {
    remote = remoteForDisplay((await run("git", ["remote", "get-url", "origin"], { cwd: s.path, timeout: 10_000 })).stdout.trim());
    // The branch the repository is on: what the pull request will be opened against.
    base = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: s.repo, timeout: 10_000 })).stdout.trim();
  } catch (e) {
    return { ok: false, error: `Could not find where to push: ${why(e)}`, state: s };
  }
  try {
    await run("git", ["push", "-u", "origin", s.branch], { cwd: s.path, timeout: 120_000 });
  } catch (e) {
    return { ok: false, error: whyPush(e), state: s };
  }
  const sha = await run("git", ["rev-parse", "HEAD"], { cwd: s.path, timeout: 10_000 }).then((r) => r.stdout.trim(), () => "");
  const state: WorktreeState = { ...s, updatedAt: now };
  return { ok: true, state, push: { remote, base: base === "HEAD" ? "" : base, sha } };
}

/** Delete the worktrees that were discarded more than KEEP_DAYS days ago. Returns how many. */export async function sweepWorktrees(o: { home: string; run: Runner; now?: Date }): Promise<number> {
  const nowMs = (o.now ?? new Date()).getTime();
  let removed = 0;
  for (const s of listStates(o.home)) {
    if (s.status !== "discarded") continue;
    const at = Date.parse(s.updatedAt);
    if (!Number.isFinite(at) || nowMs - at < KEEP_DAYS * DAY_MS) continue;
    await drop(o.run, s.repo, s);
    try {
      await o.run("git", ["branch", "-D", s.branch], { cwd: s.repo, timeout: 10_000 });
    } catch {
      /* the branch may already be gone */
    }
    try {
      rmSync(statePath(o.home, s.taskId), { force: true });
    } catch {
      /* retried next day */
    }
    removed++;
  }
  return removed;
}

/** Once a day is enough. */
export function sweepDue(last: number | null, now = Date.now()): boolean {
  return last === null || now - last >= DAY_MS;
}
