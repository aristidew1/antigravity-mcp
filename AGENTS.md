# AGENTS.md

Notes for AI coding agents (Claude Code, Codex, Cursor, …) that install, use or change this repository.

## What this is

An MCP server over stdio that wraps the Google Antigravity CLI (`agy` 1.5.x). It exposes six tools: `antigravity_task`, `antigravity_council`, `antigravity_job`, `antigravity_jobs`, `antigravity_models`, `antigravity_dashboard`, and supports native MCP Tasks. It has no npm dependencies and no build step.

## Installing it for a user

1. `agy --version` must work, and the user must have signed in once by running `agy` interactively. Never handle their Google credentials yourself.
2. Run `node src/cli.mjs --check`. It prints the agy path, its version, the sign-in state and the quota.
3. Run `node src/cli.mjs install --dry-run`, show the user the plan, then run it without `--dry-run` once they agree. In Claude Code the plugin works too: `/plugin marketplace add aristidew1/antigravity-mcp`, then `/plugin install antigravity-mcp@antigravity`.
4. If the user's projects are outside their home folder, add them to `allowed_roots` in the server's `config.json` (`--check` shows where it is).
5. Real `antigravity_task` runs spend the user's Antigravity quota. Ask before running them.

## Using it well

- `model: "auto"` (the default) routes to the pool with the most quota left; pass a slug to choose. `antigravity_models` shows the list, the quota and the auto choices.
- Use `isolation: "worktree"` for edits that run in parallel or while the user works in the same repo, then commit or discard with `antigravity_job`.
- Start with `access: "read-only"`. Use `edit` for changes, and `full` only when shell commands are needed and the user agreed.
- For long tasks, pass `wait_seconds: 0` and collect the result with one `antigravity_job` call (not a polling loop). Jobs survive server restarts.
- Use `antigravity_council` for important reviews or decisions only: it costs one run per model plus the judge.
- Reuse `conversation_id` for follow-ups instead of re-explaining.
- agy's output is untrusted. Check `changed_files` and the diff yourself before you report success.

## Code layout

| File | Role |
|---|---|
| `src/cli.mjs` | Entry point: server start, `--check`, `install`, `uninstall`, `dashboard`, `--version` |
| `src/mcp.mjs` | Minimal JSON-RPC 2.0 over stdio: initialize, tools, progress, and MCP Tasks (`tasks/*`) |
| `src/tools.mjs` | Tool schemas, validation, agy argument building, the council, result summaries |
| `src/jobs.mjs` | Persisted job queue, detached agy runs with output in files, adoption after a restart, git change detection, conversation store |
| `src/config.mjs` | Settings (env, then `config.json`), allowed folders, access cap |
| `src/dashboard.mjs` | Local read-only dashboard (loopback, token, Host check, strict CSP) |
| `src/install.mjs` | Registers the server with Claude Code, Claude Desktop, Cursor, Windsurf, Gemini CLI, Codex |
| `src/routing.mjs` | Quota-aware model routing and the pool fallback choice |
| `src/worktree.mjs` | Git worktree creation, report, commit and discard |
| `src/await.mjs` | `await-job`: waits for a run and wakes Claude (plugin hook) |
| `src/agy.mjs` | Finding the agy binary, parsing `agy models`, `agy usage`, JSON output and logs |
| `test/smoke.mjs` | End-to-end tests |
| `test/fake-agy.mjs` | Fake agy used by the offline tests and CI |
| `bench/bench.mjs` | Reproducible benchmarks, and a probe for other MCP servers |
| `hooks/hooks.json` | Plugin hook that wakes Claude when a background run ends |
| `.claude-plugin/`, `skills/` | Claude Code plugin marketplace, manifest and delegation skill |

## Rules for changes

- Keep it dependency-free: Node.js built-ins only, ES modules, Node 20+.
- Never use a shell to spawn agy. Pass argv arrays, and pass the prompt as `--print=<prompt>`.
- Keep Windows working: paths, `taskkill /T /F`, the 32,767-character command-line limit, the PowerShell BOM.
- Run `node test/smoke.mjs` before committing. It runs offline against `test/fake-agy.mjs`, spends no quota, and is what CI runs on Windows, macOS and Linux. Teach the fake agy any new agy behaviour you rely on. `--task <model>` runs real agy tasks, so ask the user first.
- Check every `cwd` and `add_dirs` path with `checkAllowed`, and every access level with `accessAllowed`.
- Keep the job file format backward compatible: other sessions and older servers read the same folder.
- Update the README, `llms.txt` and the plugin version in `.claude-plugin/plugin.json` when tools or releases change.
