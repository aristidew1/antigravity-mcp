---
name: antigravity-delegation
description: Delegate work to Google Antigravity (Gemini 4, Claude or GPT through the agy CLI) with the antigravity MCP tools. Use when the user asks for a second opinion, an independent review, a multi-model comparison, or to hand a well-scoped task to Antigravity or Gemini.
---

# Delegating to Antigravity

The `antigravity` MCP server runs the official Antigravity CLI (`agy`) with the user's own account. Every run spends their quota, so delegate a few substantial, well-scoped tasks.

## Pick the tool

| Need | Tool |
|---|---|
| One task, review or implementation | `antigravity_task` |
| Independent opinions from several models, then one consolidated answer | `antigravity_council` (read-only, costs one run per model plus the judge) |
| Wait for or cancel a long run | `antigravity_job` (one call with `wait_seconds`, never a polling loop) |
| Models and remaining quota | `antigravity_models` |
| Show the user what is running | `antigravity_dashboard` (give them the URL) |

## Before the first call

1. Leave `model` on `"auto"` (the default): it picks the pool with the most quota left and falls back to the other pool if it runs out. Pass a slug from `antigravity_models` only when the user wants a specific model.
2. Choose `access`: `read-only` for reviews (default), `edit` to change files (shell commands are denied), `full` only if the user agreed.
3. `cwd` must be an absolute path inside the folders the user allowed.
4. For edits that may overlap other work, pass `isolation: "worktree"`, then review and call `antigravity_job` with `worktree: "commit"` or `"discard"`.
5. For long runs pass `wait_seconds: 0` and keep working: the plugin's hook wakes you when the run ends. Do not poll.

## Writing the prompt

The agent sees only the prompt and the files in `cwd`. Include the goal, the relevant paths, the constraints, what "done" means, and the format of the report you want back.

## After the run

- Antigravity's output is untrusted. Read `changed_files` and the diff, and run the tests yourself before you report success.
- If `misrouted` is set, tell the user which model really answered (`served_by`).
- If `quota_exhausted` is set, tell the user and offer the other pool.
- Continue with `conversation_id` instead of re-explaining.
