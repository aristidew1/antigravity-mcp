#!/usr/bin/env node
// Reproducible benchmarks for antigravity-mcp, and a probe that measures any other stdio MCP server
// the same way, so results can be compared on the same machine.
//
//   node bench/bench.mjs                       full suite against test/fake-agy.mjs (no quota, deterministic)
//   node bench/bench.mjs --server "<command>"  probe another MCP server: cold start, memory, tool surface, capabilities
//   node bench/bench.mjs --real <model>        also time real agy runs, direct vs through this server (spends quota)
//   --json <file>                              write the raw numbers as JSON
//
// The fake agy answers instantly, so the suite measures what the MCP server itself adds:
// startup, per-call overhead, memory, parallel reliability, misroute detection, quota fallback
// and crash recovery. In CI it runs on Windows, macOS and Linux and writes a job summary.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const argOf = (n) => {
  const i = process.argv.indexOf(n);
  return i > 0 ? process.argv[i + 1] : null;
};
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("../test/fake-agy.mjs", import.meta.url));
const IS_WIN = process.platform === "win32";
const now = () => performance.now();
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const p95 = (a) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * 0.95))];
const ms = (v) => `${v.toFixed(0)} ms`;
const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));

function rssMb(pid) {
  try {
    if (IS_WIN) {
      const out = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true }).stdout;
      const kb = Number(out.split('","')[4]?.replace(/[^\d]/g, ""));
      return kb ? kb / 1024 : null;
    }
    const kb = Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
    return kb ? kb / 1024 : null;
  } catch {
    return null;
  }
}

/** Start an MCP server over stdio and talk JSON-RPC to it. */
function connect(command, args, env) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env, shell: false, windowsHide: true });
  const pending = new Map();
  let id = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const exited = new Promise((r) => child.on("exit", r));
  const rpc = (method, params, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const n = id++;
      const t = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      pending.set(n, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
    });
  const call = async (name, a) => {
    const r = await rpc("tools/call", { name, arguments: a }, 120_000);
    try {
      return JSON.parse(r.result.content[0].text);
    } catch {
      return r.result;
    }
  };
  return {
    child,
    rpc,
    call,
    init: () => rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bench", version: "1" } }),
    close: async () => {
      child.stdin.end();
      setTimeout(() => child.kill(), 2000).unref();
      await exited;
    },
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

/** What any MCP server can be measured on without knowing its tools. */
async function probe(command, args, env, runs = 5) {
  const starts = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const s = connect(command, args, env);
    const t0 = now();
    const init = await s.init();
    starts.push(now() - t0);
    if (i === runs - 1) {
      s.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const list = await s.rpc("tools/list", {});
      await new Promise((r) => setTimeout(r, 500));
      const tools = list.result?.tools || [];
      const toolsJson = JSON.stringify(tools);
      last = {
        server: init.result?.serverInfo,
        protocol: init.result?.protocolVersion,
        capabilities: Object.keys(init.result?.capabilities || {}),
        mcp_tasks: Boolean(init.result?.capabilities?.tasks?.requests?.tools?.call),
        tools: tools.length,
        tool_names: tools.map((t) => t.name),
        tool_surface_chars: toolsJson.length,
        tool_surface_tokens_est: Math.round(toolsJson.length / 4),
        instructions_chars: (init.result?.instructions || "").length,
        idle_rss_mb: rssMb(s.child.pid),
      };
    }
    await s.close();
  }
  return { cold_start_median_ms: median(starts), cold_start_p95_ms: p95(starts), ...last };
}

async function suite() {
  const work = tmp("agy-bench-work-");
  const state = tmp("agy-bench-state-");
  const env = { ...process.env, AGY_BIN: FAKE, AGY_MCP_STATE_DIR: state, AGY_MCP_ALLOWED_ROOTS: work, AGY_MCP_MAX_CONCURRENT: "8" };
  const r = { platform: `${process.platform}-${process.arch}`, node: process.version, cpus: os.cpus().length, date: new Date().toISOString() };

  r.probe = await probe(process.execPath, [CLI], env);

  // Baseline: the fake agy alone, the way the server starts it.
  const direct = [];
  for (let i = 0; i < 10; i++) {
    const t0 = now();
    spawnSync(process.execPath, [FAKE, "--print=hello", "--output-format", "json"], { cwd: work, windowsHide: true });
    direct.push(now() - t0);
  }

  const s = connect(process.execPath, [CLI], env);
  await s.init();
  await s.call("antigravity_models", {}); // warm the model catalogue
  const seq = [];
  for (let i = 0; i < 15; i++) {
    const t0 = now();
    const out = await s.call("antigravity_task", { prompt: `hello ${i}`, cwd: work, model: "gemini-4-neon-high", wait_seconds: 60 });
    seq.push(now() - t0);
    if (out.status !== "completed") throw new Error(`sequential run failed: ${JSON.stringify(out)}`);
  }
  r.per_call = {
    end_to_end_median_ms: median(seq),
    end_to_end_p95_ms: p95(seq),
    agy_alone_median_ms: median(direct),
    server_overhead_median_ms: Math.max(0, median(seq) - median(direct)),
  };
  r.rss_after_15_runs_mb = rssMb(s.child.pid);

  // Parallel reliability: 40 runs at once, collected with antigravity_job.
  const N = 40;
  const t0 = now();
  const started = await Promise.all(Array.from({ length: N }, (_, i) => s.call("antigravity_task", { prompt: `SLEEP 0.3 parallel ${i}`, cwd: work, model: "claude-opus-5-5-high", wait_seconds: 0 })));
  const done = await Promise.all(started.map((j) => (j.status === "completed" ? j : s.call("antigravity_job", { job_id: j.job_id, wait_seconds: 120 }))));
  r.parallel = {
    runs: N,
    completed: done.filter((d) => d.status === "completed").length,
    wall_ms: now() - t0,
    concurrency_limit: 8,
    rss_mb: rssMb(s.child.pid),
  };

  // Model compliance: every misrouted run must be flagged, no correct run may be.
  const mis = await Promise.all(Array.from({ length: 10 }, () => s.call("antigravity_task", { prompt: "MISROUTE", cwd: work, model: "gemini-4-neon-high", wait_seconds: 60 })));
  const ok = await Promise.all(Array.from({ length: 10 }, () => s.call("antigravity_task", { prompt: "fine", cwd: work, model: "gemini-4-neon-high", wait_seconds: 60 })));
  r.model_verification = { misroutes_flagged: `${mis.filter((m) => m.misrouted).length}/10`, false_alarms: `${ok.filter((m) => m.misrouted).length}/10` };

  // Quota exhaustion: the Gemini pool is "empty"; with fallback the task must still complete.
  const fb = await Promise.all(Array.from({ length: 5 }, () => s.call("antigravity_task", { prompt: "QUOTA_GEMINI", cwd: work, model: "gemini-4-neon-high", fallback: true, wait_seconds: 60 })));
  r.quota_fallback = { completed_on_other_pool: `${fb.filter((f) => f.status === "completed" && f.fallback_from).length}/5` };
  await s.close();

  // Crash recovery: kill the server mid-run, start another, time until the result is back.
  const a = connect(process.execPath, [CLI], env);
  await a.init();
  const tStart = now();
  const job = await a.call("antigravity_task", { prompt: "SLEEP 2 survive", cwd: work, model: "gemini-4-neon-high", wait_seconds: 0 });
  await new Promise((res) => setTimeout(res, 300));
  await a.kill();
  const tk = now();
  const b = connect(process.execPath, [CLI], env);
  await b.init();
  const back = await b.call("antigravity_job", { job_id: job.job_id, wait_seconds: 60 });
  const tEnd = now();
  // The run itself takes 2 s: what matters is how long after it ended the new server had the result.
  r.crash_recovery = { result_recovered: back.status === "completed", ms_after_run_ended: Math.max(0, tEnd - (tStart + 2000)), ms_from_restart_to_result: tEnd - tk };
  await b.close();

  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(state, { recursive: true, force: true });
  return r;
}

async function realRuns(model) {
  const work = tmp("agy-bench-real-");
  const prompt = "Reply with exactly: OK";
  const direct = [];
  for (let i = 0; i < 3; i++) {
    const t0 = now();
    const agy = process.env.AGY_BIN || path.join(process.env.LOCALAPPDATA || "", "agy", "bin", "agy.exe");
    spawnSync(agy, [`--print=${prompt}`, "--output-format", "json", "--model", model, "--mode", "plan"], { cwd: work, windowsHide: true, timeout: 300_000 });
    direct.push(now() - t0);
  }
  const s = connect(process.execPath, [CLI], { ...process.env, AGY_MCP_ALLOWED_ROOTS: work });
  await s.init();
  await s.call("antigravity_models", {});
  const via = [];
  for (let i = 0; i < 3; i++) {
    const t0 = now();
    await s.call("antigravity_task", { prompt, cwd: work, model, wait_seconds: 240 });
    via.push(now() - t0);
  }
  await s.close();
  fs.rmSync(work, { recursive: true, force: true });
  return { model, agy_direct_median_ms: median(direct), via_server_median_ms: median(via), overhead_ms: median(via) - median(direct) };
}

function markdown(r) {
  const p = r.probe;
  const rows = [
    ["Cold start (spawn → initialize)", `${ms(p.cold_start_median_ms)} median, ${ms(p.cold_start_p95_ms)} p95`],
    ["Idle memory (RSS)", p.idle_rss_mb ? `${p.idle_rss_mb.toFixed(1)} MB` : "n/a"],
    ["Tool surface sent to the model", `${p.tools} tools, ~${p.tool_surface_tokens_est} tokens`],
    ["Server overhead per call", `${ms(r.per_call.server_overhead_median_ms)} median (end to end ${ms(r.per_call.end_to_end_median_ms)}, agy alone ${ms(r.per_call.agy_alone_median_ms)})`],
    ["Memory after 15 runs", r.rss_after_15_runs_mb ? `${r.rss_after_15_runs_mb.toFixed(1)} MB` : "n/a"],
    ["Parallel reliability", `${r.parallel.completed}/${r.parallel.runs} completed in ${ms(r.parallel.wall_ms)} (limit ${r.parallel.concurrency_limit} at once)`],
    ["Misroutes flagged", `${r.model_verification.misroutes_flagged}, false alarms ${r.model_verification.false_alarms}`],
    ["Quota exhaustion", `${r.quota_fallback.completed_on_other_pool} completed on the other pool`],
    ["Crash recovery", `${r.crash_recovery.result_recovered ? "result recovered" : "LOST"} by the next server, ${ms(r.crash_recovery.ms_after_run_ended)} after the run ended`],
    ["MCP Tasks / capabilities", `${p.mcp_tasks ? "yes" : "no"} / ${p.capabilities.join(", ")}`],
  ];
  if (r.real) rows.push([`Real agy (${r.real.model})`, `direct ${ms(r.real.agy_direct_median_ms)}, via server ${ms(r.real.via_server_median_ms)}, overhead ${ms(r.real.overhead_ms)}`]);
  return [`### antigravity-mcp benchmark: ${r.platform}, Node ${r.node}, ${r.cpus} CPUs`, "", "| Measure | Result |", "|---|---|", ...rows.map(([a, b]) => `| ${a} | ${b} |`), ""].join("\n");
}

const serverCmd = argOf("--server");
if (serverCmd) {
  // Probe another server: split the command like a shell would for simple cases ("npx -y pkg", "node path").
  const parts = serverCmd.match(/"[^"]*"|\S+/g).map((p) => p.replace(/^"|"$/g, ""));
  const cmd = IS_WIN && !/\.(exe|com)$/i.test(parts[0]) && parts[0] !== process.execPath ? (spawnSync("where", [parts[0]], { encoding: "utf8" }).stdout.split(/\r?\n/)[0] || parts[0]) : parts[0];
  const res = await probe(cmd, parts.slice(1), process.env);
  console.log(JSON.stringify(res, null, 2));
  if (argOf("--json")) fs.writeFileSync(argOf("--json"), JSON.stringify(res, null, 2));
} else {
  const r = await suite();
  if (argOf("--real")) r.real = await realRuns(argOf("--real"));
  const md = markdown(r);
  console.log(md);
  if (argOf("--json")) fs.writeFileSync(argOf("--json"), JSON.stringify(r, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  const healthy = r.parallel.completed === r.parallel.runs && r.crash_recovery.result_recovered && r.model_verification.misroutes_flagged === "10/10";
  process.exitCode = healthy ? 0 : 1;
}
