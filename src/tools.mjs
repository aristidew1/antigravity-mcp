// Tool definitions and handlers.

import fs from "node:fs";
import path from "node:path";
import { parseModels, parseUsage, runAgySync, verifyBackend } from "./agy.mjs";
import { makeRunDir } from "./jobs.mjs";

const MAX_INLINE_PROMPT = 20_000; // Windows command lines cap at 32k chars
const CATALOGUE_TTL_MS = 10 * 60_000;
const poolOf = (model) => (/^gemini/i.test(model || "") ? "Gemini Models" : "Claude and GPT models");
const ACCESS = {
  "read-only": ["--mode", "plan"],
  edit: ["--mode", "accept-edits"],
  // --mode auto is not offered on every account; skipping permissions is what lets shell commands run headless.
  full: ["--dangerously-skip-permissions"],
};
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const toolDefinitions = [
  {
    name: "antigravity_task",
    description:
      "Delegate a task to Google Antigravity, running the official Antigravity CLI (`agy --print`) on this computer " +
      "with the user's own Antigravity account. Good for a second opinion or review, a well-scoped implementation, or " +
      "parallel work. Write a self-contained prompt: goal, relevant files, constraints, what to report back. " +
      "Returns the agent's final response plus a conversation_id that continues the same conversation. " +
      "Runs longer than wait_seconds return a job_id — poll it with antigravity_job.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Complete instructions for the Antigravity agent." },
        cwd: {
          type: "string",
          description:
            "Absolute path of the workspace folder. Required for a new conversation; when resuming, defaults to the folder it ran in.",
        },
        model: {
          type: "string",
          description:
            "Model slug from antigravity_models (e.g. gemini-4-neon-high, claude-sonnet-5-5-medium). Omit for agy's default; " +
            "when resuming, defaults to the model the conversation used.",
        },
        effort: { type: "string", enum: EFFORTS, description: "Reasoning effort. Omit for the model default." },
        access: {
          type: "string",
          enum: Object.keys(ACCESS),
          description:
            "read-only: plan mode, no changes (default). edit: may edit files, shell commands are denied. " +
            "full: every tool auto-approved, including shell commands (use only when the user agreed).",
        },
        sandbox: {
          type: "boolean",
          description: "With access full: run with agy's terminal restrictions (--sandbox). Default true.",
        },
        add_dirs: { type: "array", items: { type: "string" }, description: "Extra folders to add to the workspace." },
        conversation_id: { type: "string", description: "Continue an earlier Antigravity conversation." },
        timeout_seconds: {
          type: "number",
          description: "Hard limit for the run (agy --print-timeout). Default 1800.",
        },
        wait_seconds: { type: "number", description: "Seconds to wait before returning a job_id (0-240, default 50)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "antigravity_job",
    description: "Check on (and optionally wait for, or cancel) a job started by antigravity_task.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        wait_seconds: { type: "number", description: "Wait up to this long for it to finish (0-240, default 30)." },
        cancel: { type: "boolean", description: "Stop the job." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "antigravity_jobs",
    description: "List recent jobs started by this server.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "antigravity_models",
    description: "List the models available to the user's Antigravity account, with the remaining quota per model group.",
    inputSchema: { type: "object", properties: {} },
  },
];

const text = (obj, isError = false) => ({
  content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
  ...(isError ? { isError: true } : {}),
});
const clampWait = (v, d) => Math.min(240, Math.max(0, Number.isFinite(v) ? v : d));

function summarize(job, catalogue) {
  const r = job.result || {};
  const finished = Boolean(job.finishedAt);
  const out = {
    job_id: job.id,
    status: job.status,
    elapsed_seconds: Math.round(((job.finishedAt || Date.now()) - (job.startedAt || job.createdAt)) / 1000),
    conversation_id: r.conversation_id || job.meta.conversationId || null,
    model: job.meta.model || "agy default",
    access: job.meta.access,
    cwd: job.cwd,
  };
  if (!finished) {
    out.next = `Still ${job.status}. Call antigravity_job with job_id "${job.id}" to wait for it.`;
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
      (other ? ` "${other.group}" still has ${other.remaining} of its 5-hour limit: retry with a model from that pool.` : " Wait for the reset.");
    if (job.quota) out.quota = job.quota;
  }
  if (r.denied_actions?.length) {
    out.denied_actions = r.denied_actions;
    out.denied_note = "These tools were auto-denied (headless mode cannot prompt). Re-run with access full if the user agrees.";
  }
  out.changed_files = job.changedFiles ?? "unknown (cwd is not a git repository)";
  if (r.usage) out.usage = r.usage;
  if (job.notices.length) out.notices = job.notices;
  if (job.errors.length) out.errors = job.errors;
  if (job.status === "failed" && !out.error) out.stderr_tail = job.stderr.slice(-2000) || `exit code ${job.exitCode}`;
  if (out.conversation_id) out.next = "Pass conversation_id to antigravity_task to continue this conversation.";
  return out;
}

export function createToolHandler({ jobs, sessions, getBin }) {
  let catalogue = null;
  let catalogueAt = 0;
  /** Live `agy models`, cached; null when agy cannot list them (validation is then skipped). */
  function getCatalogue() {
    if (catalogue && Date.now() - catalogueAt < CATALOGUE_TTL_MS) return catalogue;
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
  const quotaNow = () => {
    try {
      return parseUsage(runAgySync(getBin(), ["usage"], 60_000).stdout);
    } catch {
      return null;
    }
  };
  const summarize_ = (job) => summarize(job, catalogue);

  return async function callTool(name, args, ctx) {
    switch (name) {
      case "antigravity_task":
        return startTask(args, ctx);
      case "antigravity_job": {
        const job = jobs.get(args.job_id);
        if (!job) return text(`Unknown job_id "${args.job_id}" (jobs do not survive a server restart).`, true);
        if (args.cancel) {
          jobs.cancel(job);
          return text(summarize_(job));
        }
        await jobs.wait(job, clampWait(args.wait_seconds, 30), ctx.progress);
        return text(summarize_(job));
      }
      case "antigravity_jobs":
        return text(
          jobs.list().map((j) => ({
            job_id: j.id,
            status: j.status,
            conversation_id: j.result?.conversation_id || j.meta.conversationId || null,
            model: j.meta.model || "agy default",
            access: j.meta.access,
            cwd: j.cwd,
            prompt: j.meta.promptPreview,
          })),
        );
      case "antigravity_models": {
        catalogueAt = 0; // force a fresh list
        const models = getCatalogue();
        if (!models) return text("agy could not list its models (is it installed and signed in?).", true);
        return text({ models, quota: quotaNow() });
      }
      default:
        return text(`Unknown tool: ${name}`, true);
    }
  };

  async function startTask(args, ctx) {
    const prompt = String(args.prompt || "").trim();
    if (!prompt) return text("prompt is required.", true);
    const prev = args.conversation_id ? sessions.get(args.conversation_id) || {} : {};

    const cwd = args.cwd || prev.cwd;
    if (!cwd) return text("cwd is required for a new conversation (absolute path).", true);
    if (!path.isAbsolute(cwd) || !fs.existsSync(cwd)) return text(`cwd does not exist or is not absolute: ${cwd}`, true);

    const model = args.model || prev.model;
    const effort = args.effort || prev.effort;
    const access = args.access || "read-only";
    if (!ACCESS[access]) return text(`access must be one of ${Object.keys(ACCESS).join(", ")}.`, true);
    if (effort && !EFFORTS.includes(effort)) return text(`effort must be one of ${EFFORTS.join(", ")}.`, true);
    const addDirs = [...new Set([...(prev.addDirs || []), ...(args.add_dirs || [])])];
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
      return text(`Unknown model "${model}". Available: ${known.map((m) => m.model).join(", ")}`, true);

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
    const argv = [`--print=${printArg}`, ...flags];

    const job = jobs.submit({
      args: argv,
      cwd,
      runDir,
      logFile,
      hardTimeoutMs: (timeout + 90) * 1000,
      meta: {
        model,
        effort,
        access,
        conversationId: args.conversation_id || null,
        promptPreview: prompt.length > 120 ? `${prompt.slice(0, 120)}…` : prompt,
      },
      onFinish: (j) => {
        const id = j.result?.conversation_id;
        if (id) sessions.set(id, { cwd, model, effort, addDirs });
        if (j.agyError?.status === "RESOURCE_EXHAUSTED") j.quota = quotaNow();
      },
    });
    await jobs.wait(job, clampWait(args.wait_seconds, 50), ctx.progress);
    const s = summarize_(job);
    return text(s, job.status === "failed" && !s.response);
  }
}
