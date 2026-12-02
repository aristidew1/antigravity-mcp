// End-to-end smoke test: talks JSON-RPC to the server over stdio.
//   node test/smoke.mjs                 protocol + models (no quota spent)
//   node test/smoke.mjs --task <model>  also runs real tasks with that model (spends a little quota)

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const taskIdx = process.argv.indexOf("--task");
const taskModel = taskIdx > 0 ? process.argv[taskIdx + 1] : null;

const server = spawn(process.execPath, [new URL("../src/cli.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1")], {
  stdio: ["pipe", "pipe", "inherit"],
});
const pending = new Map();
let nextId = 1;
readline.createInterface({ input: server.stdout }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const t = r.result.content[0].text;
  try {
    return { isError: r.result.isError, data: JSON.parse(t) };
  } catch {
    return { isError: r.result.isError, data: t };
  }
};
let failures = 0;
const assert = (cond, label, extra) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) {
    failures++;
    if (extra !== undefined) console.log(JSON.stringify(extra, null, 2));
  }
};

// ---- pure helpers ----
const { verifyBackend, parseRunOutput } = await import("../src/agy.mjs");
const cat = [
  { model: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { model: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
];
assert(verifyBackend("gemini-4-neon-high", "Gemini 4 Neon (High)", cat).state === "ok", "verifyBackend ok");
const mis = verifyBackend("gemini-4-neon-high", "Gemini 4 Neon (Low)", cat);
assert(mis.state === "misrouted" && mis.served_model === "gemini-4-neon-low", "verifyBackend detects misrouting");
assert(verifyBackend("x", null, cat).state === "unverified", "verifyBackend without log label");
const parsed = parseRunOutput(
  'banner\n{"conversation_id":"c1","status":"ERROR","response":"","error":"quota"}',
  'error: quota\nAGY_ERROR: {"status":"RESOURCE_EXHAUSTED","short_error":"429"}',
);
assert(parsed.result?.status === "ERROR" && parsed.agyError?.status === "RESOURCE_EXHAUSTED", "parseRunOutput reads result + AGY_ERROR");

const quotaIdx = process.argv.indexOf("--quota-model");
const quotaModel = quotaIdx > 0 ? process.argv[quotaIdx + 1] : null;

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke" } });
assert(init.result?.serverInfo?.name === "antigravity", "initialize");
const list = await rpc("tools/list", {});
assert(list.result.tools.length === 4, `tools/list (${list.result.tools.map((t) => t.name).join(", ")})`);

const models = await call("antigravity_models", {});
assert(!models.isError && models.data.models.length > 0, `antigravity_models (${models.data.models?.length} models)`);
console.log("      quota:", JSON.stringify(models.data.quota));

const bad = await call("antigravity_task", { prompt: "hi" });
assert(bad.isError && /cwd is required/.test(bad.data), "missing cwd is rejected");
const badModel = await call("antigravity_task", { prompt: "hi", cwd: os.tmpdir(), model: "no-such-model" });
assert(badModel.isError && /Unknown model/.test(badModel.data), "unknown model is rejected");

if (quotaModel) {
  // Only meaningful while that model's pool is exhausted.
  const q = await call("antigravity_task", { prompt: "Reply OK", cwd: os.tmpdir(), model: quotaModel, wait_seconds: 120 });
  assert(q.data.status === "failed" && q.data.quota_exhausted && Array.isArray(q.data.quota), "quota error is explained", q.data);
  console.log("      ", q.data.quota_exhausted);
}

if (taskModel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smoke-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });

  const t1 = await call("antigravity_task", {
    prompt: "Create a file hello.txt containing the single word hi. Then run the shell command `git status`. Reply DONE.",
    cwd: dir,
    model: taskModel,
    effort: "low",
    access: "edit",
    wait_seconds: 180,
  });
  assert(t1.data.status === "completed", "edit task completed", t1.data);
  assert(fs.existsSync(path.join(dir, "hello.txt")), "edit task created hello.txt");
  assert(Array.isArray(t1.data.changed_files) && t1.data.changed_files.includes("hello.txt"), "changed_files lists hello.txt", t1.data.changed_files);
  assert(t1.data.denied_actions?.length > 0, "shell command reported in denied_actions", t1.data);
  assert(typeof t1.data.served_by === "string" && !t1.data.misrouted, `served_by read from agy's log (${t1.data.served_by})`, t1.data);

  const t2 = await call("antigravity_task", {
    prompt: "What is the name of the file you created earlier? Answer with just the file name.",
    conversation_id: t1.data.conversation_id,
    wait_seconds: 180,
  });
  assert(t2.data.status === "completed" && /hello\.txt/.test(t2.data.response), "resume remembers cwd + model", t2.data);

  const filler = "This line is padding to exceed the inline prompt limit. ".repeat(380);
  const t3 = await call("antigravity_task", {
    prompt: `${filler}\n\nIgnore the padding above. Reply with exactly: LONG_OK`,
    cwd: dir,
    model: taskModel,
    effort: "low",
    wait_seconds: 180,
  });
  assert(t3.data.status === "completed" && /LONG_OK/.test(t3.data.response), "long prompt goes through a file", t3.data);

  const t4 = await call("antigravity_task", { prompt: "Reply OK", cwd: dir, model: taskModel, wait_seconds: 0 });
  assert(t4.data.status === "running" && t4.data.job_id, "wait_seconds 0 returns a job_id");
  const j = await call("antigravity_job", { job_id: t4.data.job_id, wait_seconds: 120 });
  assert(j.data.status === "completed", "antigravity_job waits for completion", j.data);

  fs.rmSync(dir, { recursive: true, force: true });
}

server.stdin.end();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
