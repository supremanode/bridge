import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  actOnWorktree,
  branchName,
  branchExists,
  KEEP_DAYS,
  listStates,
  openWorktree,
  readState,
  sweepDue,
  sweepWorktrees,
  writeState,
  type Runner,
  remoteForDisplay,
} from "../worktrees.js";

const run: Runner = (cmd, args, opts) => promisify(execFile)(cmd, args, { cwd: opts.cwd, timeout: opts.timeout }) as Promise<{ stdout: string; stderr: string }>;

let home = "";
let repo = "";

/** A small repository with one commit, as a user's project would be. */
async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "sn-wt-test-"));
  await run("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await run("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await run("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "one\n");
  await run("git", ["add", "."], { cwd: dir });
  await run("git", ["commit", "-q", "-m", "first"], { cwd: dir });
  return dir;
}

const read = (p: string) => readFileSync(p, "utf8");

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "sn-wt-home-"));
  repo = await makeRepo();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("the branch of a task (v4 T44)", () => {
  it("is named by its time and its id, never by what the user typed", () => {
    expect(branchName("ab12cd34-rest", new Date("2026-12-12T10:05:00Z"))).toBe("suprema/20261212-1005-ab12cd34");
    expect(branchName("x y/../../etc", new Date("2026-01-02T03:04:00Z"))).toBe("suprema/20260102-0304-xyetc");
    expect(branchName("", new Date("2026-01-02T03:04:00Z"))).toBe("suprema/20260102-0304-task");
  });

  it("is added under the home folder, used by the task, and kept", async () => {
    const o = await openWorktree({ home, taskId: "task-1", repo, run });
    expect(o).toMatchObject({ ok: true, reused: false, branch: branchName("task-1") });
    if (!o.ok) return;
    const s = readState(home, "task-1")!;
    expect(s).toMatchObject({ taskId: "task-1", repo, branch: o.branch, path: o.path, status: "kept" });
    expect(o.path).toBe(join(home, ".suprema", "worktrees", "task-1"));
    expect(existsSync(join(o.path, "a.txt"))).toBe(true);
    const branch = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: o.path })).stdout.trim();
    expect(branch).toBe(o.branch);
    expect(await branchExists(run, repo, o.branch)).toBe(true);
    // The agent changes something in the branch only.
    writeFileSync(join(o.path, "a.txt"), "one\ntwo\n");
    await run("git", ["add", "."], { cwd: o.path });
    await run("git", ["commit", "-q", "-m", "in the branch"], { cwd: o.path });
    expect(read(join(repo, "a.txt"))).toBe("one\n");
    expect(read(join(o.path, "a.txt"))).toBe("one\ntwo\n");
  });

  it("is taken back when the same task runs again", async () => {
    const first = await openWorktree({ home, taskId: "task-2", repo, run });
    const again = await openWorktree({ home, taskId: "task-2", repo, run });
    expect(first).toMatchObject({ ok: true, reused: false });
    expect(again).toMatchObject({ ok: true, reused: true });
    if (!first.ok || !again.ok) return;
    expect(again.branch).toBe(first.branch);
    expect(again.path).toBe(first.path);
    expect(listStates(home)).toHaveLength(1);
  });

  it("is not opened for a task id that is not a folder name", async () => {
    const o = await openWorktree({ home, taskId: "../escape", repo, run });
    expect(o).toEqual({ ok: false, error: "task id is not a name a folder can have" });
    expect(listStates(home)).toEqual([]);
  });

  it("says why when the folder is not a repository", async () => {
    const plain = mkdtempSync(join(tmpdir(), "sn-wt-plain-"));
    try {
      const o = await openWorktree({ home, taskId: "task-3", repo: plain, run });
      expect(o.ok).toBe(false);
      if (!o.ok) expect(o.error.length).toBeGreaterThan(0);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("what the user decides later (v4 T44)", () => {
  async function branchWithAChange(taskId: string): Promise<string> {
    const o = await openWorktree({ home, taskId, repo, run });
    if (!o.ok) throw new Error(o.error);
    writeFileSync(join(o.path, "b.txt"), "from the task\n");
    await run("git", ["add", "."], { cwd: o.path });
    await run("git", ["commit", "-q", "-m", "the task's change"], { cwd: o.path });
    return o.path;
  }

  it("merge brings the change into the current branch and removes the worktree", async () => {
    const path = await branchWithAChange("task-10");
    const r = await actOnWorktree({ home, taskId: "task-10", action: "merge", run });
    expect(r.ok).toBe(true);
    expect(r.state).toMatchObject({ status: "merged" });
    expect(existsSync(join(repo, "b.txt"))).toBe(true);
    expect(existsSync(path)).toBe(false);
    const s = readState(home, "task-10")!;
    expect(await branchExists(run, repo, s.branch)).toBe(false);
  });

  it("a conflict leaves both branches as they were and says so", async () => {
    const path = await branchWithAChange("task-11");
    const branch = readState(home, "task-11")!.branch;
    // The same line changes on main after the branch was made.
    writeFileSync(join(repo, "a.txt"), "one\nmain's line\n");
    await run("git", ["add", "."], { cwd: repo });
    await run("git", ["commit", "-q", "-m", "on main"], { cwd: repo });
    writeFileSync(join(path, "a.txt"), "one\nthe branch's line\n");
    await run("git", ["add", "."], { cwd: path });
    await run("git", ["commit", "-q", "-m", "in the branch"], { cwd: path });

    const r = await actOnWorktree({ home, taskId: "task-11", action: "merge", run });
    expect(r.ok).toBe(false);
    expect(r.state).toMatchObject({ status: "conflict" });
    expect(r.state?.note).toContain("Nothing was merged");
    expect(existsSync(path)).toBe(true);
    expect(await branchExists(run, repo, branch)).toBe(true);
    expect(read(join(repo, "a.txt"))).toBe("one\nmain's line\n");
    expect(existsSync(join(repo, "b.txt"))).toBe(false);
  });

  it("discard keeps the branch for a week, then it goes", async () => {
    const path = await branchWithAChange("task-12");
    const branch = readState(home, "task-12")!.branch;
    const at = new Date("2026-12-12T10:00:00Z");
    // The discard is dated here too, so the test does not depend on the day it runs.
    const d = await actOnWorktree({ home, taskId: "task-12", action: "discard", run, now: at });
    expect(d).toMatchObject({ ok: true, state: { status: "discarded" } });
    expect(existsSync(path)).toBe(true);

    const day = (n: number) => new Date(at.getTime() + n * 24 * 60 * 60 * 1000);
    expect(await sweepWorktrees({ home, run, now: day(KEEP_DAYS - 1) })).toBe(0);
    expect(existsSync(path)).toBe(true);
    expect(await sweepWorktrees({ home, run, now: day(KEEP_DAYS) })).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(readState(home, "task-12")).toBeNull();
    expect(await branchExists(run, repo, branch)).toBe(false);
    expect(await sweepWorktrees({ home, run, now: day(KEEP_DAYS + 1) })).toBe(0);
  });

  it("a kept branch is never swept", async () => {
    await branchWithAChange("task-13");
    expect(await sweepWorktrees({ home, run, now: new Date("2027-06-01T00:00:00Z") })).toBe(0);
    expect(readState(home, "task-13")).toMatchObject({ status: "kept" });
  });

  it("answers for a task this machine never had", async () => {
    const r = await actOnWorktree({ home, taskId: "nope", action: "merge", run });
    expect(r).toEqual({ ok: false, error: "this branch is not known on this machine", state: null });
  });

  it("merge when the folder is gone says the branch is still there", async () => {
    const o = await openWorktree({ home, taskId: "task-14", repo, run });
    if (!o.ok) throw new Error(o.error);
    await run("git", ["worktree", "remove", "--force", o.path], { cwd: repo });
    const r = await actOnWorktree({ home, taskId: "task-14", action: "merge", run });
    expect(r.ok).toBe(false);
    expect(r.state).toMatchObject({ status: "missing" });
    expect(await branchExists(run, repo, o.branch)).toBe(true);
  });

  it("the sweep runs once a day", () => {
    expect(sweepDue(null, 1_000)).toBe(true);
    expect(sweepDue(1_000, 1_000 + 23 * 60 * 60 * 1000)).toBe(false);
    expect(sweepDue(1_000, 1_000 + 24 * 60 * 60 * 1000)).toBe(true);
  });

  it("a state file that cannot be read is not a worktree", () => {
    writeState(home, { taskId: "task-15", repo, branch: "suprema/x", path: "/nowhere", status: "kept", createdAt: "x", updatedAt: "x" });
    writeFileSync(join(home, ".suprema", "worktrees", "junk.json"), "{not json");
    expect(readState(home, "task-15")).toMatchObject({ branch: "suprema/x" });
    expect(readState(home, "junk")).toBeNull();
    expect(listStates(home).map((s) => s.taskId)).toEqual(["task-15"]);
  });
});

describe("the pull request's first step: the push (v4 A03)", () => {
  /** A branch with a commit, and a bare repository as its `origin`. */
  async function branchWithOrigin(taskId: string): Promise<{ path: string; branch: string; origin: string }> {
    const origin = mkdtempSync(join(tmpdir(), "sn-wt-origin-"));
    await run("git", ["init", "-q", "--bare", "-b", "main", origin], { cwd: origin });
    await run("git", ["remote", "add", "origin", origin], { cwd: repo });
    const o = await openWorktree({ home, taskId, repo, run });
    if (!o.ok) throw new Error(o.error);
    writeFileSync(join(o.path, "b.txt"), "from the task\n");
    await run("git", ["add", "."], { cwd: o.path });
    await run("git", ["commit", "-q", "-m", "the task's change"], { cwd: o.path });
    return { path: o.path, branch: o.branch, origin };
  }

  it("pushes the branch to origin with the machine's own git, and says where it went", async () => {
    const { branch, origin } = await branchWithOrigin("task-20");
    const r = await actOnWorktree({ home, taskId: "task-20", action: "push", run });
    expect(r.ok).toBe(true);
    if (!r.ok || !r.push) throw new Error("no push report");
    expect(r.push.remote).toBe(origin);
    expect(r.push.base).toBe("main");
    expect(r.push.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(r.state.status).toBe("kept");
    // The branch is on the remote now, at the same commit.
    const onRemote = await run("git", ["rev-parse", `refs/heads/${branch}`], { cwd: origin });
    expect(onRemote.stdout.trim()).toBe(r.push.sha);
    // The task's folder still has the branch: nothing was merged or removed.
    expect(existsSync(join(repo, "b.txt"))).toBe(false);
  });

  it("shows a push git refused as git said it, and tries nothing else", async () => {
    const { branch } = await branchWithOrigin("task-21");
    const nowhere = join(home, "no-such-remote.git");
    await run("git", ["remote", "set-url", "origin", nowhere], { cwd: repo });
    const calls: string[][] = [];
    const seen: Runner = (cmd, args, opts) => {
      calls.push(args);
      return run(cmd, args, opts);
    };
    const r = await actOnWorktree({ home, taskId: "task-21", action: "push", run: seen });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("should have failed");
    expect(r.error).toContain("does not appear to be a git repository");
    expect(r.state).toMatchObject({ status: "kept", branch });
    // Only git was asked, and only once to push: no retry, no other remote, no force.
    expect(calls.filter((a) => a[0] === "push")).toEqual([["push", "-u", "origin", branch]]);
    expect(calls.every((a) => a[0] !== "config")).toBe(true);
  });

  it("says so when the repository has no origin", async () => {
    await branchWithOrigin("task-22");
    await run("git", ["remote", "remove", "origin"], { cwd: repo });
    const r = await actOnWorktree({ home, taskId: "task-22", action: "push", run });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("should have failed");
    expect(r.error).toContain("Could not find where to push");
    expect(r.error).toContain("origin");
  });

  it("does not push a branch that was merged or discarded", async () => {
    const { path } = await branchWithOrigin("task-23");
    await actOnWorktree({ home, taskId: "task-23", action: "discard", run });
    rmSync(path, { recursive: true, force: true });
    const r = await actOnWorktree({ home, taskId: "task-23", action: "push", run });
    expect(r).toMatchObject({ ok: false, error: "this branch was already discarded" });
  });
});

describe("the push report names the remote without its credentials (audit-S10)", () => {
  it("host and path only: userinfo and scheme go, scp-like remotes become host/path", () => {
    expect(remoteForDisplay("https://x-access-token:ghs_secret@github.com/org/repo.git")).toBe("github.com/org/repo.git");
    expect(remoteForDisplay("https://org@github.com/org/repo.git")).toBe("github.com/org/repo.git");
    expect(remoteForDisplay("ssh://git@github.com/org/repo.git")).toBe("github.com/org/repo.git");
    expect(remoteForDisplay("https://github.com/org/repo.git")).toBe("github.com/org/repo.git");
    expect(remoteForDisplay("git@github.com:org/repo.git")).toBe("github.com/org/repo.git");
    expect(remoteForDisplay("github.com:org/repo.git")).toBe("github.com/org/repo.git");
  });
  it("a local path is the remote itself and stays as it is", () => {
    expect(remoteForDisplay("/tmp/sn-wt-origin-abc123")).toBe("/tmp/sn-wt-origin-abc123");
    expect(remoteForDisplay("file:///tmp/sn-wt-origin-abc123")).toBe("/tmp/sn-wt-origin-abc123");
    expect(remoteForDisplay("C:\\Users\\me\\repo")).toBe("C:\\Users\\me\\repo");
    expect(remoteForDisplay("C:/Users/me/repo")).toBe("C:/Users/me/repo");
  });
  it("a push to a bare local repository still reports it as it is", async () => {
    const origin = mkdtempSync(join(tmpdir(), "sn-wt-origin-"));
    await run("git", ["init", "-q", "--bare", "-b", "main", origin], { cwd: origin });
    await run("git", ["remote", "add", "origin", origin], { cwd: repo });
    const o = await openWorktree({ home, taskId: "task-24", repo, run });
    if (!o.ok) throw new Error(o.error);
    writeFileSync(join(o.path, "c.txt"), "from the task\n");
    await run("git", ["add", "."], { cwd: o.path });
    await run("git", ["commit", "-q", "-m", "the task's change"], { cwd: o.path });
    const r = await actOnWorktree({ home, taskId: "task-24", action: "push", run });
    expect(r).toMatchObject({ ok: true, push: { remote: origin } });
  });
});
