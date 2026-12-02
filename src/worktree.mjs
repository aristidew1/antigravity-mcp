// Git worktree isolation: an editing run gets its own worktree on a new branch (agy/<id>), so
// parallel runs, and the user's own uncommitted work, never collide. The caller reviews the
// result, then commits it on the branch or discards it.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findGit } from "./jobs.mjs";

function git(cwd, args, emptyHooks) {
  const bin = findGit();
  if (!bin) return { status: 1, stdout: "", stderr: "git was not found on PATH" };
  // The repo's own hooks and fsmonitor never run on our behalf.
  const pre = ["-c", "core.fsmonitor=false", ...(emptyHooks ? ["-c", `core.hooksPath=${emptyHooks}`] : [])];
  const r = spawnSync(bin, [...pre, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return { status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || r.error?.message || "").trim() };
}

const emptyHooksDir = (stateDir) => {
  const d = path.join(stateDir, "empty-hooks");
  fs.mkdirSync(d, { recursive: true });
  return d;
};

/** → { path, branch, repo, base, cwd } | { error } */
export function createWorktree(cwd, stateDir) {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return { error: `isolation "worktree" needs a git repository: ${cwd} is not in one` };
  let repo = path.resolve(top.stdout);
  try {
    repo = fs.realpathSync.native(repo); // the same spelling the folder checks use
  } catch {
    /* keep git's */
  }
  const base = git(repo, ["rev-parse", "HEAD"]);
  if (base.status !== 0) return { error: `isolation "worktree" needs at least one commit in ${repo}` };
  const id = crypto.randomBytes(4).toString("hex");
  const branch = `agy/${id}`;
  const wtPath = path.join(stateDir, "worktrees", `${path.basename(repo)}-${id}`);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const add = git(repo, ["worktree", "add", "-b", branch, wtPath, base.stdout], emptyHooksDir(stateDir));
  if (add.status !== 0) return { error: `git worktree add failed: ${add.stderr}` };
  const sub = path.relative(repo, cwd);
  return { path: wtPath, branch, repo, base: base.stdout, cwd: sub && !sub.startsWith("..") ? path.join(wtPath, sub) : wtPath };
}

/** What the run left in the worktree. */
export function worktreeReport(wt) {
  if (!fs.existsSync(wt.path)) return { ...wt, state: "removed" };
  const status = git(wt.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
  const stat = git(wt.path, ["diff", "--stat", "HEAD"]);
  const head = git(wt.path, ["rev-parse", "HEAD"]);
  const lines = status.stdout ? status.stdout.split(/\r?\n/) : [];
  return {
    path: wt.path,
    branch: wt.branch,
    repo: wt.repo,
    base: wt.base,
    uncommitted_files: lines.length,
    commits_on_branch: head.stdout && head.stdout !== wt.base ? Number(git(wt.path, ["rev-list", "--count", `${wt.base}..HEAD`]).stdout) || 0 : 0,
    diff_stat: stat.stdout.split(/\r?\n/).pop() || "no changes to tracked files",
  };
}

/** Commit everything in the worktree on its branch. → { commit } | { error } */
export function commitWorktree(wt, message, stateDir) {
  if (!fs.existsSync(wt.path)) return { error: "the worktree no longer exists" };
  const add = git(wt.path, ["add", "-A"]);
  if (add.status !== 0) return { error: `git add failed: ${add.stderr}` };
  if (!git(wt.path, ["status", "--porcelain"]).stdout) return { error: "nothing to commit in the worktree" };
  const c = git(
    wt.path,
    ["-c", "user.name=Antigravity agent", "-c", "user.email=agy@localhost", "commit", "--no-verify", "-q", "-m", message],
    emptyHooksDir(stateDir),
  );
  if (c.status !== 0) return { error: `git commit failed: ${c.stderr}` };
  return { commit: git(wt.path, ["rev-parse", "HEAD"]).stdout };
}

/** Remove the worktree and its branch. → { removed: true } | { error } */
export function discardWorktree(wt) {
  if (fs.existsSync(wt.path)) {
    const r = git(wt.repo, ["worktree", "remove", "--force", wt.path]);
    if (r.status !== 0) return { error: `git worktree remove failed: ${r.stderr}` };
  }
  git(wt.repo, ["worktree", "prune"]);
  const b = git(wt.repo, ["branch", "-D", wt.branch]);
  if (b.status !== 0 && !/not found/.test(b.stderr)) return { error: `git branch -D failed: ${b.stderr}` };
  return { removed: true };
}
