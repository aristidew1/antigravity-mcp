#!/usr/bin/env node
// A stand-in for the Antigravity CLI, used by the offline tests and CI (AGY_BIN=test/fake-agy.mjs).
// It mimics the parts of agy 1.5 the server relies on: `--version`, `models`, `usage`, and
// `--print=<prompt> --output-format json` with the same flags, log line and error format.
//
// Prompt keywords drive its behaviour:
//   SLEEP <n>        wait n seconds before answering
//   CREATE <file>    write <file> in cwd (denied in plan mode)
//   RUN              try a shell command (denied unless --dangerously-skip-permissions)
//   QUOTA            fail like an exhausted quota pool (exit 3)
//   QUOTA_GEMINI     the same, but only for Gemini models (to test the quota fallback)
//   MISROUTE         log a different backend than the requested model
//   CRASH            exit 1 without a JSON result

import fs from "node:fs";
import path from "node:path";

const CATALOGUE = [
  ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
  ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
  ["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
  ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
];
const DEFAULT_MODEL = "gemini-4-neon-low";

const argv = process.argv.slice(2);
const out = (s) => process.stdout.write(`${s}\n`);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (argv[0] === "--version") {
  out("agy 1.5.22 (fake)");
  process.exit(0);
}
if (argv[0] === "models") {
  for (const [m, n] of CATALOGUE) out(`${m}\t${n}`);
  process.exit(0);
}
if (argv[0] === "usage") {
  out("Gemini Models\tWeekly Limit Remaining\t60%\t2026-12-08T10:00:00Z");
  out("Gemini Models\tFive Hour Limit Remaining\t40%\t2026-12-02T15:00:00Z");
  out("Claude and GPT models\tWeekly Limit Remaining\t90%\t2026-12-09T10:00:00Z");
  out("Claude and GPT models\tFive Hour Limit Remaining\t80%\t2026-12-02T16:00:00Z");
  process.exit(0);
}

const printArg = argv.find((a) => a.startsWith("--print="));
if (!printArg) {
  process.stderr.write("fake agy: unsupported invocation\n");
  process.exit(2);
}
let prompt = printArg.slice("--print=".length);
const fileRef = prompt.match(/instructions are in this file\..*?: (.+)$/s);
if (fileRef) prompt = fs.readFileSync(fileRef[1].trim(), "utf8");

const model = flag("--model") || DEFAULT_MODEL;
const effort = flag("--effort") || "-";
const mode = argv.includes("--dangerously-skip-permissions") ? "full" : flag("--mode") || "default";
const conversationId = flag("--conversation") || `conv-${Math.random().toString(16).slice(2, 10)}`;
const logFile = flag("--log-file");

let label = (CATALOGUE.find(([m]) => m === model) || [null, model])[1];
if (/MISROUTE/.test(prompt)) label = CATALOGUE.find(([m]) => m !== model)[1];
if (logFile) fs.writeFileSync(logFile, `I fake: Propagating selected model override to backend: label="${label}"\n`);

const sleep = Number(prompt.match(/SLEEP (\d+(?:\.\d+)?)/)?.[1] || 0);
await new Promise((r) => setTimeout(r, sleep * 1000));

out("fake agy banner line");
if (/CRASH/.test(prompt)) {
  process.stderr.write("fake agy crashed\n");
  process.exit(1);
}
if (/QUOTA_GEMINI/.test(prompt) ? model.startsWith("gemini") : /QUOTA/.test(prompt)) {
  out(JSON.stringify({ conversation_id: conversationId, status: "ERROR", response: "", error: "quota exhausted" }));
  process.stderr.write("error: quota exhausted\n");
  process.stderr.write(`AGY_ERROR: ${JSON.stringify({ status: "RESOURCE_EXHAUSTED", short_error: "429 quota" })}\n`);
  process.exit(3);
}

const denied = [];
const created = prompt.match(/CREATE (\S+)/)?.[1];
if (created) {
  if (mode === "plan") denied.push(`write_file(${created})`);
  else fs.writeFileSync(path.join(process.cwd(), created), "hi\n");
}
if (/\bRUN\b/.test(prompt) && mode !== "full") denied.push("run_command(git status)");

const firstLine = prompt.split(/\r?\n/).find((l) => l.trim()) || "";
out(
  JSON.stringify({
    conversation_id: conversationId,
    status: "SUCCESS",
    response: `FAKE_OK model=${model} effort=${effort} mode=${mode} cwd=${process.cwd()} prompt=${firstLine.slice(0, 80)}${
      prompt.includes("LONG_MARKER") ? " LONG_OK" : ""
    }`,
    error: null,
    usage: { input_tokens: prompt.length, output_tokens: 12 },
    denied_actions: denied,
    duration_seconds: sleep,
  }),
);
