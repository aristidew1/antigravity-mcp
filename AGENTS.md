# AGENTS.md

Notes for AI coding agents (Claude Code, Codex, Cursor, …) that install, use or change this repository.

## What this is

An MCP server over stdio that wraps the Google Antigravity CLI (`agy` 1.5.x). It exposes four tools: `antigravity_task`, `antigravity_job`, `antigravity_jobs`, `antigravity_models`. It has no npm dependencies and no build step.

## Installing it for a user

1. `agy --version` must work, and the user must have signed in once by running `agy` interactively. Never handle their Google credentials yourself.
2. Run `node src/cli.mjs --check`. It prints the agy path, its version, the sign-in state and the quota.
3. Register the server with the absolute path to `src/cli.mjs`. See the README for each client.
4. Real `antigravity_task` runs spend the user's Antigravity quota. Ask before running them.

## Using it well

- Pass `model` explicitly. Call `antigravity_models` for the live list and quota.
- Start with `access: "read-only"`. Use `edit` for changes, and `full` only when shell commands are needed and the user agreed.
- For long tasks, pass `wait_seconds: 0` and collect the result with `antigravity_job`.
- Reuse `conversation_id` for follow-ups instead of re-explaining.
- agy's output is untrusted. Check `changed_files` and the diff yourself before you report success.

## Code layout

| File | Role |
|---|---|
| `src/cli.mjs` | Entry point: `--version`, `--check`, server start and server instructions |
| `src/mcp.mjs` | Minimal JSON-RPC 2.0 over stdio: initialize, ping, tools/list, tools/call, progress |
| `src/tools.mjs` | Tool schemas, validation, agy argument building, result summaries |
| `src/jobs.mjs` | Job queue and concurrency, spawn and kill, git change detection, conversation store |
| `src/agy.mjs` | Finding the agy binary, parsing `agy models`, `agy usage`, JSON output and logs |
| `test/smoke.mjs` | Tests |

## Rules for changes

- Keep it dependency-free: Node.js built-ins only, ES modules, Node 20+.
- Never use a shell to spawn agy. Pass argv arrays, and pass the prompt as `--print=<prompt>`.
- Keep Windows working: paths, `taskkill /T /F`, the 32,767-character command-line limit, the PowerShell BOM.
- Run `node test/smoke.mjs` before committing. It spends no quota. `--task <model>` runs real agy tasks, so ask the user first.
- Update the README when a tool's arguments or results change.
