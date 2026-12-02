// Job lifecycle for `agy --print` runs: queued → running → completed | failed | cancelled.
//
// Every job is saved as <stateDir>/jobs/<id>.json, and agy writes its output to files in a
// private run folder instead of pipes. So a job outlives the server that started it: if the
// server crashes, restarts or its client disconnects, agy keeps running, and the next server
// adopts the job and reads its result from those files.
//
// Ownership: the server responsible for a job holds <id>.lock (created with O_EXCL). Only the
// owner finishes a job; other sessions follow its file, and ask the owner to cancel through
// <id>.cancel. A lock whose process is gone is stale and can be taken over.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agyCommand, parseRunOutput, readBackendLabel } from "./agy.mjs";

const IS_WIN = process.platform === "win32";
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const ID_RE = /^[a-f0-9]{8,32}$/;
const KEEP_FINISHED_MS = 7 * 24 * 3_600_000;
const STALE_OWNER_MS = 24 * 3_600_000;
const tail = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s);
export const isTerminal = (status) => TERMINAL.has(status);

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const readText = (file, max) => {
  try {
    return tail(fs.readFileSync(file, "utf8"), max);
  } catch {
    return "";
  }
};

/** A run folder this server could have made: <tmpdir>/agy-mcp-XXXXXX. Anything else in a record is ignored. */
export function isRunDir(p) {
  return typeof p === "string" && path.dirname(path.resolve(p)) === path.resolve(os.tmpdir()) && path.basename(p).startsWith("agy-mcp-");
}
const inRunDir = (file, runDir) => isRunDir(runDir) && typeof file === "string" && path.dirname(path.resolve(file)) === path.resolve(runDir);

// ---------- changed files (git repos only) ----------

let gitBin;
/** git from PATH, never from the workspace (Windows looks in the current folder first). */
export function findGit() {
  if (gitBin !== undefined) return gitBin;
  gitBin = null;
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, IS_WIN ? "git.exe" : "git");
    if (fs.existsSync(candidate)) {
      gitBin = candidate;
      break;
    }
  }
  return gitBin;
}

const porcelainPath = (line) => {
  let p = line.slice(3);
  if (p.includes(" -> ")) p = p.split(" -> ").pop();
  return p.startsWith('"') && p.endsWith('"') ? JSON.parse(p) : p;
};

function fingerprint(cwd, rel) {
  try {
    const st = fs.statSync(path.join(cwd, rel));
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "gone";
  }
}

/** `git status` lines plus a size/mtime fingerprint of every dirty file. */
function gitStatus(cwd) {
  const git = findGit();
  if (!git) return null;
  // fsmonitor would run a program configured by the repo: keep it off. No optional locks either.
  const r = spawnSync(git, ["-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=all"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (r.status !== 0) return null;
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  const fp = {};
  for (const l of lines) {
    const p = porcelainPath(l);
    fp[p] = fingerprint(cwd, p);
  }
  return { lines, fp };
}

function gitChanged(before, after, cwd) {
  if (Array.isArray(before)) before = { lines: before, fp: {} }; // records from 0.2.0-pre
  if (!before || !after) return null;
  const changed = new Set();
  const old = new Set(before.lines);
  for (const l of after.lines) {
    const p = porcelainPath(l);
    if (!old.has(l)) changed.add(p);
    else if (before.fp?.[p] !== undefined && before.fp[p] !== fingerprint(cwd, p)) changed.add(p); // edited again
  }
  const now = new Set(after.lines);
  for (const l of before.lines) if (!now.has(l)) changed.add(porcelainPath(l)); // reverted or committed
  return [...changed];
}

// ---------- conversation memory (agy does not remember the model on resume) ----------

export class SessionStore {
  constructor(file) {
    this.file = file;
  }
  read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }
  get(id) {
    return this.read()[id]; // always from disk: other sessions write here too
  }
  set(id, value) {
    const data = this.read();
    data[id] = { ...data[id], ...value, updatedAt: Date.now() };
    const entries = Object.entries(data).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    writeJson(this.file, Object.fromEntries(entries.slice(0, 300)));
  }
}

export function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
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
    this.closing = false;
    this.listeners = []; // called after a job finishes (MCP completion notifications)
    this.onFinish = null; // set by the tool layer: remembers conversations, attaches quota
    this.beforeStart = null; // set by the tool layer: re-checks folders when a queued job starts
    // Cancellation requests from other sessions (<id>.cancel) for the jobs this server owns.
    setInterval(() => {
      for (const job of this.jobs.values()) {
        if (job.foreign || isTerminal(job.status)) continue;
        const req = path.join(this.dir, `${job.id}.cancel`);
        if (fs.existsSync(req)) {
          fs.rmSync(req, { force: true });
          this.cancel(job);
        }
      }
    }, 1500).unref();
  }

  // ----- persistence and ownership -----

  file(id) {
    return path.join(this.dir, `${id}.json`);
  }
  lockFile(id) {
    return path.join(this.dir, `${id}.lock`);
  }

  save(job) {
    const data = {};
    for (const k of SAVED) data[k] = job[k] ?? null;
    if (!writeJson(this.file(job.id), data) && !job.saveWarned) {
      job.saveWarned = true;
      job.errors.push(`could not save the job to ${this.dir}; it will not survive a restart`);
    }
  }

  readFile(id) {
    if (!ID_RE.test(String(id))) return null;
    try {
      const st = fs.lstatSync(this.file(id));
      if (!st.isFile()) return null; // no symlinks in the state folder
      return JSON.parse(fs.readFileSync(this.file(id), "utf8"));
    } catch {
      return null;
    }
  }

  readLock(id) {
    try {
      return JSON.parse(fs.readFileSync(this.lockFile(id), "utf8"));
    } catch {
      return null;
    }
  }

  /** Take ownership of a job. False while another live server holds it. */
  claim(id) {
    const file = this.lockFile(id);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx", mode: 0o600 });
        return true;
      } catch (e) {
        if (e.code !== "EEXIST") return true; // no locking possible here: carry on alone
        const lock = this.readLock(id);
        if (lock?.pid === process.pid) return true;
        if (!lock) {
          // Being written right now, or garbage: give a fresh file the benefit of the doubt.
          try {
            if (Date.now() - fs.statSync(file).mtimeMs < 5000) return false;
          } catch {
            continue;
          }
        } else if (pidAlive(lock.pid) && Date.now() - lock.at < STALE_OWNER_MS) return false;
        // Stale: move it aside atomically (only one claimant can win the rename), then retry.
        const aside = `${file}.stale-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
        try {
          fs.renameSync(file, aside);
          fs.rmSync(aside, { force: true });
        } catch {
          /* someone else moved it first */
        }
      }
    }
    return false;
  }

  release(id) {
    if (this.readLock(id)?.pid === process.pid) fs.rmSync(this.lockFile(id), { force: true });
  }

  /** True while another live server is responsible for this unfinished job. */
  ownedElsewhere(rec) {
    const lock = this.readLock(rec.id);
    const owner = lock?.pid ?? rec.ownerPid;
    if (owner === process.pid) return false;
    return pidAlive(owner) && Date.now() - (lock?.at ?? rec.createdAt) < STALE_OWNER_MS;
  }

  /** Load recent finished jobs, adopt the unfinished ones whose server is gone, prune old records. */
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
      } else if (i >= this.history * 3 && Date.now() - (rec.finishedAt || rec.createdAt) > KEEP_FINISHED_MS) {
        fs.rm(this.file(rec.id), { force: true }, () => {});
      }
    }
  }

  hydrate(rec) {
    const job = { ...rec, errors: rec.errors || [], notices: rec.notices || [] };
    // Never trust paths from a record beyond the run folder layout this server creates.
    if (!isRunDir(job.runDir)) job.runDir = null;
    for (const k of ["outFile", "errFile", "logFile"]) if (job[k] && !inRunDir(job[k], job.runDir)) job[k] = null;
    job.done = isTerminal(job.status)
      ? Promise.resolve(job)
      : new Promise((r) => {
          job.resolveDone = r;
        });
    return job;
  }

  foreignView(rec) {
    return { ...this.hydrate(rec), foreign: true };
  }

  /** Take over a job whose server died. agy may still be running, detached. */
  adopt(rec) {
    if (!this.claim(rec.id)) return this.foreignView(rec);
    rec = this.readFile(rec.id) || rec; // re-read under the lock
    const job = this.hydrate(rec);
    this.jobs.set(job.id, job);
    if (isTerminal(job.status)) {
      this.release(job.id);
      return job;
    }
    job.ownerPid = process.pid;
    this.log(`job ${job.id} adopted (was ${job.status}, pid ${job.pid})`);
    if (job.status === "queued") {
      job.errors.push("The server stopped before this job started, so it never ran. Start it again.");
      job.status = "failed";
      this.finish(job, null);
      return job;
    }
    if (job.status === "running") job.errors.push("The server that started this job stopped; this server picked up the result.");
    const deadline = (job.startedAt || job.createdAt) + (job.hardTimeoutMs || 3_600_000);
    const poll = () => {
      if (job.finishedAt) return;
      if (!pidAlive(job.pid)) return this.finish(job, null);
      if (Date.now() > deadline && !job.killedAt) {
        job.errors.push("agy passed its hard time limit and was killed");
        this.killTree(job);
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
    job.args = args;
    this.claim(job.id);
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.save(job);
    this.prune();
    this.pump();
    return job;
  }

  running() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === "running" && j.child) n++;
    return n;
  }

  pump() {
    while (!this.closing && this.queue.length && this.running() < this.maxConcurrent) this.start(this.queue.shift());
  }

  start(job) {
    const problem = this.beforeStart?.(job);
    if (problem) {
      job.errors.push(problem);
      job.status = "failed";
      return this.finish(job, null);
    }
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
      return this.finish(job, null);
    }
    job.child = child;
    job.pid = child.pid;
    job.args = undefined;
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
    clearTimeout(job.escalateTimer);
    const stdout = job.outFile ? readText(job.outFile, 5_000_000) : "";
    const stderr = job.errFile ? readText(job.errFile, 20_000) : "";
    const { result, agyError, notices } = parseRunOutput(stdout, stderr);
    job.result = result;
    job.agyError = agyError;
    job.notices = notices.slice(-10);
    job.stderrTail = stderr.slice(-2000);
    job.changedFiles = gitChanged(job.gitBefore, gitStatus(job.cwd), job.cwd);
    if (job.logFile) job.backendLabel = readBackendLabel(job.logFile);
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
    this.save(job); // commit the result before the run folder goes away
    if (isRunDir(job.runDir)) fs.rm(job.runDir, { recursive: true, force: true }, () => {});
    this.release(job.id);
    for (const f of this.listeners) {
      try {
        f(job);
      } catch {
        /* a listener never breaks a job */
      }
    }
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
    return this.foreignView(rec);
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
    for (const [id, j] of this.jobs) if (!j.foreign) byId.set(id, j);
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  /** → "cancelled" | "requested" (another session owns it) | false (already finished). */
  cancel(job) {
    if (isTerminal(job.status)) return false;
    if (job.foreign) {
      try {
        fs.writeFileSync(path.join(this.dir, `${job.id}.cancel`), String(process.pid));
        return "requested";
      } catch {
        return false;
      }
    }
    if (job.status === "queued") {
      this.queue = this.queue.filter((j) => j !== job);
      job.status = "cancelled";
      this.finish(job, null);
      return "cancelled";
    }
    job.status = "cancelled";
    this.save(job); // persist the intent before killing
    this.killTree(job);
    // A spawned job finishes on its exit event; an adopted one when its poll sees the process gone.
    if (!job.child && !job.pollTimer) this.finish(job, null);
    return "cancelled";
  }

  /** Stop the job's agy process and everything it started (agy runs subagents and shells). */
  killTree(job) {
    const pid = job.child?.pid || job.pid;
    if (!pid) return;
    job.killedAt = Date.now();
    if (IS_WIN) {
      const r = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8" });
      if (r.status !== 0 && pidAlive(pid)) job.errors.push(`taskkill failed: ${(r.stderr || r.stdout || "").trim()}`);
      return;
    }
    const signal = (sig) => {
      try {
        process.kill(-pid, sig); // the whole process group (agy was started detached)
      } catch {
        try {
          process.kill(pid, sig);
        } catch {
          /* already gone */
        }
      }
    };
    signal("SIGTERM");
    job.escalateTimer = setTimeout(() => pidAlive(pid) && signal("SIGKILL"), 3000);
    job.escalateTimer.unref?.();
  }

  cancelAll() {
    this.closing = true;
    for (const j of this.jobs.values()) if (!j.foreign && !isTerminal(j.status)) this.cancel(j);
  }

  /** Wait for a job. Returns the job to read, which is a newly adopted one if the owner died meanwhile. */
  async wait(job, seconds, onTick) {
    const deadline = Date.now() + Math.max(0, seconds) * 1000;
    while (job.foreign && !isTerminal(job.status) && Date.now() < deadline) {
      // Another server owns it: follow its file, and take over if that server dies.
      await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(0, deadline - Date.now()))));
      const rec = this.readFile(job.id);
      if (!rec) break;
      Object.assign(job, this.hydrate(rec), { foreign: true });
      if (!isTerminal(rec.status) && !this.ownedElsewhere(rec)) {
        const adopted = this.adopt(rec);
        if (!adopted.foreign) return this.wait(adopted, (deadline - Date.now()) / 1000, onTick);
      }
      onTick?.(job);
    }
    while (!job.foreign && !job.finishedAt && Date.now() < deadline) {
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
