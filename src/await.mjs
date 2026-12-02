// `await-job`: block until a job (or council) finishes, then report it. Used by the Claude Code
// hook that wakes Claude when a background run ends, so nothing has to poll.
//
//   node src/cli.mjs await-job <job_id|council_id>   wait and print a summary
//   node src/cli.mjs await-job                       read a PostToolUse hook payload on stdin
//
// Exit codes: 0 = nothing to wait for (the tool call already had the result), 2 = finished
// (Claude Code's asyncRewake wakes the model with what this prints on stderr), 1 = error.

import fs from "node:fs";
import path from "node:path";
import { defaultStateDir } from "./config.mjs";

const JOB_DONE = new Set(["completed", "failed", "cancelled"]);
const COUNCIL_DONE = new Set(["completed", "partial", "failed", "cancelled"]);

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** From a hook payload: the id of a run that was still going when the tool returned, if any. */
export function runningIdFrom(payload) {
  const text = JSON.stringify(payload?.tool_response ?? payload ?? "");
  if (!/\\?"status\\?"\s*:\s*\\?"(running|queued)/.test(text)) return null;
  const m = text.match(/\\?"(?:council_id|job_id)\\?"\s*:\s*\\?"((?:council-)?[a-f0-9]{8,32})/);
  return m ? m[1] : null;
}

function describe(stateDir, id) {
  if (id.startsWith("council-")) {
    const c = readJson(path.join(stateDir, "councils", `${id}.json`));
    if (!c) return { done: false };
    if (!COUNCIL_DONE.has(c.status)) return { done: false };
    return { done: true, text: `Antigravity council ${id} finished: ${c.status} (${c.models.join(", ")}).` };
  }
  let job = readJson(path.join(stateDir, "jobs", `${id}.json`));
  for (let i = 0; i < 5 && job?.meta?.retriedAs; i++) job = readJson(path.join(stateDir, "jobs", `${job.meta.retriedAs.job_id}.json`)) || job;
  if (!job || !JOB_DONE.has(job.status)) return { done: false };
  const r = job.result || {};
  const lines = [
    `Antigravity job ${job.id} finished: ${job.status}. Model: ${job.meta?.model || "default"}${job.backendLabel ? ` (served by ${job.backendLabel})` : ""}.`,
  ];
  if (job.id !== id) lines.push(`(It replaced job ${id} after a quota fallback.)`);
  if (r.error || job.agyError) lines.push(`Error: ${r.error || job.agyError?.short_error}`);
  if (Array.isArray(job.changedFiles) && job.changedFiles.length) lines.push(`Changed files: ${job.changedFiles.slice(0, 20).join(", ")}`);
  if (job.meta?.worktree) lines.push(`Worktree: ${job.meta.worktree.path} (branch ${job.meta.worktree.branch})`);
  if (r.response) lines.push(`Response (start): ${r.response.slice(0, 1200)}${r.response.length > 1200 ? "…" : ""}`);
  return { done: true, text: lines.join("\n") };
}

export async function awaitJob(argv) {
  let id = argv[0];
  if (!id) {
    const input = fs.readFileSync(0, "utf8");
    let payload;
    try {
      payload = JSON.parse(input);
    } catch {
      return 0;
    }
    id = runningIdFrom(payload);
    if (!id) return 0; // the call already returned the result
  }
  if (!/^(council-)?[a-f0-9]{8,32}$/.test(id)) {
    process.stderr.write(`not a job id: ${id}\n`);
    return 1;
  }
  const stateDir = defaultStateDir();
  const limit = Date.now() + (Number(process.env.AGY_MCP_AWAIT_TIMEOUT) || 3500) * 1000;
  while (Date.now() < limit) {
    const d = describe(stateDir, id);
    if (d.done) {
      process.stderr.write(`${d.text}\nCall antigravity_job with job_id "${id}" for the full result.\n`);
      return 2;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  process.stderr.write(`Antigravity run ${id} is still running. Call antigravity_job with job_id "${id}" to wait for it.\n`);
  return 2;
}
