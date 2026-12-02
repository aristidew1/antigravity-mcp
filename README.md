# claude-antigravity-mcp

An MCP server that lets Claude (Claude Code, Claude Desktop, any MCP client) delegate work to **Google Antigravity** through the official Antigravity CLI (`agy`) and your own Antigravity account.

- **Zero dependencies**: plain Node.js ≥ 20, no SDK, no build step.
- **Windows-first**, tested on Windows 11 with `agy` 1.5.22. It should also work on macOS and Linux.
- Built for `agy` 1.5.x. It reads agy's JSON output and never scrapes transcripts.

## Why another one?

The existing bridges were written for earlier `agy` releases and miss things that matter for real delegation on 1.5.x. Comparison as of December 2026, from reading each project's source:

| | this | [gemini-mcp-tool](https://github.com/jamubc/gemini-mcp-tool) (agy backend) | [agent-intern](https://github.com/SinanTufekci/agent-intern) | [agy-mcp](https://github.com/Sh3rm/agy-mcp) |
|---|---|---|---|---|
| Any model, including Claude via agy | ✅ validated against `agy models` | ❌ Flash only | ✅ | ✅ |
| `--effort` | ✅ | ❌ | ❌ (slug suffix only) | partial |
| Access levels | read-only / edit / full | none | plan / full (full by default) | ask / exec |
| Edits without shell (`accept-edits`) | ✅ | ❌ | ❌ | ❌ |
| Background jobs + cancel | ✅ | ❌ (serialized) | ❌ (serialized) | jobs, no cancel |
| Resume returns `conversation_id` | ✅ | ❌ | ❌ (one thread per folder) | ✅ |
| Model re-applied on resume (agy forgets it) | ✅ | ❌ | ❌ | ❌ |
| `changed_files`, `denied_actions` | ✅ | ❌ | ❌ | ❌ |
| Quota tool + quota-aware errors | ✅ | ❌ | ✅ | ✅ |
| Verifies which backend answered | ✅ | ❌ | ❌ | ✅ |
| Prompts over 32k chars on Windows | ✅ via file | ❌ | ❌ | ❌ |

agent-intern does far more overall: images, swarms, several other CLIs. Pick it if you want that. This project does one thing: agy delegation.

## Tools

| Tool | What it does |
|---|---|
| `antigravity_task` | Runs `agy --print` in `cwd`. Arguments: `model`, `effort`, `access`, `conversation_id`, `add_dirs`, `timeout_seconds`, `wait_seconds`. It returns `response`, `conversation_id`, `served_by`, `changed_files` (git repos only), `denied_actions` and `usage`. Runs longer than `wait_seconds` return a `job_id`. |
| `antigravity_job` | Waits for a job, or cancels it (`cancel: true`). Cancelling kills the whole process tree. |
| `antigravity_jobs` | Lists recent jobs. |
| `antigravity_models` | Lists the live models and the remaining quota per pool: Gemini vs Claude/GPT, 5-hour and weekly limits. |

### Access levels

| `access` | agy flags | Effect |
|---|---|---|
| `read-only` (default) | `--mode plan` | No changes. agy only writes a plan in its own state folder. |
| `edit` | `--mode accept-edits` | Edits files. Shell commands are auto-denied in headless mode and listed in `denied_actions`. |
| `full` | `--dangerously-skip-permissions` (+ `--sandbox` unless `sandbox: false`) | Everything is auto-approved, including shell commands. Use it only when you mean it. |

### Details worth knowing

- **Resume**: `agy --conversation <id>` silently falls back to the default model unless `--model` is passed again. The server stores cwd, model, effort and extra dirs per `conversation_id` in `%LOCALAPPDATA%\claude-antigravity-mcp\conversations.json` (or `~/claude-antigravity-mcp/` elsewhere) and re-applies them.
- **Backend check**: each run writes an agy log (`--log-file`). The server reads the backend label from that log and compares it with the requested model, flagging `misrouted` when they differ. agy's `--model` has silently misrouted in past releases. This idea comes from [Sh3rm/agy-mcp](https://github.com/Sh3rm/agy-mcp).
- **Quota errors**: when agy returns `RESOURCE_EXHAUSTED`, the result includes the current quota and suggests the other pool when it still has headroom.
- **Long prompts**: prompts over 20,000 characters are written to a private temp file that agy is asked to read, because Windows caps a command line at 32,767 characters.
- **Prompt passing**: the prompt is passed as `--print=<prompt>` in an argv array, with no shell. A prompt starting with `-` is never taken for a flag, and nothing is expanded by cmd.exe.
- **Timeouts**: the server passes `--print-timeout` to agy and kills the process tree 90 s after that if agy has not stopped.

## Install

1. Install the official CLI and sign in once:

   ```powershell
   irm https://antigravity.google/cli/install.ps1 | iex     # Windows
   ```
   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash   # macOS / Linux
   ```

2. Clone this repo and run the check:

   ```bash
   git clone https://github.com/aristidew1/claude-antigravity-mcp
   node claude-antigravity-mcp/src/cli.mjs --check
   ```

3. Register it with Claude Code:

   ```bash
   claude mcp add -s user antigravity -- node /absolute/path/to/claude-antigravity-mcp/src/cli.mjs
   ```

   Or add it to an MCP client config by hand:

   ```json
   "antigravity": {
     "command": "node",
     "args": ["C:\\path\\to\\claude-antigravity-mcp\\src\\cli.mjs"],
     "env": { "AGY_BIN": "C:\\Users\\you\\AppData\\Local\\agy\\bin\\agy.exe" }
   }
   ```

   `AGY_BIN` is optional. The server looks in `%LOCALAPPDATA%\agy\bin\agy.exe`, then `~/.local/bin/agy`, then `PATH`. Set `AGY_MCP_MAX_CONCURRENT` (default 2) to change how many runs go at once.

## Test

```bash
node test/smoke.mjs                                      # protocol + helpers, spends no quota
node test/smoke.mjs --task claude-sonnet-5-5-low         # real runs: edit, resume, long prompt, jobs
node test/smoke.mjs --quota-model gemini-4-carbon-low    # only while that pool is exhausted
```

## Credits

The stdio MCP layer is adapted from [claude-codex-mcp](https://github.com/aikazu/claude-codex-mcp) (MIT). Backend verification comes from [Sh3rm/agy-mcp](https://github.com/Sh3rm/agy-mcp), and quota-aware errors from [agent-intern](https://github.com/SinanTufekci/agent-intern).

This is an unofficial community project, not affiliated with Google.

## License

MIT
