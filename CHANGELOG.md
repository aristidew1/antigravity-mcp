# Changelog

## 0.3.0 (2026-12-02)

- **Quota-aware routing**: `model: "auto"` (now the default for new conversations) picks the strongest or fastest (`prefer`) model from the pool with the most quota left; `fallback` re-runs a task once on the other pool when its pool runs out. `antigravity_models` shows pool headroom and the current auto choices.
- **Git worktree isolation**: `isolation: "worktree"` runs agy in its own worktree on an `agy/<id>` branch; `antigravity_job` with `worktree: "commit"` or `"discard"` finishes it. The repo's hooks never run on our behalf.
- **No polling**: `await-job` command and a plugin `asyncRewake` hook that wakes Claude when a background run ends; `job_finished` log notifications from the server.
- **Benchmarks**: `bench/bench.mjs` measures cold start, memory, tool surface, per-call overhead, parallel reliability, misroute detection, quota fallback and crash recovery, and probes any other MCP server the same way. CI runs it on every OS.
- Plugin icon.

- Renamed from claude-antigravity-mcp to antigravity-mcp: it works with any MCP client, not only Claude. Old GitHub links redirect, and an existing claude-antigravity-mcp state folder keeps being used.

## 0.2.0 (2026-12-02)

- **Crash-safe jobs**: every job is saved to disk, and agy runs detached with its output in files. A server that starts after a crash, a restart or a client disconnect adopts unfinished jobs and returns their results. Any session can read any job.
- **Native MCP Tasks** (spec 2025-11-25): task-augmented `tools/call`, `tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`, and status notifications.
- **`antigravity_council`**: the same read-only question to 2-5 models in parallel, then a judge model consolidates the answers. Defaults to the strongest model of each quota pool that still has quota.
- **Allowed folders and access cap**: `allowed_roots` (default: home and temp folders, symlinks and junctions resolved) and `max_access`, through env or `config.json`.
- **`antigravity_dashboard`** and `node src/cli.mjs dashboard`: a local, read-only, token-protected page with jobs from every session, live agy logs and quota.
- **`install` / `uninstall`**: register the server with Claude Code, Claude Desktop, Cursor, Windsurf, Gemini CLI and Codex, with backups and `--dry-run`.
- **Claude Code plugin marketplace** with a delegation skill.
- **CI** on Windows, macOS and Linux with Node 20, 22 and 24, using a fake agy for offline end-to-end tests.
- Default concurrency raised from 2 to 3 agy runs.
- Hardening after an independent review: exclusive job locks and cancel requests between sessions, results saved before cleanup, canonical paths passed to agy and re-checked at start, UNC and drive-relative paths refused, `git status` with fsmonitor off and git from PATH, owner-only state files, a crash-proof dashboard request handler, atomic and conflict-checked installer writes, safer Codex TOML edits, and spec fixes for MCP Tasks (result after cancel, reply before work starts, stable cursors, related-task metadata on progress).

## 0.1.0 (2026-12-02)

- First release: `antigravity_task`, `antigravity_job`, `antigravity_jobs`, `antigravity_models`; read-only / edit / full access; background jobs; resume that keeps the model; backend verification; quota-aware errors; long prompts through a file.
