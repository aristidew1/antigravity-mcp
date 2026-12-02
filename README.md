<p align="center">
  <img src="assets/banner.svg" alt="claude-antigravity-mcp: MCP server for the Google Antigravity CLI (agy)" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-00ADD8"></a>
  <img alt="Node.js 20+" src="https://img.shields.io/badge/node-%E2%89%A520-339933">
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-brightgreen">
  <img alt="Tested with agy 1.5.22" src="https://img.shields.io/badge/agy-1.5.x-4c8bf5">
  <img alt="Windows, macOS, Linux" src="https://img.shields.io/badge/os-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
</p>

# Antigravity MCP server (agy MCP) for Claude Code, Codex and Cursor

**claude-antigravity-mcp** is an MCP server for the **Google Antigravity CLI (`agy`)**. It lets Claude Code, Claude Desktop, OpenAI Codex, Cursor or any other MCP client hand tasks to Antigravity: Gemini 4, Claude or GPT models, through your own Antigravity account. You don't need an API key.

- **Three access levels enforced by agy itself**: `read-only` (plan mode), `edit` (file edits, no shell), `full` (everything, sandboxed by default).
- **Background jobs**: long runs return a `job_id` that you can wait on or cancel. Cancelling kills the whole process tree.
- **Reliable resume**: each `conversation_id` keeps its model, effort and folders, because agy forgets the model when you resume.
- **Results you can check**: `changed_files`, `denied_actions`, token `usage`, and `served_by`, the backend model agy's own log says answered.
- **Quota-aware**: `antigravity_models` shows the remaining quota in each pool, and a quota error suggests the other pool.
- **Zero dependencies**: plain Node.js 20+, no SDK, no build step. Windows-first, also works on macOS and Linux.

## Quick start

```bash
# 1. Install the official Antigravity CLI and sign in once (run `agy` interactively)
irm https://antigravity.google/cli/install.ps1 | iex            # Windows PowerShell
curl -fsSL https://antigravity.google/cli/install.sh | bash     # macOS / Linux

# 2. Get the server and check that it finds agy and your account
git clone https://github.com/aristidew1/claude-antigravity-mcp
node claude-antigravity-mcp/src/cli.mjs --check

# 3. Register it with Claude Code
claude mcp add -s user antigravity -- node /absolute/path/to/claude-antigravity-mcp/src/cli.mjs
```

Then ask your agent something like: *"Ask Antigravity with gemini-4-neon-high to review src/ in read-only mode."*

### Let your agent install it

Paste this into Claude Code, Codex or any coding agent:

```text
Install the MCP server from https://github.com/aristidew1/claude-antigravity-mcp.
1. Check that `agy --version` works. If it doesn't, tell me to install the Antigravity CLI and sign in.
2. Clone the repo into a tools folder and run `node src/cli.mjs --check`. Show me the output.
3. Register it as an MCP server named "antigravity" for the client you are running in (command: node, args: [absolute path to src/cli.mjs]).
4. Tell me to restart the session, then call `antigravity_models` to confirm it works.
Do not run paid agy tasks without asking me first.
```

## Configure other MCP clients

<details>
<summary><b>Claude Desktop</b> (<code>claude_desktop_config.json</code>) and <b>Cursor</b> (<code>~/.cursor/mcp.json</code>)</summary>

```json
{
  "mcpServers": {
    "antigravity": {
      "command": "node",
      "args": ["C:\\path\\to\\claude-antigravity-mcp\\src\\cli.mjs"]
    }
  }
}
```
</details>

<details>
<summary><b>OpenAI Codex CLI</b> (<code>~/.codex/config.toml</code>)</summary>

```toml
[mcp_servers.antigravity]
command = "node"
args = ["/absolute/path/to/claude-antigravity-mcp/src/cli.mjs"]
```
</details>

Optional environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `AGY_BIN` | auto | Path to `agy`. Otherwise the server looks in `%LOCALAPPDATA%\agy\bin\agy.exe`, then `~/.local/bin/agy`, then `PATH`. |
| `AGY_MCP_MAX_CONCURRENT` | `2` | How many agy runs may go at once. Further runs wait in a queue. |

## Tools

| Tool | What it does |
|---|---|
| `antigravity_task` | Runs `agy --print` in `cwd`. Arguments: `prompt`, `cwd`, `model`, `effort` (low…max), `access`, `sandbox`, `conversation_id`, `add_dirs`, `timeout_seconds`, `wait_seconds`. It returns `response`, `conversation_id`, `served_by`, `changed_files` (git repos only), `denied_actions` and `usage`. Runs longer than `wait_seconds` return a `job_id`. |
| `antigravity_job` | Waits for a job, or cancels it with `cancel: true`. |
| `antigravity_jobs` | Lists recent jobs. |
| `antigravity_models` | Lists the live models (`agy models`) and the remaining quota per pool: Gemini vs Claude/GPT, 5-hour and weekly limits. |

### Access levels

| `access` | agy flags | Effect |
|---|---|---|
| `read-only` (default) | `--mode plan` | No changes. agy only writes a plan in its own state folder. |
| `edit` | `--mode accept-edits` | Edits files. Shell commands are auto-denied in headless mode and listed in `denied_actions`. |
| `full` | `--dangerously-skip-permissions` (+ `--sandbox` unless `sandbox: false`) | Everything is auto-approved, including shell commands. Use it only when you mean it. |

## How it works

- **Prompt passing**: the prompt goes in as `--print=<prompt>` in an argv array, with no shell and stdin closed. A prompt starting with `-` is never taken for a flag, and cmd.exe never expands anything.
- **Long prompts**: prompts over 20,000 characters are written to a private temp file that agy is asked to read, because Windows caps a command line at 32,767 characters.
- **Resume**: `agy --conversation <id>` silently falls back to the default model unless `--model` is passed again. The server stores cwd, model, effort and extra dirs for each `conversation_id` in `%LOCALAPPDATA%\claude-antigravity-mcp\conversations.json` (or `~/claude-antigravity-mcp/` elsewhere) and passes them again.
- **Backend check**: each run writes an agy log (`--log-file`). The server reads the backend label from that log and flags `misrouted` when it differs from the requested model.
- **Quota errors**: when agy returns `RESOURCE_EXHAUSTED`, the result includes the current quota and suggests the other pool if it still has headroom.
- **Timeouts**: the server passes `--print-timeout` to agy and kills the process tree 90 s after that if agy has not stopped.

## FAQ

**How do I use Google Antigravity from Claude Code?**
Install the `agy` CLI, sign in once, then register this server with `claude mcp add` (see [Quick start](#quick-start)). Claude can then call `antigravity_task` to delegate work to Antigravity.

**Can Claude Code or Codex use Gemini 4 through Antigravity?**
Yes. Pass any model that `agy models` lists, for example `gemini-4-neon-high`, as `model`. `antigravity_models` shows the live list.

**Does it need an API key? What does it cost?**
No API key. It uses the account you signed in to with `agy`, and each run counts against that account's Antigravity quota. Gemini models and Claude/GPT models draw on separate pools.

**Can Antigravity break my repo?**
Not by default: the default access level is `read-only` (agy plan mode). `edit` allows file edits but no shell commands, and `full` runs in agy's sandbox unless you turn that off.

**Does it work on Windows?**
Yes. Windows is the main target: no cmd.exe, a process-tree kill with `taskkill /T`, long prompts passed through a file, and tolerance for the UTF-8 BOM that PowerShell 5.1 adds.

**Is this the Gemini CLI?**
No. This wraps the Antigravity CLI (`agy`), not `gemini`.

## Test

```bash
node test/smoke.mjs                                      # protocol + helpers, spends no quota
node test/smoke.mjs --task claude-sonnet-5-5-low         # real runs: edit, resume, long prompt, jobs
node test/smoke.mjs --quota-model gemini-4-carbon-low    # only while that pool is exhausted
```

## Similar projects

Other agy MCP servers, each with different trade-offs:

- [tphakala/agy-mcp](https://github.com/tphakala/agy-mcp) (Go): durable async jobs, stdio and HTTP transports. Always runs with skip-permissions.
- [Boulea7/agy-mcp](https://github.com/Boulea7/agy-mcp) (Python, PyPI): 11 tools plus skill bundles.
- [PyModel/antigravity-mcp](https://github.com/PyModel/antigravity-mcp) (TypeScript, npm): model routing and resumable sessions for Pi, OpenCode, Codex and Claude Code.
- [bangya96/agycli-mcp](https://github.com/bangya96/agycli-mcp) (Node, zero dependencies): plan, ask and edit modes, plus a completion-wake hook.
- [x51xxx/antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server) (TypeScript, npm): review, digest, batch and worktree tools.
- [Sh3rm/agy-mcp](https://github.com/Sh3rm/agy-mcp): verifies which backend answered.
- [agent-intern](https://github.com/SinanTufekci/agent-intern): many CLIs at once, images, swarms.

Pick this one if you want edits without shell access (`accept-edits`), per-conversation model memory, backend verification, and a single dependency-free Node server that runs well on Windows.

## Credits

The stdio MCP layer is adapted from [claude-codex-mcp](https://github.com/aikazu/claude-codex-mcp) (MIT). Backend verification comes from [Sh3rm/agy-mcp](https://github.com/Sh3rm/agy-mcp), and quota-aware errors from [agent-intern](https://github.com/SinanTufekci/agent-intern).

This is an unofficial community project, not affiliated with Google or Anthropic. If it saves you time, a ⭐ helps other people find it.

## License

MIT
