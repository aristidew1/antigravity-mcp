// Job lifecycle for `agy --print` runs: queued → running → completed | failed | cancelled.
// Tool calls wait up to wait_seconds, then hand back a job_id so long turns never
// trip the MCP client's request timeout.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseRunOutput, readBackendLabel } from "./agy.mjs";

const IS_WIN = process.platform === "win32";
const tail = (s, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

// ---------- changed files (git repos only) ----------

function gitStatus(cwd) {
  const r = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  if (r.status !== 0) return null;
  return new Set(r.stdout.split(/\r?\n/).filter(Boolean));
}

function gitChanged(before, after) {
  if (!before || !after) return null;
  return [...after].filter((l) => !before.has(l)).map((l) => l.slice(3));
}

// ---------- conversation memory (agy does not remember the model on resume) ----------

export class SessionStore {
  constructor(file) {
    this.file = file;
    this.data = {};
    try {
      this.data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      /* first run */
    }
  }
  get(id) {
    return this.data[id];
  }
  set(id, value) {
    this.data[id] = { ...this.data[id], ...value, updatedAt: Date.now() };
    const entries = Object.entries(this.data).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    this.data = Object.fromEntries(entries.slice(0, 200));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch {
      /* best effort */
    }
  }
}

// ---------- jobs ----------

export class JobManager {
  constructor({ getBin, maxConcurrent = 2, history = 50, log = () => {} }) {
    this.getBin = getBin;
    this.maxConcurrent = maxConcurrent;
    this.history = history;
    this.log = log;
    this.jobs = new Map();
    this.queue = [];
  }

  submit({ args, cwd, meta, runDir, logFile, hardTimeoutMs, onFinish }) {
    const job = {
      id: crypto.randomBytes(4).toString("hex"),
      args,
      cwd,
      meta,
      runDir,
      logFile,
      hardTimeoutMs,
      onFinish,
      backendLabel: null,
      status: "queued",
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      stdout: "",
      stderr: "",
      exitCode: null,
      result: null,
      agyError: null,
      notices: [],
      changedFiles: null,
      errors: [],
    };
    job.done = new Promise((r) => {
      job.resolveDone = r;
    });
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.prune();
    this.pump();
    return job;
  }

  running() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === "running") n++;
    return n;
  }

  pump() {
    while (this.queue.length && this.running() < this.maxConcurrent) this.start(this.queue.shift());
  }

  start(job) {
    job.status = "running";
    job.startedAt = Date.now();
    job.gitBefore = gitStatus(job.cwd);
    this.log(`job ${job.id} start in ${job.cwd}`);
    let child;
    try {
      child = spawn(this.getBin(), job.args, {
        cwd: job.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1" },
      });
    } catch (e) {
      job.errors.push(`spawn failed: ${e.message}`);
      this.finish(job, null);
      return;
    }
    job.child = child;
    // Safety net in case agy ignores its own --print-timeout.
    if (job.hardTimeoutMs) {
      job.killTimer = setTimeout(() => {
        if (job.status !== "running") return;
        job.errors.push(`agy did not stop after its ${Math.round(job.hardTimeoutMs / 1000)}s hard limit and was killed`);
        this.killTree(job);
      }, job.hardTimeoutMs);
    }
    child.stdout.on("data", (d) => {
      job.stdout = tail(job.stdout + d.toString(), 400_000);
    });
    child.stderr.on("data", (d) => {
      job.stderr = tail(job.stderr + d.toString(), 20_000);
    });
    child.on("error", (e) => job.errors.push(`spawn failed: ${e.message}`));
    child.on("close", (code) => this.finish(job, code));
  }

  finish(job, code) {
    job.exitCode = code;
    clearTimeout(job.killTimer);
    const { result, agyError, notices } = parseRunOutput(job.stdout, job.stderr);
    job.result = result;
    job.agyError = agyError;
    job.notices = notices.slice(-10);
    job.changedFiles = gitChanged(job.gitBefore, gitStatus(job.cwd));
    if (job.logFile) job.backendLabel = readBackendLabel(job.logFile);
    if (job.runDir) fs.rm(job.runDir, { recursive: true, force: true }, () => {});
    if (job.status === "running") {
      const ok = code === 0 && result?.status === "SUCCESS" && job.errors.length === 0;
      job.status = ok ? "completed" : "failed";
    }
    try {
      job.onFinish?.(job);
    } catch (e) {
      job.errors.push(`post-processing: ${e.message}`);
    }
    job.finishedAt = Date.now();
    job.child = undefined;
    this.log(`job ${job.id} ${job.status} (exit ${code})`);
    job.resolveDone(job);
    this.pump();
  }

  get(id) {
    return this.jobs.get(String(id || ""));
  }

  list() {
    return [...this.jobs.values()];
  }

  cancel(job) {
    if (job.status === "queued") {
      this.queue = this.queue.filter((j) => j !== job);
      job.status = "cancelled";
      job.finishedAt = Date.now();
      job.resolveDone(job);
      return true;
    }
    if (job.status !== "running" || !job.child) return false;
    job.status = "cancelled";
    this.killTree(job);
    return true;
  }

  /** Stop the job's agy process and everything it started (agy runs subagents and shells). */
  killTree(job) {
    const pid = job.child?.pid;
    if (IS_WIN && pid) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else job.child?.kill("SIGTERM");
  }

  cancelAll() {
    for (const j of this.jobs.values()) this.cancel(j);
  }

  async wait(job, seconds, onTick) {
    const deadline = Date.now() + Math.max(0, seconds) * 1000;
    while (!job.finishedAt && Date.now() < deadline) {
      let timer;
      await Promise.race([job.done, new Promise((r) => (timer = setTimeout(r, Math.min(3000, deadline - Date.now()))))]);
      clearTimeout(timer);
      if (!job.finishedAt) onTick?.(job);
    }
    return job;
  }

  prune() {
    if (this.jobs.size <= this.history) return;
    for (const [id, j] of this.jobs) {
      if (j.finishedAt) this.jobs.delete(id);
      if (this.jobs.size <= this.history) break;
    }
  }
}

/** A private temp folder per run, for agy's log and (for long prompts) the instructions file. */
export function makeRunDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-"));
}
