// Settings: environment variables first, then <stateDir>/config.json, then defaults.
//
//   AGY_MCP_STATE_DIR        where jobs, conversations and config.json live
//   AGY_MCP_ALLOWED_ROOTS    folders agy may work in (separated by ; on Windows, : elsewhere; "*" = anywhere)
//   AGY_MCP_MAX_ACCESS       highest access level callers may request: read-only | edit | full
//   AGY_MCP_MAX_CONCURRENT   agy runs at once (default 3)
//   AGY_MCP_ON_EXIT          keep (default: running jobs finish and stay readable) | cancel
//   AGY_MCP_DASHBOARD        0 disables the dashboard tool

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const IS_WIN = process.platform === "win32";
export const ACCESS_LEVELS = ["read-only", "edit", "full"];

export function defaultStateDir() {
  if (process.env.AGY_MCP_STATE_DIR) return path.resolve(process.env.AGY_MCP_STATE_DIR);
  const base = IS_WIN && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : os.homedir();
  const dot = IS_WIN && process.env.LOCALAPPDATA ? "" : ".";
  const dir = path.join(base, `${dot}antigravity-mcp`);
  // Before the rename to antigravity-mcp, the folder was claude-antigravity-mcp: keep using it if it is there.
  const legacy = path.join(base, `${dot}claude-antigravity-mcp`);
  return !fs.existsSync(dir) && fs.existsSync(legacy) ? legacy : dir;
}

function readFileConfig(stateDir) {
  const file = path.join(stateDir, "config.json");
  try {
    return { file, data: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    if (e.code === "ENOENT") return { file, data: {} };
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

const splitList = (v) =>
  String(v)
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);

export function loadConfig(stateDir = defaultStateDir()) {
  const { file, data } = readFileConfig(stateDir);
  const env = process.env;

  let roots = env.AGY_MCP_ALLOWED_ROOTS != null ? splitList(env.AGY_MCP_ALLOWED_ROOTS) : data.allowed_roots;
  let rootsSource = env.AGY_MCP_ALLOWED_ROOTS != null ? "AGY_MCP_ALLOWED_ROOTS" : data.allowed_roots ? file : "default";
  if (!Array.isArray(roots) || !roots.length) {
    roots = [os.homedir(), os.tmpdir()];
    rootsSource = "default";
  }
  const unrestricted = roots.includes("*");

  const maxAccess = env.AGY_MCP_MAX_ACCESS || data.max_access || "full";
  if (!ACCESS_LEVELS.includes(maxAccess)) throw new Error(`max access must be one of ${ACCESS_LEVELS.join(", ")} (got "${maxAccess}")`);

  return {
    stateDir,
    configFile: file,
    allowedRoots: unrestricted ? null : roots.map((r) => canonical(r) || path.resolve(r)),
    rootsSource,
    maxAccess,
    maxConcurrent: Number(env.AGY_MCP_MAX_CONCURRENT || data.max_concurrent) || 3,
    onExit: (env.AGY_MCP_ON_EXIT || data.on_exit || "keep") === "cancel" ? "cancel" : "keep",
    dashboard: (env.AGY_MCP_DASHBOARD ?? String(data.dashboard ?? "1")) !== "0",
  };
}

/** Real path with symlinks and junctions resolved, or null if it does not exist. */
export function canonical(p) {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return null;
  }
}

const norm = (p) => (IS_WIN ? p.toLowerCase() : p);

const isUnc = (p) => /^[\\/]{2}/.test(p);

/**
 * Resolve `p` and check it is a folder inside an allowed root.
 * → { path } (the canonical path, which is what agy must be given) | { error }
 */
export function checkAllowed(p, cfg) {
  p = String(p ?? "");
  // On Windows "\foo" and "C:foo" depend on the current drive or folder: refuse them.
  if (IS_WIN ? !/^([a-zA-Z]:[\\/]|[\\/]{2})/.test(p) : !path.isAbsolute(p)) return { error: `not an absolute path: ${p}` };
  // Touching an unapproved network share would already connect (and may authenticate) to it.
  if (isUnc(p) && cfg.allowedRoots && !cfg.allowedRoots.some(isUnc)) return { error: `network paths are not allowed: ${p}` };
  if (/^[\\/]{2}[?.][\\/]/.test(p)) return { error: `device paths are not allowed: ${p}` };
  const real = canonical(p);
  if (!real) return { error: `does not exist: ${p}` };
  if (!fs.statSync(real).isDirectory()) return { error: `not a folder: ${p}` };
  if (!cfg.allowedRoots) return { path: real };
  const inside = cfg.allowedRoots.some((root) => {
    const r = norm(root.endsWith(path.sep) ? root.slice(0, -1) : root);
    const x = norm(real);
    return x === r || x.startsWith(r + path.sep);
  });
  if (inside) return { path: real };
  return {
    error:
      `${p} is outside the allowed folders (${cfg.allowedRoots.join(", ")}). ` +
      `Add its parent to "allowed_roots" in ${cfg.configFile}, or to AGY_MCP_ALLOWED_ROOTS in the MCP server env.`,
  };
}

export const accessAllowed = (access, cfg) => ACCESS_LEVELS.indexOf(access) <= ACCESS_LEVELS.indexOf(cfg.maxAccess);
