// Tool definitions and handlers.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseModels, parseUsage, runAgySync, verifyBackend } from "./agy.mjs";
import { ACCESS_LEVELS, accessAllowed, checkAllowed } from "./config.mjs";
import { isTerminal, makeRunDir, pidAlive, writeJson } from "./jobs.mjs";
import { poolHeadroom, routeModel } from "./routing.mjs";
import { commitWorktree, createWorktree, discardWorktree, worktreeReport } from "./worktree.mjs";

const MAX_INLINE_PROMPT = 20_000; // Windows command lines cap at 32k chars
const CATALOGUE_TTL_MS = 10 * 60_000;
const ACCESS = {
  "read-only": ["--mode", "plan"],
  edit: ["--mode", "accept-edits"],
  // --mode auto is not offered on every account; skipping permissions is what lets shell commands run headless.
  full: ["--dangerously-skip-permissions"],
};
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const POOLS = ["Gemini Models", "Claude and GPT models"];
export const poolOf = (model) => (/^gemini/i.test(model || "") ? POOLS[0] : POOLS[1]);
// Council defaults, strongest first; anything else in the live catalogue is the fallback.
const COUNCIL_PREFERENCE = [
  "gemini-4-neon-high",
  "gemini-pro-orchestrator",
  "gemini-4-carbon-high",
  "claude-opus-5-5-high",
  "claude-opus-5-5-medium",
  "claude-sonnet-5-5-high",
];
const asTask = { taskSupport: "optional" };

const runOptions = {
  cwd: {
    type: "string",
    description: "Absolute path of the workspace folder. Must be inside the allowed folders.",
  },
  effort: { type: "string", enum: EFFORTS, description: "Reasoning effort. Omit for the model default." },
  add_dirs: { type: "array", items: { type: "string" }, description: "Extra folders agy may read (also checked against the allowed folders)." },
  timeout_seconds: { type: "number", description: "Hard limit per agy run (agy --print-timeout). Default 1800." },
  wait_seconds: {
    type: "number",
    description: "Seconds to wait before returning a job_id (0-240, default 50). Ignored when the client runs the call as an MCP task.",
  },
};

export const toolDefinitions = [
  {
    name: "antigravity_task",
    description:
      "Delegate a task to Google Antigravity, running the official Antigravity CLI (`agy --print`) on this computer " +
      "with the user's own Antigravity account. Good for a second opinion or review, a well-scoped implementation, or " +
      "parallel work. Write a self-contained prompt: goal, relevant files, constraints, what to report back. " +
      "Returns the agent's final response, the files it changed, and a conversation_id that continues the same " +
      "conversation. Runs longer than wait_seconds return a job_id: poll it with antigravity_job.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Complete instructions for the Antigravity agent." },
        ...runOptions,
        cwd: { ...runOptions.cwd, description: `${runOptions.cwd.description} Required for a new conversation; when resuming, defaults to the folder it ran in.` },
        model: {
          type: "string",
          description:
            'Model slug from antigravity_models (e.g. gemini-4-neon-high, claude-sonnet-5-5-medium), or "auto" (the default for a ' +
            "new conversation): the strongest model of the quota pool with the most quota left. When resuming, defaults to the " +
            "model the conversation used.",
        },
        prefer: {
          type: "string",
          enum: ["strong", "fast"],
          description: 'With model "auto": pick the strongest (default) or the fastest model of that pool.',
        },
        fallback: {
          type: "boolean",
          description:
            "If the model's quota pool runs out, re-run automatically once with a model from the other pool. Default true " +
            'with model "auto", false otherwise.',
        },
        isolation: {
          type: "string",
          enum: ["none", "worktree"],
          description:
            'worktree: run in a new git worktree on branch agy/<id>, starting from HEAD, so the user\'s checkout and other ' +
            "runs are never touched. Review the result, then commit it on the branch or discard it with antigravity_job. " +
            "Uncommitted changes in cwd are not copied. Default none.",
        },
        access: {
          type: "string",
          enum: ACCESS_LEVELS,
          description:
            "read-only: plan mode, no changes (default). edit: may edit files, shell commands are denied. " +
            "full: every tool auto-approved, including shell commands (use only when the user agreed).",
        },
        sandbox: { type: "boolean", description: "With access full: run with agy's terminal restrictions (--sandbox). Default true." },
        conversation_id: { type: "string", description: "Continue an earlier Antigravity conversation." },
      },
      required: ["prompt"],
    },
    execution: asTask,
  },
  {
    name: "antigravity_council",
    description:
      "Ask several models the same question through Antigravity, in parallel and read-only (e.g. Gemini 4 and Claude, " +
      "which come from different providers and quota pools), then have a judge model compare the answers, check them " +
      "against the files and write one consolidated answer. Use it for reviews, architecture or debugging questions " +
      "where independent opinions are worth the extra quota. Omit models to get one strong model from each pool that " +
      "still has quota.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The question or review request, self-contained." },
        ...runOptions,
        models: {
          type: "array",
          items: { type: "string" },
          description: "2-5 model slugs from antigravity_models. Default: the strongest available model of each quota pool.",
        },
        judge_model: {
          type: "string",
          description: 'Model that writes the consolidated answer. Default: the first council model. "none" skips it.',
        },
      },
      required: ["prompt", "cwd"],
    },
    execution: asTask,
  },
  {
    name: "antigravity_job",
    description:
      "Check on (and optionally wait for, or cancel) a job started by antigravity_task or antigravity_council. Jobs are " +
      "saved on disk, so this works after a server restart and from another session.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "A job_id or council_id." },
        wait_seconds: { type: "number", description: "Wait up to this long for it to finish (0-240, default 30)." },
        cancel: { type: "boolean", description: "Stop the job (for a council: every run in it)." },
        worktree: {
          type: "string",
          enum: ["commit", "discard"],
          description: "For a finished job run with isolation worktree: commit its changes on its agy/<id> branch, or delete the worktree and branch.",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "antigravity_jobs",
    description: "List recent jobs, including those started by earlier or parallel sessions.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Default 20." } } },
  },
  {
    name: "antigravity_models",
    description: "List the models available to the user's Antigravity account, with the remaining quota per model pool.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "antigravity_dashboard",
    description:
      "Start the local read-only dashboard (jobs from every session, live agy logs, quota) and return its URL. " +
      "Give the URL to the user; do not open it yourself.",
    inputSchema: { type: "object", properties: {} },
  },
];

const text = (obj, isError = false) => ({
  content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
  ...(isError ? { isError: true } : {}),
});
const clampWait = (v, d) => Math.min(240, Math.max(0, Number.isFinite(v) ? v : d));
const preview = (s, n = 120) => (s.length > n ? `${s.slice(0, n)}…` : s);

function summarize(job, catalogue) {
  const r = job.result || {};
  const finished = isTerminal(job.status);
  const out = {
    job_id: job.id,
    status: job.status,
    elapsed_seconds: Math.round(((job.finishedAt || Date.now()) - (job.startedAt || job.createdAt)) / 1000),
    conversation_id: r.conversation_id || job.meta.conversationId || null,
    model: job.meta.model || "agy default",
    access: job.meta.access,
    cwd: job.cwd,
  };
  if (job.meta.routing) out.routing = job.meta.routing;
  if (job.meta.retriedFrom) out.fallback_from = job.meta.retriedFrom;
  if (job.meta.worktree) out.worktree = finished ? worktreeReport(job.meta.worktree) : { path: job.meta.worktree.path, branch: job.meta.worktree.branch };
  if (!finished) {
    out.next = `Still ${job.status}. Call antigravity_job with job_id "${job.id}" to wait for it.`;
    if (job.foreign) out.note = "Another running session owns this job; this view follows its saved state.";
    return out;
  }
  out.response = r.response ?? "";
  if (r.error || job.agyError) out.error = r.error || job.agyError?.short_error;

  const v = verifyBackend(job.meta.model, job.backendLabel, catalogue);
  if (v.served_by) out.served_by = v.served_by;
  if (v.state === "misrouted")
    out.misrouted = `Requested ${job.meta.model} but agy's log shows "${v.served_by}"${v.served_model ? ` (${v.served_model})` : ""} answered. Tell the user which model really answered.`;

  if (job.agyError?.status === "RESOURCE_EXHAUSTED") {
    const pool = poolOf(job.meta.model);
    const other = (job.quota || []).find((q) => q.group !== pool && /five hour/i.test(q.window) && q.remaining !== "0%");
    out.quota_exhausted =
      `The user's Antigravity quota for "${pool}" is spent.` +
      (job.meta.retriedAs
        ? ` It was re-run automatically with ${job.meta.retriedAs.model} as job ${job.meta.retriedAs.job_id}.`
        : other
          ? ` "${other.group}" still has ${other.remaining} of its 5-hour limit: retry with a model from that pool.`
          : " Wait for the reset.");
    if (job.quota) out.quota = job.quota;
  }
  if (job.meta.retriedAs) out.retried_as = job.meta.retriedAs;
  if (r.denied_actions?.length) {
    out.denied_actions = r.denied_actions;
    out.denied_note = "These tools were auto-denied (headless mode cannot prompt). Re-run with access full if the user agrees.";
  }
  out.changed_files = job.changedFiles ?? "unknown (cwd is not a git repository)";
  if (r.usage) out.usage = r.usage;
  if (job.notices?.length) out.notices = job.notices;
  if (job.errors?.length) out.errors = job.errors;
  if (job.status === "failed" && !out.error) out.stderr_tail = job.stderrTail || `exit code ${job.exitCode}`;
  if (out.conversation_id) out.next = "Pass conversation_id to antigravity_task to continue this conversation.";
  if (out.worktree?.path && out.worktree.state !== "removed")
    out.next =
      `Review the changes with \`git -C "${out.worktree.path}" diff HEAD\`, then call antigravity_job with worktree "commit" ` +
      `(commits them on ${out.worktree.branch}, ready to merge) or "discard". ${out.next || ""}`.trim();
  return out;
}

export function pickCouncilModels(catalogue, quota) {
  const spent = new Set((quota || []).filter((q) => q.remaining === "0%").map((q) => q.group));
  const usable = catalogue.filter((m) => !spent.has(poolOf(m.model)));
  const rank = (m) => {
    const i = COUNCIL_PREFERENCE.indexOf(m.model);
    return i < 0 ? COUNCIL_PREFERENCE.length : i;
  };
  const picks = [];
  for (const pool of POOLS) {
    const best = usable.filter((m) => poolOf(m.model) === pool).sort((a, b) => rank(a) - rank(b))[0];
    if (best) picks.push(best.model);
  }
  for (const m of [...usable].sort((a, b) => rank(a) - rank(b))) {
    if (picks.length >= 2) break;
    if (!picks.includes(m.model)) picks.push(m.model);
  }
  return picks;
}

export function createToolHandler({ jobs, sessions, getBin, config }) {
  let catalogue = null;
  let catalogueAt = 0;
  /** Live `agy models`, cached; null when agy cannot list them (validation is then skipped). */
  function getCatalogue(fresh = false) {
    if (!fresh && catalogue && Date.now() - catalogueAt < CATALOGUE_TTL_MS) return catalogue;
    try {
      const list = parseModels(runAgySync(getBin(), ["models"], 90_000).stdout);
      if (list.length) {
        catalogue = list;
        catalogueAt = Date.now();
      }
    } catch {
      /* keep the previous list, if any */
    }
    return catalogue;
  }
  let quotaCache = { at: 0, data: null };
  const quotaNow = () => {
    try {
      quotaCache = { at: Date.now(), data: parseUsage(runAgySync(getBin(), ["usage"], 60_000).stdout) };
    } catch {
      quotaCache = { at: Date.now(), data: null };
    }
    return quotaCache.data;
  };
  const quotaRecent = () => (Date.now() - quotaCache.at < 60_000 ? quotaCache.data : quotaNow());
  const summarize_ = (job) => summarize(job, catalogue);
  const councils = new Map();
  const councilFile = (id) => path.join(config.stateDir, "councils", `${id}.json`);
  let dashboard = null;

  // Runs after every job, including jobs adopted after a restart.
  jobs.onFinish = (job) => {
    const id = job.result?.conversation_id;
    if (id)
      sessions.set(id, {
        cwd: job.cwd,
        model: job.meta.model,
        effort: job.meta.effort,
        addDirs: job.meta.addDirs || [],
        worktree: job.meta.worktree || null,
      });
    if (job.agyError?.status !== "RESOURCE_EXHAUSTED") return;
    job.quota = quotaNow();
    // Quota fallback: re-run once with the best model of another pool. Needs the original
    // arguments, which only the server that started the job has (they are not saved to disk).
    if (!job.retryArgs || job.meta.retriedAs || job.status === "cancelled") return;
    const pool = poolOf(job.meta.model);
    const route = routeModel(getCatalogue(), job.quota, { prefer: job.retryArgs.prefer, excludePools: [pool] });
    if (route.error) return job.errors.push(`no fallback: ${route.error}`);
    const r = prepareTask({ ...job.retryArgs, model: route.model, _worktree: job.meta.worktree, _cwd: job.cwd });
    if (r.error) return job.errors.push(`fallback failed: ${r.error}`);
    r.spec.meta.retriedFrom = { job_id: job.id, model: job.meta.model, reason: `quota for "${pool}" is spent` };
    r.spec.meta.routing = `fallback: ${route.reason}`;
    const next = jobs.submit(r.spec);
    job.meta.retriedAs = { job_id: next.id, model: route.model };
    job.retryArgs = null;
  };
  // A queued job may wait a while: check its folders again right before agy starts.
  jobs.beforeStart = (job) => {
    const dirs = [...(job.meta.addDirs || [])];
    if (job.meta.worktree) dirs.push(job.meta.worktree.repo); // the worktree itself is ours; its repo must stay allowed
    else dirs.push(job.cwd);
    for (const d of dirs) {
      const r = checkAllowed(d, config);
      if (r.error) return `refused at start: ${r.error}`;
      if (r.path !== d) return `refused at start: ${d} now resolves to ${r.path}`;
    }
    return null;
  };

  /** Validate a run and build agy's argv. → { error } | { spec } */
  function prepareTask(args) {
    const prompt = String(args.prompt || "").trim();
    if (!prompt) return { error: "prompt is required." };
    const prev = args.conversation_id ? sessions.get(args.conversation_id) || {} : {};

    let cwd;
    let worktree = args._worktree || null;
    if (args._cwd) cwd = args._cwd; // a fallback re-run: same folder as the run it replaces
    else if (!args.cwd && prev.worktree && fs.existsSync(prev.cwd || "")) {
      cwd = prev.cwd; // resuming in the worktree this conversation was given
      worktree = prev.worktree;
    } else {
      if (!args.cwd && !prev.cwd) return { error: "cwd is required for a new conversation (absolute path)." };
      const cwdCheck = checkAllowed(args.cwd || prev.cwd, config);
      if (cwdCheck.error) return { error: `cwd ${cwdCheck.error}` };
      cwd = cwdCheck.path; // agy gets the path that was checked, not the one that was asked for
    }
    if (args.isolation && !["none", "worktree"].includes(args.isolation)) return { error: 'isolation must be "none" or "worktree".' };

    const requested = args.model || prev.model || "auto";
    let model = requested;
    let routing = null;
    if (requested === "auto") {
      const route = routeModel(getCatalogue(), quotaRecent(), { prefer: args.prefer });
      if (route.error) return { error: route.error };
      model = route.model;
      routing = `auto: ${route.model}, the ${route.reason}`;
    }
    const fallback = args.fallback ?? requested === "auto";
    const effort = args.effort || prev.effort;
    const access = args.access || "read-only";
    if (!ACCESS[access]) return { error: `access must be one of ${ACCESS_LEVELS.join(", ")}.` };
    if (!accessAllowed(access, config))
      return { error: `access "${access}" is above this server's limit ("${config.maxAccess}", set by AGY_MCP_MAX_ACCESS or max_access in ${config.configFile}).` };
    if (effort && !EFFORTS.includes(effort)) return { error: `effort must be one of ${EFFORTS.join(", ")}.` };
    const addDirs = [];
    for (const d of new Set([...(prev.addDirs || []), ...(args.add_dirs || [])])) {
      const r = checkAllowed(d, config);
      if (r.error) return { error: `add_dirs: ${r.error}` };
      if (!addDirs.includes(r.path)) addDirs.push(r.path);
    }
    const timeout = Number.isFinite(args.timeout_seconds) && args.timeout_seconds > 0 ? args.timeout_seconds : 1800;

    const flags = ["--output-format", "json", "--print-timeout", `${Math.round(timeout)}s`, ...ACCESS[access]];
    if (access === "full" && args.sandbox !== false) flags.push("--sandbox");
    if (model) flags.push("--model", model);
    if (effort) flags.push("--effort", effort);
    if (args.conversation_id) flags.push("--conversation", args.conversation_id);
    for (const d of addDirs) flags.push("--add-dir", d);

    getBin(); // fail the call itself if agy is missing
    const known = getCatalogue();
    if (model && known && !known.some((m) => m.model === model))
      return { error: `Unknown model "${model}". Available: ${known.map((m) => m.model).join(", ")}` };

    // Last, once everything else is valid, so a refused call leaves no worktree behind.
    if (args.isolation === "worktree" && !worktree) {
      const wt = createWorktree(cwd, config.stateDir);
      if (wt.error) return { error: wt.error };
      cwd = wt.cwd;
      worktree = { path: wt.path, branch: wt.branch, repo: wt.repo, base: wt.base };
    }

    const runDir = makeRunDir();
    const logFile = path.join(runDir, "agy.log");
    flags.push("--log-file", logFile);
    let printArg = prompt;
    if (prompt.length > MAX_INLINE_PROMPT) {
      const file = path.join(runDir, "instructions.md");
      fs.writeFileSync(file, prompt, "utf8");
      flags.push("--add-dir", runDir);
      printArg = `Your complete instructions are in this file. Read all of it first, then follow it exactly: ${file}`;
    }
    // `--print=<prompt>` keeps agy from reading a prompt that starts with "-" as a flag.
    return {
      spec: {
        args: [`--print=${printArg}`, ...flags],
        cwd,
        runDir,
        logFile,
        hardTimeoutMs: (timeout + 90) * 1000,
        fallback,
        meta: {
          model,
          effort,
          access,
          addDirs,
          routing,
          worktree,
          conversationId: args.conversation_id || null,
          councilId: args.councilId || null,
          role: args.role || null,
          promptPreview: preview(prompt),
        },
      },
    };
  }

  /** Wait the way the caller asked: until done for an MCP task, else up to wait_seconds. */
  async function waitFor(job, args, ctx, defaultWait) {
    const tick = (j) => {
      ctx.progress?.(`antigravity job ${j.id}: ${j.status}`);
      ctx.setStatusMessage?.(`agy job ${j.id} is ${j.status}.`);
    };
    const next = (j) => (j.meta?.retriedAs ? jobs.get(j.meta.retriedAs.job_id) : null);
    if (ctx.asTask) {
      // A task ends when the job (and its quota fallback, if any) ends, however long it queued.
      let current = job;
      ctx.onCancel?.(() => jobs.cancel(current));
      ctx.setStatusMessage?.(`agy job ${job.id} is ${job.status}.`);
      const timer = setInterval(() => tick(current), 5000);
      try {
        for (;;) {
          await current.done;
          const n = next(current);
          if (!n) break;
          current = n;
        }
      } finally {
        clearInterval(timer);
      }
      return current;
    }
    const deadline = Date.now() + clampWait(args.wait_seconds, defaultWait) * 1000;
    let current = await jobs.wait(job, (deadline - Date.now()) / 1000, tick);
    for (let n = next(current); n; n = next(current)) current = await jobs.wait(n, Math.max(0, deadline - Date.now()) / 1000, tick);
    return current;
  }

  async function startTask(args, ctx) {
    const clean = { ...args, councilId: undefined, role: undefined, _worktree: undefined, _cwd: undefined };
    const { error, spec } = prepareTask(clean);
    if (error) return text(error, true);
    const submitted = jobs.submit(spec);
    if (spec.fallback) submitted.retryArgs = { ...clean, conversation_id: args.conversation_id };
    const job = await waitFor(submitted, args, ctx, 50);
    const s = summarize_(job);
    return text(s, (job.status === "failed" && !s.response) || job.status === "cancelled");
  }

  // ---------- council ----------

  const COUNCIL_DONE = new Set(["completed", "partial", "failed", "cancelled"]);
  const councilCancelFile = (id) => path.join(config.stateDir, "councils", `${id}.cancel`);

  function saveCouncil(c) {
    const { done, foreign, ...data } = c;
    writeJson(councilFile(c.id), data);
  }

  function readCouncil(id) {
    if (!/^council-[a-f0-9]{8,32}$/.test(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(councilFile(id), "utf8"));
    } catch {
      return null;
    }
  }

  /** A council from memory or disk. One whose server died is finalized from its saved runs. */
  function getCouncil(id) {
    if (councils.has(id)) return councils.get(id);
    const c = readCouncil(id);
    if (!c || COUNCIL_DONE.has(c.status)) return c;
    if (c.ownerPid !== process.pid && pidAlive(c.ownerPid)) return { ...c, foreign: true };
    const members = c.memberIds.map((m) => jobs.get(m)).filter(Boolean);
    const judge = c.judgeId ? jobs.get(c.judgeId) : null;
    if (members.every((j) => isTerminal(j.status)) && (!judge || isTerminal(judge.status))) {
      const answered = members.some((j) => j.status === "completed");
      const synthesized = judge?.status === "completed";
      c.status = !answered ? "failed" : c.judgeModel && !synthesized ? "partial" : "completed";
      if (c.judgeModel && !judge) c.errors = [...(c.errors || []), "The server stopped before the judge ran; only the individual answers are available."];
      c.finishedAt = Date.now();
      saveCouncil(c);
    }
    return c;
  }

  function summarizeCouncil(c) {
    const answer = (id) => {
      const j = jobs.get(id);
      if (!j) return { job_id: id, status: "unknown" };
      const s = summarize_(j);
      return {
        model: s.model,
        job_id: s.job_id,
        status: s.status,
        ...(s.served_by ? { served_by: s.served_by } : {}),
        ...(s.misrouted ? { misrouted: s.misrouted } : {}),
        ...(s.response !== undefined ? { response: s.response } : {}),
        ...(s.error ? { error: s.error } : {}),
        ...(s.quota_exhausted ? { quota_exhausted: s.quota_exhausted } : {}),
      };
    };
    const done = COUNCIL_DONE.has(c.status);
    const out = {
      council_id: c.id,
      status: c.status,
      elapsed_seconds: Math.round(((c.finishedAt || Date.now()) - c.createdAt) / 1000),
      cwd: c.cwd,
      models: c.models,
      answers: c.memberIds.map(answer),
      synthesis: c.judgeId ? answer(c.judgeId) : c.judgeModel ? (done ? null : "pending") : "disabled",
    };
    if (c.status === "partial") out.note = "The models answered but the judge did not produce a synthesis: read the individual answers.";
    if (c.errors?.length) out.errors = c.errors;
    if (c.foreign) out.note = "Another running session owns this council; this view follows its saved state.";
    if (!done) out.next = `Still running. Call antigravity_job with job_id "${c.id}" to wait for it.`;
    return out;
  }

  function judgePrompt(c, members) {
    const answers = members
      .map((j, i) => `### Answer ${i + 1}: ${j.meta.model} (${j.status})\n\n${j.result?.response || j.result?.error || "(no answer)"}`)
      .join("\n\n");
    return [
      "You are the judge of a council of AI models that answered the same task independently, from the workspace you are in.",
      `## The task\n\n${c.prompt}`,
      `## Their answers\n\n${answers}`,
      "## Your job\n\nCompare the answers. Check disputed or surprising claims against the actual files before trusting them. " +
        "Then reply with: (1) Consensus: what they agree on. (2) Disagreements, and who is right, with evidence. " +
        "(3) Errors or omissions you found. (4) Final answer: the best consolidated answer to the task.",
    ].join("\n\n");
  }

  /** → true if the council was running and is now cancelled (or, for another session's council, asked to stop). */
  function cancelCouncil(c) {
    if (COUNCIL_DONE.has(c.status)) return false;
    if (c.foreign) {
      try {
        fs.writeFileSync(councilCancelFile(c.id), String(process.pid));
      } catch {
        /* the member requests below still stop the runs */
      }
    } else c.status = "cancelled";
    for (const id of [...c.memberIds, c.judgeId].filter(Boolean)) {
      const j = jobs.get(id);
      if (j) jobs.cancel(j);
    }
    if (!c.foreign && !c.done) {
      c.finishedAt = Date.now();
      saveCouncil(c);
    }
    return true;
  }

  async function startCouncil(args, ctx) {
    const prompt = String(args.prompt || "").trim();
    if (!prompt) return text("prompt is required.", true);
    const known = getCatalogue();
    let models = [...new Set(args.models || [])];
    if (!models.length) {
      if (!known) return text("agy could not list its models; pass models explicitly.", true);
      models = pickCouncilModels(known, quotaNow());
    }
    if (models.length < 2 || models.length > 5) return text(`A council needs 2 to 5 different models (got ${models.length}).`, true);
    const judgeModel = args.judge_model === "none" ? null : args.judge_model || models[0];
    if (judgeModel && known && !known.some((m) => m.model === judgeModel)) return text(`Unknown judge_model "${judgeModel}".`, true);

    const base = { prompt, cwd: args.cwd, effort: args.effort, add_dirs: args.add_dirs, timeout_seconds: args.timeout_seconds, access: "read-only" };
    const specs = [];
    for (const model of models) {
      const r = prepareTask({ ...base, model, role: "member" });
      if (r.error) {
        for (const s of specs) fs.rm(s.runDir, { recursive: true, force: true }, () => {});
        return text(`${model}: ${r.error}`, true);
      }
      specs.push(r.spec);
    }

    const c = {
      id: `council-${crypto.randomBytes(6).toString("hex")}`,
      kind: "council",
      status: "running",
      ownerPid: process.pid,
      prompt,
      cwd: specs[0].cwd,
      models,
      judgeModel,
      memberIds: [],
      judgeId: null,
      errors: [],
      createdAt: Date.now(),
      finishedAt: null,
    };
    for (const s of specs) {
      s.meta.councilId = c.id;
      c.memberIds.push(jobs.submit(s).id);
    }
    councils.set(c.id, c);
    saveCouncil(c);

    c.done = (async () => {
      let judge = null;
      try {
        const members = c.memberIds.map((id) => jobs.get(id));
        await Promise.all(members.map((j) => j.done));
        if (fs.existsSync(councilCancelFile(c.id))) {
          fs.rmSync(councilCancelFile(c.id), { force: true });
          c.status = "cancelled";
        }
        const answered = members.filter((j) => j.status === "completed");
        if (judgeModel && answered.length && c.status !== "cancelled") {
          if (jobs.closing) c.errors.push("judge: not started because the server is shutting down");
          else {
            const r = prepareTask({ ...base, prompt: judgePrompt(c, members), model: judgeModel, role: "judge" });
            if (r.error) c.errors.push(`judge: ${r.error}`);
            else {
              r.spec.meta.councilId = c.id;
              judge = jobs.submit(r.spec);
              c.judgeId = judge.id;
              saveCouncil(c);
              await judge.done;
              if (judge.status !== "completed")
                c.errors.push(`judge ${judge.status}: ${judge.result?.error || judge.agyError?.short_error || "no synthesis"}`);
            }
          }
        }
        if (c.status !== "cancelled")
          c.status = !answered.length ? "failed" : judgeModel && judge?.status !== "completed" ? "partial" : "completed";
      } catch (e) {
        c.errors.push(`council: ${e.message}`);
        if (c.status !== "cancelled") c.status = "failed";
      } finally {
        c.finishedAt = Date.now();
        saveCouncil(c);
      }
      return c;
    })();

    if (ctx.asTask) ctx.onCancel?.(() => cancelCouncil(c));
    await waitCouncil(c, ctx.asTask ? 7 * 24 * 3600 : clampWait(args.wait_seconds, 60));
    const s = summarizeCouncil(c);
    return text(s, c.status === "failed" || c.status === "cancelled");
  }

  /** Wait for a council: on its promise if this server runs it, else by following its file. */
  async function waitCouncil(c, seconds) {
    if (c.done) {
      let timer;
      await Promise.race([c.done, new Promise((r) => (timer = setTimeout(r, seconds * 1000)))]);
      clearTimeout(timer);
      return c;
    }
    const deadline = Date.now() + seconds * 1000;
    let cur = c;
    while (!COUNCIL_DONE.has(cur.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(0, deadline - Date.now()))));
      cur = getCouncil(c.id) || cur;
    }
    return cur;
  }

  // ---------- dispatch ----------

  return async function callTool(name, args, ctx = {}) {
    switch (name) {
      case "antigravity_task":
        return startTask(args, ctx);
      case "antigravity_council":
        return startCouncil(args, ctx);
      case "antigravity_job": {
        const id = String(args.job_id || "");
        if (id.startsWith("council-")) {
          let c = getCouncil(id);
          if (!c) return text(`Unknown council_id "${id}".`, true);
          if (args.cancel) cancelCouncil(c);
          else c = await waitCouncil(c, clampWait(args.wait_seconds, 30));
          return text(summarizeCouncil(c));
        }
        let job = jobs.get(id);
        if (!job) return text(`Unknown job_id "${id}".`, true);
        // A quota fallback replaced this run: follow it to the run that counts.
        for (let i = 0; i < 5 && job.meta?.retriedAs; i++) job = jobs.get(job.meta.retriedAs.job_id) || job;
        if (args.worktree) {
          const wt = job.meta?.worktree;
          if (!wt) return text("This job did not run in a worktree (isolation was not \"worktree\").", true);
          if (!isTerminal(job.status)) return text("Wait for the job to finish before committing or discarding its worktree.", true);
          if (args.worktree === "commit") {
            const r = commitWorktree(wt, `agy job ${job.id}: ${job.meta.promptPreview || "Antigravity changes"}`, config.stateDir);
            if (r.error) return text(r.error, true);
            return text({
              job_id: job.id,
              branch: wt.branch,
              commit: r.commit,
              worktree: worktreeReport(wt),
              next: `Merge it into the repo with \`git -C "${wt.repo}" merge ${wt.branch}\`, then discard the worktree with antigravity_job worktree "discard".`,
            });
          }
          if (args.worktree === "discard") {
            const r = discardWorktree(wt);
            if (r.error) return text(r.error, true);
            return text({ job_id: job.id, discarded: wt.path, branch_deleted: wt.branch });
          }
          return text('worktree must be "commit" or "discard".', true);
        }
        if (args.cancel) {
          const r = jobs.cancel(job);
          const s = summarize_(job);
          if (r === "requested") s.note = "Cancellation requested from the session that owns this job; it stops within a few seconds.";
          return text(s);
        }
        job = await jobs.wait(job, clampWait(args.wait_seconds, 30), (j) => ctx.progress?.(`antigravity job ${j.id}: ${j.status}`));
        for (let i = 0; i < 5 && job.meta?.retriedAs; i++) {
          const n = jobs.get(job.meta.retriedAs.job_id);
          if (!n) break;
          job = await jobs.wait(n, clampWait(args.wait_seconds, 30), () => {});
        }
        return text(summarize_(job));
      }
      case "antigravity_jobs": {
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
        return text(
          jobs.list(limit).map((j) => ({
            job_id: j.id,
            status: j.status,
            created: new Date(j.createdAt).toISOString(),
            conversation_id: j.result?.conversation_id || j.meta?.conversationId || null,
            model: j.meta?.model || "agy default",
            access: j.meta?.access,
            ...(j.meta?.councilId ? { council_id: j.meta.councilId, role: j.meta.role } : {}),
            cwd: j.cwd,
            prompt: j.meta?.promptPreview,
          })),
        );
      }
      case "antigravity_models": {
        const models = getCatalogue(true);
        if (!models) return text("agy could not list its models (is it installed and signed in?).", true);
        const quota = quotaNow();
        const strong = routeModel(models, quota, { prefer: "strong" });
        const fast = routeModel(models, quota, { prefer: "fast" });
        return text({
          models,
          quota,
          pool_headroom: poolHeadroom(quota),
          auto: { strong: strong.model || strong.error, fast: fast.model || fast.error },
          council_default: pickCouncilModels(models, quota),
        });
      }
      case "antigravity_dashboard": {
        if (!config.dashboard) return text("The dashboard is disabled (AGY_MCP_DASHBOARD=0).", true);
        if (!dashboard) {
          const { startDashboard } = await import("./dashboard.mjs");
          dashboard = await startDashboard({ stateDir: config.stateDir, getBin });
        }
        return text({ url: dashboard.url, note: "Local only (127.0.0.1), read-only. The URL carries an access token: share it only with the user." });
      }
      default:
        return text(`Unknown tool: ${name}`, true);
    }
  };
}
