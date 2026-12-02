// End-to-end tests: talk JSON-RPC to the server over stdio.
//
//   node test/smoke.mjs                 everything, offline, against test/fake-agy.mjs (no quota spent; what CI runs)
//   node test/smoke.mjs --real          protocol + models against the real agy (no quota spent)
//   node test/smoke.mjs --task <model>  also real tasks with that model (spends a little quota)

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const taskModel = argOf("--task");
const REAL = Boolean(taskModel) || process.argv.includes("--real");
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
const IS_WIN = process.platform === "win32";

const tmp = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const work = tmp("agy-test-work-"); // the only allowed root
const state = tmp("agy-test-state-");
const baseEnv = { ...process.env, AGY_MCP_STATE_DIR: state, AGY_MCP_ALLOWED_ROOTS: work, AGY_MCP_ON_EXIT: "keep" };
if (!REAL) baseEnv.AGY_BIN = FAKE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newDir = (name, git = true) => {
  const d = path.join(work, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(d);
  if (git) spawnSync("git", ["init", "-q"], { cwd: d });
  return d;
};

let failures = 0;
const assert = (cond, label, extra) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) {
    failures++;
    if (extra !== undefined) console.log(JSON.stringify(extra, null, 2).slice(0, 3000));
  }
};
const section = (s) => console.log(`\n# ${s}`);

function startServer(extraEnv = {}) {
  const child = spawn(process.execPath, [CLI], { stdio: ["pipe", "pipe", "pipe"], env: { ...baseEnv, ...extraEnv } });
  const pending = new Map();
  const notes = [];
  let stderr = "";
  let nextId = 1;
  child.stderr.on("data", (d) => (stderr += d));
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method) notes.push(msg);
  });
  const exited = new Promise((r) => child.on("exit", r));
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const parse = (r) => {
    const t = r.result?.content?.[0]?.text ?? "";
    try {
      return { isError: Boolean(r.result?.isError), data: JSON.parse(t), raw: r };
    } catch {
      return { isError: Boolean(r.result?.isError), data: t, raw: r };
    }
  };
  return {
    rpc,
    notes,
    stderr: () => stderr,
    call: async (name, args) => parse(await rpc("tools/call", { name, arguments: args })),
    parse,
    init: () => rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke" } }),
    close: async () => {
      child.stdin.end();
      await exited;
    },
    kill: async () => {
      child.kill("SIGKILL"); // a crash: no cleanup runs
      await exited;
    },
  };
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const jobFile = (id) => JSON.parse(fs.readFileSync(path.join(state, "jobs", `${id}.json`), "utf8"));

// ---------------------------------------------------------------- pure helpers
section("helpers");
const { verifyBackend, parseRunOutput } = await import("../src/agy.mjs");
const { pickCouncilModels } = await import("../src/tools.mjs");
const cat = [
  { model: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { model: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { model: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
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
assert(JSON.stringify(pickCouncilModels(cat, [])) === '["gemini-4-neon-high","claude-opus-5-5-high"]', "council picks one model per pool");
const geminiSpent = [{ group: "Gemini Models", window: "Five Hour Limit Remaining", remaining: "0%" }];
assert(!pickCouncilModels(cat, geminiSpent).some((m) => m.startsWith("gemini")), "council skips a pool with no quota left");

// ---------------------------------------------------------------- protocol
section(`protocol (${REAL ? "real agy" : "fake agy"})`);
const s = startServer();
const init = await s.init();
assert(init.result?.serverInfo?.name === "antigravity", "initialize");
assert(init.result?.capabilities?.tasks?.requests?.tools?.call, "declares MCP Tasks for tools/call");
const list = await s.rpc("tools/list", {});
const names = list.result.tools.map((t) => t.name);
assert(names.length === 6, `tools/list (${names.join(", ")})`);
assert(list.result.tools.find((t) => t.name === "antigravity_task").execution?.taskSupport === "optional", "antigravity_task supports tasks");

const models = await s.call("antigravity_models", {});
assert(!models.isError && models.data.models.length > 0, `antigravity_models (${models.data.models?.length} models)`);
assert(Array.isArray(models.data.council_default) && models.data.council_default.length >= 1, "antigravity_models suggests council models");

section("validation and safety");
const dir0 = newDir("val");
const bad = await s.call("antigravity_task", { prompt: "hi" });
assert(bad.isError && /cwd is required/.test(bad.data), "missing cwd is rejected");
const badModel = await s.call("antigravity_task", { prompt: "hi", cwd: dir0, model: "no-such-model" });
assert(badModel.isError && /Unknown model/.test(badModel.data), "unknown model is rejected");
const outside = await s.call("antigravity_task", { prompt: "hi", cwd: os.homedir() });
assert(outside.isError && /outside the allowed folders/.test(outside.data), "cwd outside the allowed roots is rejected", outside.data);
const outsideAdd = await s.call("antigravity_task", { prompt: "hi", cwd: dir0, add_dirs: [os.homedir()] });
assert(outsideAdd.isError && /add_dirs/.test(outsideAdd.data), "add_dirs outside the allowed roots is rejected");
if (IS_WIN) {
  const junction = path.join(work, "junction-to-home");
  spawnSync("cmd", ["/c", "mklink", "/J", junction, os.homedir()], { windowsHide: true });
  if (fs.existsSync(junction)) {
    const viaJunction = await s.call("antigravity_task", { prompt: "hi", cwd: junction });
    assert(viaJunction.isError && /outside the allowed folders/.test(viaJunction.data), "a junction out of the allowed roots is rejected");
    fs.rmdirSync(junction);
  }
  const unc = await s.call("antigravity_task", { prompt: "hi", cwd: "\\\\localhost\\c$" });
  assert(unc.isError && /network paths are not allowed/.test(unc.data), "a network (UNC) path is refused before it is touched", unc.data);
  const driveRelative = await s.call("antigravity_task", { prompt: "hi", cwd: "\\Windows" });
  assert(driveRelative.isError && /not an absolute path/.test(driveRelative.data), "a drive-relative path is refused");
}
const limited = startServer({ AGY_MCP_MAX_ACCESS: "edit" });
await limited.init();
const tooMuch = await limited.call("antigravity_task", { prompt: "hi", cwd: dir0, access: "full" });
assert(tooMuch.isError && /above this server's limit/.test(tooMuch.data), "access above AGY_MCP_MAX_ACCESS is rejected");
await limited.close();

if (!REAL) {
  // ---------------------------------------------------------------- tasks (fake agy)
  section("tasks");
  const dir = newDir("edit");
  const t1 = await s.call("antigravity_task", {
    prompt: "CREATE hello.txt then RUN git status",
    cwd: dir,
    model: "gemini-4-neon-high",
    effort: "low",
    access: "edit",
    wait_seconds: 30,
  });
  assert(t1.data.status === "completed", "edit task completed", t1.data);
  assert(fs.existsSync(path.join(dir, "hello.txt")), "edit task created hello.txt");
  assert(Array.isArray(t1.data.changed_files) && t1.data.changed_files.includes("hello.txt"), "changed_files lists hello.txt", t1.data.changed_files);
  assert(t1.data.denied_actions?.length === 1, "shell command reported in denied_actions", t1.data);
  assert(t1.data.served_by === "Gemini 4 Neon (High)" && !t1.data.misrouted, "served_by read from agy's log", t1.data);
  assert(/mode=accept-edits/.test(t1.data.response) && /effort=low/.test(t1.data.response), "access edit maps to --mode accept-edits");

  const t2 = await s.call("antigravity_task", { prompt: "follow-up question", conversation_id: t1.data.conversation_id, wait_seconds: 30 });
  assert(
    t2.data.status === "completed" && /model=gemini-4-neon-high/.test(t2.data.response) && /effort=low/.test(t2.data.response) && t2.data.response.includes(`cwd=${dir}`),
    "resume re-applies model, effort and cwd",
    t2.data,
  );

  fs.writeFileSync(path.join(dir, "dirty.txt"), "old content that is longer\n");
  const dirty = await s.call("antigravity_task", { prompt: "CREATE dirty.txt", cwd: dir, access: "edit", wait_seconds: 30 });
  assert(dirty.data.changed_files?.includes("dirty.txt"), "changed_files sees an edit to an already-dirty file", dirty.data.changed_files);

  const ro = await s.call("antigravity_task", { prompt: "CREATE nope.txt", cwd: dir, wait_seconds: 30 });
  assert(ro.data.status === "completed" && /mode=plan/.test(ro.data.response) && !fs.existsSync(path.join(dir, "nope.txt")), "read-only is the default (plan mode)");

  const full = await s.call("antigravity_task", { prompt: "RUN something", cwd: dir, access: "full", wait_seconds: 30 });
  assert(/mode=full/.test(full.data.response) && !full.data.denied_actions, "access full skips permissions");

  const filler = "This line is padding to exceed the inline prompt limit. ".repeat(400);
  const t3 = await s.call("antigravity_task", { prompt: `${filler}\nLONG_MARKER`, cwd: dir, wait_seconds: 30 });
  assert(t3.data.status === "completed" && /LONG_OK/.test(t3.data.response), "long prompt goes through a file", t3.data);

  const mr = await s.call("antigravity_task", { prompt: "MISROUTE please", cwd: dir, model: "gemini-4-neon-high", wait_seconds: 30 });
  assert(typeof mr.data.misrouted === "string", "misrouting is flagged", mr.data);

  const q = await s.call("antigravity_task", { prompt: "QUOTA", cwd: dir, model: "gemini-4-neon-low", wait_seconds: 30 });
  assert(q.data.status === "failed" && /Claude and GPT models/.test(q.data.quota_exhausted || "") && Array.isArray(q.data.quota), "quota error suggests the other pool", q.data);

  const crash = await s.call("antigravity_task", { prompt: "CRASH", cwd: dir, wait_seconds: 30 });
  assert(crash.isError && crash.data.status === "failed" && /crashed/.test(crash.data.stderr_tail || ""), "a crash reports stderr", crash.data);

  section("quota routing");
  const auto = await s.call("antigravity_task", { prompt: "auto routed", cwd: dir, wait_seconds: 30 });
  assert(/model=claude-opus-5-5-high/.test(auto.data.response) && /auto:/.test(auto.data.routing || ""), "model auto picks the strongest model of the pool with most quota", auto.data);
  const fast = await s.call("antigravity_task", { prompt: "fast routed", cwd: dir, model: "auto", prefer: "fast", wait_seconds: 30 });
  assert(/model=claude-sonnet-5-5-medium/.test(fast.data.response), "prefer fast picks a lighter model", fast.data);
  const fb = await s.call("antigravity_task", { prompt: "QUOTA_GEMINI then answer", cwd: dir, model: "gemini-4-neon-high", fallback: true, wait_seconds: 30 });
  assert(
    fb.data.status === "completed" && fb.data.fallback_from?.model === "gemini-4-neon-high" && /model=claude-opus-5-5-high/.test(fb.data.response),
    "an exhausted pool falls back to the other pool automatically",
    fb.data,
  );
  const first = await s.call("antigravity_job", { job_id: fb.data.fallback_from.job_id });
  assert(first.data.job_id === fb.data.job_id, "antigravity_job on the exhausted run follows it to the fallback run", first.data);
  const models2 = await s.call("antigravity_models", {});
  assert(models2.data.auto?.strong === "claude-opus-5-5-high" && models2.data.pool_headroom?.["Gemini Models"] === 40, "antigravity_models shows headroom and the auto choice", models2.data);

  section("worktree isolation");
  const repo = newDir("wtrepo");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"], { cwd: repo });
  const wt = await s.call("antigravity_task", { prompt: "CREATE wt.txt", cwd: repo, access: "edit", isolation: "worktree", wait_seconds: 30 });
  const wtPath = wt.data.worktree?.path;
  assert(wt.data.status === "completed" && wtPath && fs.existsSync(path.join(wtPath, "wt.txt")), "the run edits a separate worktree", wt.data);
  assert(!fs.existsSync(path.join(repo, "wt.txt")), "the user's checkout is untouched");
  assert(/^agy\//.test(wt.data.worktree.branch) && wt.data.worktree.uncommitted_files === 1 && wt.data.changed_files.includes("wt.txt"), "the worktree report lists the branch and changes", wt.data.worktree);
  const wtResume = await s.call("antigravity_task", { prompt: "where am I", conversation_id: wt.data.conversation_id, wait_seconds: 30 });
  assert(wtResume.data.response?.includes(`cwd=${wtPath}`), "resuming continues in the same worktree", wtResume.data);
  const committed = await s.call("antigravity_job", { job_id: wt.data.job_id, worktree: "commit" });
  const onBranch = spawnSync("git", ["rev-list", "--count", wt.data.worktree.branch], { cwd: repo, encoding: "utf8" }).stdout.trim();
  assert(committed.data.commit && onBranch === "2", "worktree commit puts the changes on the agy branch", committed.data);
  const discarded = await s.call("antigravity_job", { job_id: wt.data.job_id, worktree: "discard" });
  const branches = spawnSync("git", ["branch", "--list", wt.data.worktree.branch], { cwd: repo, encoding: "utf8" }).stdout.trim();
  assert(discarded.data.discarded && !fs.existsSync(wtPath) && !branches, "worktree discard removes the folder and the branch", discarded.data);
  const noRepo = await s.call("antigravity_task", { prompt: "x", cwd: newDir("plain", false), isolation: "worktree" });
  assert(noRepo.isError && /needs a git repository/.test(noRepo.data), "worktree isolation outside a git repo is refused");

  section("completion notifications");
  const bg = await s.call("antigravity_task", { prompt: "SLEEP 2 notify me", cwd: dir, wait_seconds: 0 });
  const hookPayload = JSON.stringify({ tool_name: "mcp__antigravity__antigravity_task", tool_response: [{ type: "text", text: JSON.stringify(bg.data, null, 2) }] });
  const hook = spawnSync(process.execPath, [CLI, "await-job"], { input: hookPayload, env: baseEnv, encoding: "utf8", timeout: 60_000 });
  assert(hook.status === 2 && /finished: completed/.test(hook.stderr), "await-job hook waits and wakes Claude (exit 2)", { status: hook.status, stderr: hook.stderr });
  const doneHook = spawnSync(process.execPath, [CLI, "await-job"], { input: JSON.stringify({ tool_response: [{ type: "text", text: JSON.stringify(auto.data) }] }), env: baseEnv, encoding: "utf8" });
  assert(doneHook.status === 0, "await-job stays quiet when the call already had the result");
  await sleep(300);
  assert(s.notes.some((n) => n.method === "notifications/message" && n.params.data?.event === "job_finished" && n.params.data.job_id === bg.data.job_id), "the server pushes a job_finished notification");

  section("background jobs");
  const t4 = await s.call("antigravity_task", { prompt: "SLEEP 1 hi", cwd: dir, wait_seconds: 0 });
  assert(t4.data.status === "running" && t4.data.job_id, "wait_seconds 0 returns a job_id");
  const j = await s.call("antigravity_job", { job_id: t4.data.job_id, wait_seconds: 30 });
  assert(j.data.status === "completed", "antigravity_job waits for completion", j.data);

  const long = await s.call("antigravity_task", { prompt: "SLEEP 60 never", cwd: dir, wait_seconds: 0 });
  await sleep(500);
  const pid = jobFile(long.data.job_id).pid;
  const c = await s.call("antigravity_job", { job_id: long.data.job_id, cancel: true });
  await sleep(1000);
  assert(c.data.status === "cancelled" && pid && !pidAlive(pid), "cancel kills the agy process", { status: c.data.status, pid });

  const jl = await s.call("antigravity_jobs", { limit: 50 });
  assert(Array.isArray(jl.data) && jl.data.length >= 10, `antigravity_jobs lists jobs (${jl.data.length})`);

  section("persistence");
  const crashing = startServer();
  await crashing.init();
  const pj = await crashing.call("antigravity_task", { prompt: "SLEEP 3 survive", cwd: dir, model: "claude-sonnet-5-5-medium", wait_seconds: 0 });
  await sleep(500);
  await crashing.kill();
  const revived = startServer();
  await revived.init();
  const back = await revived.call("antigravity_job", { job_id: pj.data.job_id, wait_seconds: 30 });
  assert(back.data.status === "completed" && /prompt=SLEEP 3 survive/.test(back.data.response), "a job survives a server crash", back.data);
  assert(back.data.served_by === "Claude Sonnet 5.5 (Medium)", "the adopted job still verifies its backend", back.data);
  const resumed = await revived.call("antigravity_task", { prompt: "after crash", conversation_id: back.data.conversation_id, wait_seconds: 30 });
  assert(/model=claude-sonnet-5-5-medium/.test(resumed.data.response || ""), "its conversation can be resumed with the same model", resumed.data);

  const other = await s.call("antigravity_task", { prompt: "SLEEP 2 shared", cwd: dir, wait_seconds: 0 });
  const seen = await revived.call("antigravity_job", { job_id: other.data.job_id, wait_seconds: 30 });
  assert(seen.data.status === "completed", "another session can follow a job it does not own", seen.data);
  const owned = await s.call("antigravity_task", { prompt: "SLEEP 60 owned elsewhere", cwd: dir, wait_seconds: 0 });
  await sleep(500);
  const remote = await revived.call("antigravity_job", { job_id: owned.data.job_id, cancel: true });
  assert(/Cancellation requested/.test(remote.data.note || ""), "cancelling another session's job sends it a request", remote.data);
  const afterRemote = await s.call("antigravity_job", { job_id: owned.data.job_id, wait_seconds: 15 });
  assert(afterRemote.data.status === "cancelled", "the owning session honours the request", afterRemote.data);
  await revived.close();

  section("MCP Tasks");
  const created = await s.rpc("tools/call", { name: "antigravity_task", arguments: { prompt: "SLEEP 1 as task", cwd: dir }, task: { ttl: 60000 } });
  const taskId = created.result?.task?.taskId;
  assert(created.result?.task?.status === "working" && taskId && created.result.task.pollInterval, "task-augmented call returns CreateTaskResult", created);
  const got = await s.rpc("tasks/get", { taskId });
  assert(got.result?.taskId === taskId && ["working", "completed"].includes(got.result.status), "tasks/get");
  const res = await s.rpc("tasks/result", { taskId });
  const resData = s.parse(res).data;
  assert(resData.status === "completed" && res.result._meta?.["io.modelcontextprotocol/related-task"]?.taskId === taskId, "tasks/result blocks and returns the tool result", res);
  assert((await s.rpc("tasks/get", { taskId })).result.status === "completed", "task ends completed");
  assert(s.notes.some((n) => n.method === "notifications/tasks/status" && n.params.taskId === taskId && n.params.status === "completed"), "notifications/tasks/status sent");
  const listed = await s.rpc("tasks/list", {});
  assert(listed.result.tasks.some((t) => t.taskId === taskId), "tasks/list");
  const late = await s.rpc("tasks/cancel", { taskId });
  assert(late.error?.code === -32602, "cancelling a finished task is refused (-32602)");
  const slow = await s.rpc("tools/call", { name: "antigravity_task", arguments: { prompt: "SLEEP 60 cancel me", cwd: dir }, task: {} });
  await sleep(800);
  const cancelled = await s.rpc("tasks/cancel", { taskId: slow.result.task.taskId });
  assert(cancelled.result?.status === "cancelled", "tasks/cancel stops a running task");
  const cres = await s.rpc("tasks/result", { taskId: slow.result.task.taskId });
  assert(cres.result?.isError, "a cancelled task's result is an error");
  const forbidden = await s.rpc("tools/call", { name: "antigravity_jobs", arguments: {}, task: {} });
  assert(forbidden.error?.code === -32601, "task on a tool without task support is refused (-32601)");
  const badCursor = await s.rpc("tasks/list", { cursor: Buffer.from("12junk").toString("base64url") });
  assert(badCursor.error?.code === -32602, "a malformed tasks/list cursor is refused (-32602)");
  const unknownTask = await s.rpc("tasks/get", { taskId: "nope" });
  assert(unknownTask.error?.code === -32602, "unknown taskId is refused (-32602)");

  section("council");
  const council = await s.call("antigravity_council", { prompt: "Which file did I create?", cwd: dir, wait_seconds: 30 });
  assert(council.data.status === "completed" && council.data.answers.length === 2, "council runs two models", council.data);
  assert(council.data.answers.every((a) => /mode=plan/.test(a.response)), "council members run read-only");
  assert(new Set(council.data.answers.map((a) => a.model)).size === 2, `council uses different models (${council.data.models})`);
  assert(council.data.synthesis?.status === "completed" && /You are the judge/.test(council.data.synthesis.response), "judge consolidates the answers", council.data.synthesis);
  const again = await s.call("antigravity_job", { job_id: council.data.council_id });
  assert(again.data.council_id === council.data.council_id && again.data.synthesis?.status === "completed", "antigravity_job reads a council");
  const tooFew = await s.call("antigravity_council", { prompt: "x", cwd: dir, models: ["gemini-4-neon-high"] });
  assert(tooFew.isError, "a council needs at least two models");
  const noJudge = await s.call("antigravity_council", { prompt: "x", cwd: dir, models: ["gemini-4-neon-low", "claude-opus-5-5-high"], judge_model: "none", wait_seconds: 30 });
  assert(noJudge.data.status === "completed" && noJudge.data.synthesis === "disabled", "judge_model none skips the synthesis");

  section("dashboard");
  const dash = await s.call("antigravity_dashboard", {});
  const url = new URL(dash.data.url);
  const get = (pathname, headers = {}) =>
    new Promise((resolve) => {
      const req = http.request({ host: url.hostname, port: url.port, path: pathname, headers }, (r) => {
        let body = "";
        r.on("data", (d) => (body += d));
        r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, body }));
      });
      req.on("error", (e) => resolve({ status: 0, body: e.message }));
      req.end();
    });
  const tok = url.searchParams.get("token");
  const page = await get(`/?token=${tok}`);
  assert(page.status === 200 && /script-src 'nonce-/.test(page.headers["content-security-policy"] || ""), "dashboard page served with a strict CSP");
  const apiJobs = await get(`/api/jobs?token=${tok}`);
  assert(apiJobs.status === 200 && JSON.parse(apiJobs.body).jobs.length > 0, "dashboard lists jobs");
  const one = await get(`/api/job/${t1.data.job_id}?token=${tok}`);
  assert(one.status === 200 && JSON.parse(one.body).job.id === t1.data.job_id, "dashboard shows one job");
  assert((await get("/api/jobs")).status === 401, "dashboard refuses requests without the token");
  assert((await get(`/api/jobs?token=${tok}`, { host: "evil.example" })).status === 403, "dashboard refuses a foreign Host header");

  section("installer");
  const home = tmp("agy-test-home-");
  const appData = IS_WIN ? path.join(home, "AppData", "Roaming") : process.platform === "darwin" ? path.join(home, "Library", "Application Support") : path.join(home, ".config");
  const files = {
    cursor: path.join(home, ".cursor", "mcp.json"),
    codex: path.join(home, ".codex", "config.toml"),
    desktop: path.join(appData, "Claude", "claude_desktop_config.json"),
  };
  for (const f of Object.values(files)) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(files.cursor, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  fs.writeFileSync(files.codex, 'model = "gpt-6"\r\n\r\n[mcp_servers.other]\r\ncommand = "x"\r\n');
  const homeEnv = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), XDG_CONFIG_HOME: path.join(home, ".config") };
  const inst = (...a) => spawnSync(process.execPath, [CLI, ...a], { env: homeEnv, encoding: "utf8" });
  const r1 = inst("install", "--client", "cursor,codex,claude-desktop,windsurf");
  const cur = JSON.parse(fs.readFileSync(files.cursor, "utf8"));
  assert(r1.status === 0 && cur.mcpServers.antigravity?.args?.[0] === CLI && cur.mcpServers.other, "installer adds Cursor and keeps other servers", r1.stdout + r1.stderr);
  assert(fs.existsSync(`${files.cursor}.bak`), "installer backs up the config first");
  const toml = fs.readFileSync(files.codex, "utf8");
  assert(/\[mcp_servers\.antigravity\]/.test(toml) && /model = "gpt-6"/.test(toml) && /\[mcp_servers\.other\]/.test(toml), "installer adds Codex (TOML)", toml);
  assert(JSON.parse(fs.readFileSync(files.desktop, "utf8")).mcpServers.antigravity, "installer adds Claude Desktop");
  assert(/Windsurf\s+not found/.test(r1.stdout), "installer skips clients that are not installed");
  const r2 = inst("install", "--client", "cursor,codex,claude-desktop");
  assert((r2.stdout.match(/already installed/g) || []).length === 3, "installer is idempotent", r2.stdout);
  const r3 = inst("uninstall", "--client", "cursor,codex,claude-desktop");
  assert(
    r3.status === 0 &&
      !JSON.parse(fs.readFileSync(files.cursor, "utf8")).mcpServers.antigravity &&
      JSON.parse(fs.readFileSync(files.cursor, "utf8")).mcpServers.other &&
      !/antigravity/.test(fs.readFileSync(files.codex, "utf8")) &&
      /\[mcp_servers\.other\]/.test(fs.readFileSync(files.codex, "utf8")),
    "uninstall removes only our entries",
    r3.stdout,
  );
  fs.writeFileSync(files.codex, "[mcp_servers.\"antigravity\"] # mine\ncommand = 'x'\n\n[mcp_servers.antigravity.env]\nA = '1'\n");
  const r4 = inst("install", "--client", "codex");
  assert(/different/.test(r4.stdout) && !fs.readFileSync(files.codex, "utf8").includes(CLI), "a quoted, commented Codex entry is detected and kept", r4.stdout);
  const r5 = inst("uninstall", "--client", "codex");
  assert(/removed/.test(r5.stdout) && !/antigravity/.test(fs.readFileSync(files.codex, "utf8")), "uninstall also removes Codex sub-tables", fs.readFileSync(files.codex, "utf8"));
  fs.writeFileSync(files.codex, "notes = '''\n[mcp_servers.antigravity]\n'''\n");
  const r6 = inst("install", "--client", "codex");
  assert(/multi-line strings/.test(r6.stdout) && fs.readFileSync(files.codex, "utf8") === "notes = '''\n[mcp_servers.antigravity]\n'''\n", "a Codex config with multi-line strings is left alone", r6.stdout);
  fs.writeFileSync(files.cursor, JSON.stringify({ mcpServers: ["not", "an", "object"] }));
  const r7 = inst("install", "--client", "cursor");
  assert(/unexpected layout/.test(r7.stdout), "a Cursor config with an odd layout is left alone", r7.stdout);
  fs.rmSync(home, { recursive: true, force: true });
}

if (taskModel) {
  // ---------------------------------------------------------------- real agy tasks
  section(`real tasks with ${taskModel}`);
  const dir = newDir("real");
  const t1 = await s.call("antigravity_task", {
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

  const t2 = await s.call("antigravity_task", {
    prompt: "What is the name of the file you created earlier? Answer with just the file name.",
    conversation_id: t1.data.conversation_id,
    wait_seconds: 180,
  });
  assert(t2.data.status === "completed" && /hello\.txt/.test(t2.data.response), "resume remembers cwd + model", t2.data);

  const created = await s.rpc("tools/call", { name: "antigravity_task", arguments: { prompt: "Reply with exactly: TASK_OK", cwd: dir, model: taskModel, effort: "low" }, task: {} });
  const res = s.parse(await s.rpc("tasks/result", { taskId: created.result.task.taskId }));
  assert(res.data.status === "completed" && /TASK_OK/.test(res.data.response), "MCP task with the real agy", res.data);

  const t4 = await s.call("antigravity_task", { prompt: "Reply OK", cwd: dir, model: taskModel, effort: "low", wait_seconds: 0 });
  assert(t4.data.status === "running" && t4.data.job_id, "wait_seconds 0 returns a job_id");
  const j = await s.call("antigravity_job", { job_id: t4.data.job_id, wait_seconds: 120 });
  assert(j.data.status === "completed", "antigravity_job waits for completion", j.data);
}

await s.close();
fs.rmSync(work, { recursive: true, force: true });
fs.rmSync(state, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
