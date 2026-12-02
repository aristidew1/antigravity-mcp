// Job lifecycle for `agy --print` runs: queued → running → completed | failed | cancelled.
//
// Every job is saved as <stateDir>/jobs/<id>.json, and agy writes its output to files in a
// private run folder instead of pipes. So a job outlives the server that started it: if the
// server crashes, restarts or its client disconnects, agy keeps running, and the next server
// adopts the job and reads its result from those files.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agyCommand, parseRunOutput, readBackendLabel } from "./agy.mjs";

const IS_WIN = process.platform === "win32";
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const ID_RE = /^[a-f0-9]{8,32}$/;
const tail = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s);
export const isTerminal = (status) => TERMINAL.has(status);

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const readText = (file, max = 400_000) => {
  try {
    return tail(fs.readFileSync(file, "utf8"), max);
  } catch {
    return "";
  }
};

// ---------- changed files (git repos only) ----------

function gitStatus(cwd) {
  const r = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

function gitChanged(before, after) {
  if (!before || !after) return null;
  const old = new Set(before);
  return after.filter((l) => !old.has(l)).map((l) => l.slice(3));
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
    // Another server may have written since we loaded: merge with what is on disk.
    try {
      this.data = { ...JSON.parse(fs.readFileSync(this.file, "utf8")), ...this.data };
    } catch {
      /* first write */
    }
    this.data[id] = { ...this.data[id], ...value, updatedAt: Date.now() };
    const entries = Object.entries(this.data).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    this.data = Object.fromEntries(entries.slice(0, 300));
    writeJson(this.file, this.data);
  }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    /* best effort: the job still works in memory */
  }
}

// ---------- jobs ----------

// Fields written to disk. The argv (which holds the prompt) stays in memory only.
const SAVED = [
  "id", "status", "cwd", "meta", "runDir", "logFile", "outFile", "errFile", "pid", "ownerPid",
  "hardTimeoutMs", "createdAt", "startedAt", "finishedAt", "exitCode", "result", "agyError",
  "notices", "changedFiles", "backendLabel", "errors", "quota", "gitBefore", "stderrTail",
];

export class JobManager {
  constructor({ getBin, stateDir, maxConcurrent = 3, history = 100, log = () => {} }) {
    this.getBin = getBin;
    this.dir = path.join(stateDir, "jobs");
    this.maxConcurrent = maxConcurrent;
    this.history = history;
    this.log = log;
    this.jobs = new Map();
    this.queue = [];
    this.onFinish = null; // set by the tool layer: remembers conversations, attaches quota
    this.onChange = null; // set by the MCP layer: progress for task-augmented calls
  }

  // ----- persistence -----

  file(id) {
    return path.join(this.dir, `${id}.json`);
  }

  save(job) {
    const data = {};
    for (const k of SAVED) data[k] = job[k] ?? null;
    writeJson(this.file(job.id), data);
    this.onChange?.(job);
  }

  readFile(id) {
    if (!ID_RE.test(String(id))) return null;
    try {
      return JSON.parse(fs.readFileSync(this.file(id), "utf8"));
    } catch {
      return null;
    }
  }

  /** Load recent finished jobs, and adopt the unfinished ones whose server is gone. */
  load() {
    let files = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    const records = files
      .map((f) => this.readFile(f.slice(0, -5)))
      .filter(Boolean)
      .sort((a, b) => b.createdAt - a.createdAt);
    for (const [i, rec] of records.entries()) {
      if (!isTerminal(rec.status)) {
        if (!this.ownedElsewhere(rec)) this.adopt(rec);
      } else if (i < this.history) {
        this.jobs.set(rec.id, this.hydrate(rec));
      } else if (i >= this.history * 3) {
        fs.rm(this.file(rec.id), { force: true }, () => {});
      }
    }
  }

  /** True while another live server is responsible for this unfinished job. */
  ownedElsewhere(rec) {
    if (rec.ownerPid === process.pid) return false;
    const age = Date.now() - (rec.startedAt || rec.createdAt);
    return pidAlive(rec.ownerPid) && age < (rec.hardTimeoutMs || 3_600_000) + 300_000;
  }

  hydrate(rec) {
    const job = { ...rec, errors: rec.errors || [], notices: rec.notices || [] };
    job.done = isTerminal(job.status)
      ? Promise.resolve(job)
      : new Promise((r) => {
          job.resolveDone = r;
        });
    return job;
  }

  /** Take over a job whose server died. agy may still be running, detached. */
  adopt(rec) {
    const job = this.hydrate(rec);
    job.ownerPid = process.pid;
    this.jobs.set(job.id, job);
    this.log(`job ${job.id} adopted (was ${job.status}, pid ${job.pid})`);
    if (job.status === "queued") {
      job.errors.push("The server stopped before this job started, so it never ran. Start it again.");
      job.status = "failed";
      this.finish(job, null);
      return job;
    }
    job.errors.push("The server that started this job stopped; this server picked up the result.");
    const deadline = (job.startedAt || job.createdAt) + (job.hardTimeoutMs || 3_600_000);
    const poll = () => {
      if (job.finishedAt) return;
      if (!pidAlive(job.pid)) return this.finish(job, null);
      if (Date.now() > deadline) {
        job.errors.push("agy passed its hard time limit and was killed");
        this.killTree(job);
        return this.finish(job, null);
      }
      job.pollTimer = setTimeout(poll, 1000);
    };
    this.save(job);
    poll();
    return job;
  }

  // ----- lifecycle -----

  submit({ args, cwd, meta, runDir, logFile, hardTimeoutMs }) {
    const job = this.hydrate({
      id: crypto.randomBytes(6).toString("hex"),
      args,
      cwd,
      meta,
      runDir,
      logFile,
      outFile: path.join(runDir, "stdout.txt"),
      errFile: path.join(runDir, "stderr.txt"),
      hardTimeoutMs,
      ownerPid: process.pid,
      status: "queued",
      createdAt: Date.now(),
    });
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.save(job);
    this.prune();
    this.pump();
    return job;
  }

  running() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === "running" && j.ownerPid === process.pid) n++;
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
      const [cmd, argv] = agyCommand(this.getBin(), job.args);
      const out = fs.openSync(job.outFile, "w");
      const err = fs.openSync(job.errFile, "w");
      // Detached, with output in files: agy survives this server, and its result stays readable.
      child = spawn(cmd, argv, {
        cwd: job.cwd,
        stdio: ["ignore", out, err],
        windowsHide: true,
        detached: true,
        env: { ...process.env, NO_COLOR: "1" },
      });
      fs.closeSync(out);
      fs.closeSync(err);
    } catch (e) {
      job.errors.push(`spawn failed: ${e.message}`);
      this.finish(job, null);
      return;
    }
    job.child = child;
    job.pid = child.pid;
    this.save(job);
    // Safety net in case agy ignores its own --print-timeout.
    if (job.hardTimeoutMs) {
      job.killTimer = setTimeout(() => {
        if (job.status !== "running") return;
        job.errors.push(`agy did not stop after its ${Math.round(job.hardTimeoutMs / 1000)}s hard limit and was killed`);
        this.killTree(job);
      }, job.hardTimeoutMs);
    }
    child.on("error", (e) => {
      job.errors.push(`spawn failed: ${e.message}`);
      if (!child.pid) this.finish(job, null);
    });
    child.on("exit", (code) => this.finish(job, code));
  }

  finish(job, code) {
    if (job.finishedAt) return;
    job.exitCode = code;
    clearTimeout(job.killTimer);
    clearTimeout(job.pollTimer);
    const stdout = job.outFile ? readText(job.outFile) : "";
    const stderr = job.errFile ? readText(job.errFile, 20_000) : "";
    const { result, agyError, notices } = parseRunOutput(stdout, stderr);
    job.result = result;
    job.agyError = agyError;
    job.notices = notices.slice(-10);
    job.stderrTail = stderr.slice(-2000);
    job.changedFiles = gitChanged(job.gitBefore, gitStatus(job.cwd));
    if (job.logFile) job.backendLabel = readBackendLabel(job.logFile);
    if (job.runDir) fs.rm(job.runDir, { recursive: true, force: true }, () => {});
    if (job.status === "running") {
      // An adopted job has no exit code: trust agy's own JSON result.
      const exitOk = code === 0 || code === null;
      const ok = exitOk && result?.status === "SUCCESS" && !job.errors.some((e) => !/picked up the result/.test(e));
      job.status = ok ? "completed" : "failed";
    }
    try {
      this.onFinish?.(job);
    } catch (e) {
      job.errors.push(`post-processing: ${e.message}`);
    }
    job.finishedAt = Date.now();
    job.child = undefined;
    this.log(`job ${job.id} ${job.status} (exit ${code})`);
    this.save(job);
    job.resolveDone?.(job);
    this.pump();
  }

  /** A job by id: this server's, or one on disk from an earlier or parallel server. */
  get(id) {
    id = String(id || "");
    const mine = this.jobs.get(id);
    if (mine) return mine;
    const rec = this.readFile(id);
    if (!rec) return undefined;
    if (isTerminal(rec.status)) {
      const job = this.hydrate(rec);
      this.jobs.set(id, job);
      return job;
    }
    if (!this.ownedElsewhere(rec)) return this.adopt(rec);
    return { ...this.hydrate(rec), foreign: true };
  }

  /** Recent jobs from every server that shares this state folder, newest first. */
  list(limit = 50) {
    const byId = new Map();
    let files = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json"));
    } catch {
      /* none yet */
    }
    for (const f of files) {
      const rec = this.readFile(f.slice(0, -5));
      if (rec) byId.set(rec.id, rec);
    }
    for (const [id, j] of this.jobs) byId.set(id, j);
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  cancel(job) {
    if (job.foreign) return false;
    if (job.status === "queued") {
      this.queue = this.queue.filter((j) => j !== job);
      job.status = "cancelled";
      this.finish(job, null);
      return true;
    }
    if (job.status !== "running") return false;
    job.status = "cancelled";
    this.killTree(job);
    if (!job.child) this.finish(job, null); // adopted: no exit event will come
    return true;
  }

  /** Stop the job's agy process and everything it started (agy runs subagents and shells). */
  killTree(job) {
    const pid = job.child?.pid || job.pid;
    if (!pid) return;
    if (IS_WIN) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else {
      try {
        process.kill(-pid, "SIGTERM"); // the whole process group (agy was started detached)
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* already gone */
        }
      }
    }
  }

  cancelAll() {
    for (const j of this.jobs.values()) if (j.ownerPid === process.pid) this.cancel(j);
  }

  async wait(job, seconds, onTick) {
    const deadline = Date.now() + Math.max(0, seconds) * 1000;
    if (job.foreign) {
      // Another server owns it: follow its file.
      while (!isTerminal(job.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(0, deadline - Date.now()))));
        Object.assign(job, this.readFile(job.id) || {});
        onTick?.(job);
      }
      return job;
    }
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

/** A private temp folder per run, for agy's output, its log and (for long prompts) the instructions file. */
export function makeRunDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-"));
}
