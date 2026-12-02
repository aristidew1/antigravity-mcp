// `install` / `uninstall`: register this server with the MCP clients found on this machine.
//
//   node src/cli.mjs install                     every client found
//   node src/cli.mjs install --client cursor,codex
//   node src/cli.mjs install --dry-run           show what would change
//   node src/cli.mjs install --force             replace an existing, different "antigravity" entry
//   node src/cli.mjs uninstall [--client ...]
//
// JSON configs are backed up to <file>.bak before the first change. Claude Code goes through
// its own `claude mcp` command, so its config file is never edited by hand.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IS_WIN = process.platform === "win32";
const NAME = "antigravity";
const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));

function appDataDir() {
  if (IS_WIN) return process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
}

function which(cmd) {
  const r = spawnSync(IS_WIN ? "where" : "which", [cmd], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.split(/\r?\n/).find((l) => l.trim())?.trim() : null;
}

/** Run a CLI that may be a .cmd shim on Windows (those need a shell, so quote every argument). */
function runCli(bin, args) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(bin)) {
    // cmd.exe expands %VAR% even inside quotes: refuse anything it could rewrite.
    const unsafe = [bin, ...args].find((a) => /[%"\r\n^&|<>!]/.test(String(a)));
    if (unsafe) return { status: 1, stdout: "", stderr: `refusing to pass ${unsafe} through cmd.exe; register the server by hand` };
    const q = (a) => `"${String(a)}"`;
    return spawnSync([q(bin), ...args.map(q)].join(" "), { shell: true, encoding: "utf8", windowsHide: true });
  }
  return spawnSync(bin, args, { encoding: "utf8", windowsHide: true });
}

const entry = () => ({ command: process.execPath, args: [CLI] });
const sameEntry = (a, b) => a && a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Replace a config file atomically, and only if nobody changed it since we read it. */
function replaceFile(file, original, content) {
  const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (now !== original) throw new Error(`${file} changed while it was being edited; run the command again`);
  if (original !== null && !fs.existsSync(`${file}.bak`)) fs.writeFileSync(`${file}.bak`, original);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

// ---------- JSON clients ({ "mcpServers": { name: { command, args } } }) ----------

function jsonClient(label, file, { detect } = {}) {
  const read = () => {
    const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    let data = {};
    if (original !== null && original.trim()) {
      try {
        data = JSON.parse(original);
      } catch (e) {
        return { error: `skipped: ${file} is not plain JSON (${e.message}); edit it by hand` };
      }
    }
    if (!isPlainObject(data) || (data.mcpServers !== undefined && !isPlainObject(data.mcpServers)))
      return { error: `skipped: ${file} has an unexpected layout; edit it by hand` };
    return { original, data };
  };
  return {
    label,
    file,
    detect: detect || (() => fs.existsSync(path.dirname(file))),
    install({ dryRun, force }) {
      const { original, data, error } = read();
      if (error) return error;
      const want = entry();
      const have = data.mcpServers?.[NAME];
      if (sameEntry(have, want)) return "already installed";
      if (have && !force) return `skipped: a different "${NAME}" entry exists in ${file} (use --force to replace it)`;
      if (dryRun) return `would ${have ? "replace" : "add"} "${NAME}" in ${file}`;
      data.mcpServers = { ...data.mcpServers, [NAME]: want };
      replaceFile(file, original, `${JSON.stringify(data, null, 2)}\n`);
      return `${have ? "replaced" : "added"} "${NAME}" in ${file}`;
    },
    uninstall({ dryRun }) {
      const { original, data, error } = read();
      if (error) return error;
      if (!data.mcpServers?.[NAME]) return "not installed";
      if (dryRun) return `would remove "${NAME}" from ${file}`;
      delete data.mcpServers[NAME];
      replaceFile(file, original, `${JSON.stringify(data, null, 2)}\n`);
      return `removed "${NAME}" from ${file}`;
    },
  };
}

// ---------- Codex (TOML) ----------

const tomlString = (s) => (s.includes("'") ? JSON.stringify(s) : `'${s}'`);
// Our table and its sub-tables, with a bare or quoted key and an optional trailing comment.
const OUR_HEADER = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(${NAME}|"${NAME}"|'${NAME}')\\s*(\\.[^\\]]*)?\\]\\s*(#.*)?$`);
const ANY_HEADER = /^\s*\[/;
const hasOurs = (text) => text.split("\n").some((l) => OUR_HEADER.test(l));

function codexClient() {
  const file = path.join(os.homedir(), ".codex", "config.toml");
  const block = () => {
    const e = entry();
    return `[mcp_servers.${NAME}]\ncommand = ${tomlString(e.command)}\nargs = [${e.args.map(tomlString).join(", ")}]\n`;
  };
  const strip = (text) => {
    // Drop our tables and their keys, up to the next other table. Nothing else changes.
    const out = [];
    let skipping = false;
    for (const l of text.split("\n")) {
      if (OUR_HEADER.test(l)) skipping = true;
      else if (ANY_HEADER.test(l)) skipping = false;
      if (!skipping) out.push(l);
    }
    return out.join("\n");
  };
  const read = () => {
    const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const text = (original || "").replace(/\r\n/g, "\n");
    // A line-based edit could misread a [header] inside a multi-line string: leave such files alone.
    if (/"""|'''/.test(text)) return { error: `skipped: ${file} uses multi-line strings, which this installer does not edit; edit it by hand` };
    return { original, text };
  };
  return {
    label: "Codex",
    file,
    detect: () => fs.existsSync(path.dirname(file)),
    install({ dryRun, force }) {
      const { original, text, error } = read();
      if (error) return error;
      if (hasOurs(text)) {
        if (text.includes(block().trim())) return "already installed";
        if (!force) return `skipped: a different [mcp_servers.${NAME}] exists in ${file} (use --force to replace it)`;
      }
      if (dryRun) return `would add [mcp_servers.${NAME}] to ${file}`;
      const base = strip(text).trimEnd();
      replaceFile(file, original, `${base ? `${base}\n\n` : ""}${block()}`);
      return `added [mcp_servers.${NAME}] to ${file}`;
    },
    uninstall({ dryRun }) {
      const { original, text, error } = read();
      if (error) return error;
      if (!hasOurs(text)) return "not installed";
      if (dryRun) return `would remove [mcp_servers.${NAME}] from ${file}`;
      replaceFile(file, original, `${strip(text).trimEnd()}\n`);
      return `removed [mcp_servers.${NAME}] from ${file}`;
    },
  };
}

// ---------- Claude Code (through its own CLI) ----------

function claudeCodeClient() {
  let bin;
  return {
    label: "Claude Code",
    file: "claude mcp (user scope)",
    detect: () => Boolean((bin = which("claude"))),
    install({ dryRun, force }) {
      const exists = runCli(bin, ["mcp", "get", NAME]).status === 0;
      if (exists && !force) return `skipped: "${NAME}" is already registered (use --force to re-register it)`;
      const e = entry();
      if (dryRun) return `would run: claude mcp add -s user ${NAME} -- ${e.command} ${e.args.join(" ")}`;
      if (exists) runCli(bin, ["mcp", "remove", "-s", "user", NAME]);
      const r = runCli(bin, ["mcp", "add", "-s", "user", NAME, "--", e.command, ...e.args]);
      return r.status === 0 ? `registered "${NAME}" (user scope)` : `failed: ${(r.stderr || r.stdout).trim()}`;
    },
    uninstall({ dryRun }) {
      if (runCli(bin, ["mcp", "get", NAME]).status !== 0) return "not installed";
      if (dryRun) return `would run: claude mcp remove -s user ${NAME}`;
      const r = runCli(bin, ["mcp", "remove", "-s", "user", NAME]);
      return r.status === 0 ? `removed "${NAME}"` : `failed: ${(r.stderr || r.stdout).trim()}`;
    },
  };
}

export function clients() {
  const home = os.homedir();
  return {
    "claude-code": claudeCodeClient(),
    "claude-desktop": jsonClient("Claude Desktop", path.join(appDataDir(), "Claude", "claude_desktop_config.json")),
    cursor: jsonClient("Cursor", path.join(home, ".cursor", "mcp.json")),
    windsurf: jsonClient("Windsurf", path.join(home, ".codeium", "windsurf", "mcp_config.json")),
    // ~/.gemini also exists for Antigravity CLI users, so look for the gemini command itself.
    "gemini-cli": jsonClient("Gemini CLI", path.join(home, ".gemini", "settings.json"), { detect: () => Boolean(which("gemini")) }),
    codex: codexClient(),
  };
}

export function runInstaller(argv, { uninstall = false } = {}) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dryRun = argv.includes("--dry-run");
  const force = argv.includes("--force");
  const all = clients();
  const wanted = opt("--client") ? opt("--client").split(",").map((s) => s.trim()) : Object.keys(all);
  const unknown = wanted.filter((k) => !all[k]);
  if (unknown.length) {
    process.stderr.write(`Unknown client(s): ${unknown.join(", ")}. Known: ${Object.keys(all).join(", ")}\n`);
    return 2;
  }
  const lines = [];
  let changed = 0;
  for (const key of wanted) {
    const c = all[key];
    if (!c.detect()) {
      lines.push(`${c.label.padEnd(15)} not found`);
      continue;
    }
    let msg;
    try {
      msg = uninstall ? c.uninstall({ dryRun }) : c.install({ dryRun, force });
    } catch (e) {
      msg = `failed: ${e.message}`;
    }
    if (/^(added|replaced|registered|removed)/.test(msg)) changed++;
    lines.push(`${c.label.padEnd(15)} ${msg}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  if (changed && !dryRun) process.stdout.write("\nRestart those apps (or start a new session) to load the change.\n");
  return lines.some((l) => /failed:/.test(l)) ? 1 : 0;
}
