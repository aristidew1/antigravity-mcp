// Locating and running the Antigravity CLI (agy), and parsing its output.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const IS_WIN = process.platform === "win32";

/** Absolute path of agy: $AGY_BIN, then the official install dir, then PATH. */
export function resolveAgy() {
  const candidates = [];
  if (process.env.AGY_BIN) candidates.push(process.env.AGY_BIN);
  if (IS_WIN && process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe"));
  if (!IS_WIN && process.env.HOME) candidates.push(path.join(process.env.HOME, ".local", "bin", "agy"));
  for (const c of candidates) if (fs.existsSync(c)) return c;

  const which = spawnSync(IS_WIN ? "where" : "which", ["agy"], { encoding: "utf8", windowsHide: true });
  const found = which.status === 0 ? which.stdout.split(/\r?\n/).find((l) => l.trim()) : null;
  if (found) return found.trim();
  throw new Error(
    "Antigravity CLI (agy) not found. Install it with `irm https://antigravity.google/cli/install.ps1 | iex` " +
      "(Windows) or set AGY_BIN to its path.",
  );
}

/** A Node script as AGY_BIN (the tests' fake agy) runs through this Node binary, with no shell. */
export function agyCommand(bin, args) {
  return /.(mjs|cjs|js)$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

export function runAgySync(bin, args, timeoutMs = 60_000) {
  const [cmd, argv] = agyCommand(bin, args);
  const r = spawnSync(cmd, argv, {
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (r.error) throw new Error(`agy ${args.join(" ")} failed: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

/** Same as runAgySync without blocking the event loop (used by the dashboard). */
export function runAgy(bin, args, timeoutMs = 60_000) {
  const [cmd, argv] = agyCommand(bin, args);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(cmd, argv, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: stderr || e.message });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** `agy models` → [{model, name}] */
export function parseModels(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 2 && p[0].trim())
    .map(([model, name]) => ({ model: model.trim(), name: name.trim() }));
}

/** `agy usage` → [{group, window, remaining, resets_at}] */
export function parseUsage(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 4)
    .map(([group, window, remaining, resets]) => ({
      group: group.trim(),
      window: window.trim(),
      remaining: remaining.trim(),
      resets_at: resets.trim().startsWith("1970") ? null : resets.trim(),
    }));
}

/**
 * The backend agy actually used, read from its own log (`--log-file`): agy's --model flag has
 * silently misrouted in past releases, so the log label is the ground truth. Idea from Sh3rm/agy-mcp.
 */
export function readBackendLabel(logFile) {
  let text;
  try {
    text = fs.readFileSync(logFile, "utf8");
  } catch {
    return null;
  }
  const hits = [...text.matchAll(/selected model override to backend: label="([^"]*)"/g)];
  return hits.length ? hits.at(-1)[1] : null;
}

/**
 * Compare the served label with the requested model, using the display names from `agy models`.
 * → { state: "ok" | "misrouted" | "unverified", served_by, served_model? }
 */
export function verifyBackend(requested, label, catalogue) {
  if (!label) return { state: "unverified" };
  if (!requested || !catalogue?.length) return { state: "ok", served_by: label };
  const want = catalogue.find((m) => m.model === requested);
  if (!want || want.name === label) return { state: "ok", served_by: label };
  const other = catalogue.find((m) => m.name === label);
  return { state: "misrouted", served_by: label, served_model: other?.model ?? null };
}

/**
 * Pull the final `--output-format json` result out of agy's mixed output.
 * Returns { result, agyError, notices } — result is the last JSON object carrying a status.
 */
export function parseRunOutput(stdout, stderr) {
  let result = null;
  let agyError = null;
  const notices = [];
  for (const raw of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("AGY_ERROR:")) {
      try {
        agyError = JSON.parse(line.slice("AGY_ERROR:".length).trim());
      } catch {
        agyError = { short_error: line };
      }
      continue;
    }
    if (line.startsWith("{")) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && "status" in obj) {
          result = obj;
          continue;
        }
      } catch {
        /* not JSON */
      }
    }
    if (!line.startsWith("error:")) notices.push(line);
  }
  return { result, agyError, notices };
}
