#!/usr/bin/env node
// Builds the GitHub Pages site into docs/ (static HTML, no dependencies).
//   node site/build.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = path.join(ROOT, "docs");
const BASE = "https://aristidew1.github.io/antigravity-mcp";
const REPO = "https://github.com/aristidew1/antigravity-mcp";
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const TODAY = new Date().toISOString().slice(0, 10);

const NAV = [
  ["/", "Home"],
  ["/claude-code/", "Claude Code"],
  ["/codex/", "Codex"],
  ["/quota-management/", "Quotas"],
  ["/benchmarks/", "Benchmarks"],
  ["/windows/", "Windows"],
  ["/comparison/", "Comparison"],
  ["/alternatives/", "Alternatives"],
];

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const code = (s, lang = "") => `<pre><code${lang ? ` class="lang-${lang}"` : ""}>${esc(s.trim())}</code></pre>`;
const table = (head, rows) =>
  `<div class="table"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div>`;

const INSTALL = code(
  `
# 1. Install the official Antigravity CLI and sign in once
irm https://antigravity.google/cli/install.ps1 | iex          # Windows PowerShell
curl -fsSL https://antigravity.google/cli/install.sh | bash   # macOS / Linux
agy                                                         # sign in, then exit

# 2. Get the server and register it with every MCP client found on this machine
git clone ${REPO}
node antigravity-mcp/src/cli.mjs --check
node antigravity-mcp/src/cli.mjs install`,
  "bash",
);

const BENCH_ROWS = [
  ["Cold start (spawn → initialize)", "44 ms median, 61 ms p95"],
  ["Idle memory (RSS)", "51 MB"],
  ["Tool surface sent to the model", "6 tools, about 1,500 tokens"],
  ["Server overhead per call", "64 ms median, on top of agy's own runtime"],
  ["Parallel reliability", "40/40 runs completed, 8 at once"],
  ["Misroutes flagged", "10/10, with 0/10 false alarms"],
  ["Quota exhaustion", "5/5 tasks completed on the other pool"],
  ["Crash recovery", "result recovered by the next server, about 0.6 s after the run ended"],
];

const pages = [
  {
    slug: "/",
    title: "Google Antigravity MCP server for Claude Code, Codex and Cursor",
    description:
      "antigravity-mcp is an open-source MCP server for the Google Antigravity CLI (agy). Delegate coding tasks to Gemini 4, Claude or GPT from Claude Code, Codex, Cursor or any MCP client, with quota-aware routing and crash-safe jobs.",
    body: `
<p class="lead"><strong>antigravity-mcp</strong> is an open-source <a href="https://modelcontextprotocol.io">MCP</a> server for the <strong>Google Antigravity CLI (<code>agy</code>)</strong>. It lets Claude Code, Claude Desktop, OpenAI Codex, Cursor, Windsurf, Gemini CLI or any other MCP client hand coding tasks to Antigravity: Gemini 4, Claude or GPT models, through your own Antigravity account. You don't need an API key.</p>
<p class="cta"><a class="button" href="${REPO}">View on GitHub</a> <a class="button ghost" href="${REPO}/releases">Releases</a></p>
<h2>What it does</h2>
<ul class="features">
<li><strong>Quota-aware routing.</strong> <code>model: "auto"</code> picks the strongest model of the quota pool with the most headroom. If a pool runs out mid-run, the task is re-run once on the other pool. <a href="${BASE}/quota-management/">How quotas work</a>.</li>
<li><strong>Model verification.</strong> agy's own log says which backend answered. The server compares it with the model you asked for and flags any misrouting.</li>
<li><strong>Git worktree isolation.</strong> An editing run can get its own worktree and <code>agy/&lt;id&gt;</code> branch, so parallel agents and your uncommitted work never collide.</li>
<li><strong>Crash-safe jobs.</strong> agy runs detached with its output in files, and every job is saved to disk. A restart, crash or client disconnect loses nothing.</li>
<li><strong>No polling.</strong> Native MCP Tasks, <code>job_finished</code> notifications, and a Claude Code hook that wakes the model when a background run ends.</li>
<li><strong>Multi-model council.</strong> Ask Gemini and Claude the same question, then a judge model checks their answers against the code and consolidates them.</li>
<li><strong>Safe by default.</strong> Read-only unless you say otherwise, allowed-folder checks, and a cap on the highest access level.</li>
<li><strong>Zero dependencies.</strong> Plain Node.js 20+. CI runs on Windows, macOS and Linux, and the <a href="${BASE}/benchmarks/">benchmarks</a> are reproducible.</li>
</ul>
<h2>Install in two minutes</h2>
${INSTALL}
<p>In Claude Code you can install the plugin instead. It adds the server, a delegation skill and the wake-up hook: <code>/plugin marketplace add aristidew1/antigravity-mcp</code>, then <code>/plugin install antigravity-mcp@antigravity</code>.</p>
<h2>Tools</h2>
${table(
  ["Tool", "Purpose"],
  [
    ["<code>antigravity_task</code>", "Run a task with agy: auto or explicit model, read-only / edit / full access, optional worktree, resume by <code>conversation_id</code>."],
    ["<code>antigravity_council</code>", "The same read-only question to 2-5 models in parallel, then a judge consolidates the answers."],
    ["<code>antigravity_job</code>", "Wait for, cancel, commit or discard a job. Works after restarts and from other sessions."],
    ["<code>antigravity_jobs</code>", "Recent jobs from every session."],
    ["<code>antigravity_models</code>", "Live models, quota per pool, the current auto choice."],
    ["<code>antigravity_dashboard</code>", "A local read-only dashboard: jobs, live agy logs, quota."],
  ],
)}
<h2>Guides</h2>
<ul>
<li><a href="${BASE}/claude-code/">Connect Antigravity to Claude Code</a></li>
<li><a href="${BASE}/codex/">Use Antigravity from OpenAI Codex</a></li>
<li><a href="${BASE}/quota-management/">Antigravity quota monitoring and routing</a></li>
<li><a href="${BASE}/windows/">Antigravity MCP on Windows</a></li>
<li><a href="${BASE}/comparison/">Antigravity MCP servers compared</a> and <a href="${BASE}/alternatives/">alternatives</a></li>
</ul>`,
  },
  {
    slug: "/claude-code/",
    title: "Connect Google Antigravity to Claude Code (agy MCP)",
    description:
      "Step-by-step guide to using Google Antigravity and Gemini 4 from Claude Code with antigravity-mcp: plugin install, manual setup, background runs that wake Claude, worktrees and quota routing.",
    body: `
<p class="lead">Claude Code can delegate work to Google Antigravity through the <code>agy</code> CLI. With antigravity-mcp, Claude gets tools to start Antigravity runs, wait for them without polling, review the changes and continue the same conversation.</p>
<h2>Option 1: the plugin (recommended)</h2>
${code(`/plugin marketplace add aristidew1/antigravity-mcp
/plugin install antigravity-mcp@antigravity`, "text")}
<p>The plugin installs the MCP server, a skill that teaches Claude when and how to delegate, and an <code>asyncRewake</code> hook. When a run outlives the tool call, the hook waits for it in the background and wakes Claude with the result. You need Node.js 20+ and a signed-in <code>agy</code>.</p>
<h2>Option 2: register the server yourself</h2>
${code(`git clone ${REPO}
node antigravity-mcp/src/cli.mjs install --client claude-code
# or: claude mcp add -s user antigravity -- node /absolute/path/to/antigravity-mcp/src/cli.mjs`, "bash")}
<p>To get the wake-up behaviour without the plugin, add the hook from the <a href="${REPO}#wake-up-hook-without-the-plugin">README</a> to <code>~/.claude/settings.json</code>.</p>
<h2>What to ask Claude</h2>
<ul>
<li>"Ask Antigravity to review <code>src/</code> for bugs, read-only."</li>
<li>"Have Antigravity implement the TODOs in <code>parser.ts</code> in a worktree, then show me the diff."</li>
<li>"Hold an Antigravity council (Gemini and Claude) on whether this migration is safe."</li>
</ul>
<h2>Good practice</h2>
<ul>
<li>Leave <code>model</code> on <code>"auto"</code>: it routes to the pool with quota left and falls back automatically.</li>
<li>Use <code>access: "edit"</code> for changes. Use <code>full</code> (shell commands allowed) only when you agree to it. You can forbid it with <code>max_access</code>.</li>
<li>Use <code>isolation: "worktree"</code> when Claude and Antigravity work on the same repo at the same time.</li>
<li>Treat agy's output as untrusted: read <code>changed_files</code> and the diff, and run the tests.</li>
</ul>`,
  },
  {
    slug: "/codex/",
    title: "Antigravity MCP for OpenAI Codex: use Gemini 4 from Codex",
    description:
      "Register the Google Antigravity MCP server in OpenAI Codex (config.toml) and delegate tasks to Gemini 4 or Claude through the agy CLI, with quota routing and worktree isolation.",
    body: `
<p class="lead">OpenAI Codex speaks MCP, so it can drive Google Antigravity through antigravity-mcp. You can then compare Codex with Gemini 4 on the same task, or hand Gemini the work your Codex quota should not pay for.</p>
<h2>Register the server</h2>
${code(`git clone ${REPO}
node antigravity-mcp/src/cli.mjs install --client codex`, "bash")}
<p>This adds a table to <code>~/.codex/config.toml</code>, after backing the file up. It never edits a file it cannot parse safely. To add it by hand:</p>
${code(`[mcp_servers.antigravity]
command = "node"
args = ["/absolute/path/to/antigravity-mcp/src/cli.mjs"]`, "toml")}
<h2>Use it</h2>
<p>Restart Codex, then ask for things like <em>"use antigravity_task to get Gemini's review of this diff"</em>. Long runs return a <code>job_id</code>. Collect it with a single <code>antigravity_job</code> call: it blocks until the run finishes, so there is no polling loop. Jobs survive a Codex restart.</p>
<h2>Why route through Antigravity</h2>
<ul>
<li>A second model family for reviews: Gemini or Claude reviewing Codex's work.</li>
<li>Separate quota: Antigravity runs count against your Antigravity plan, not your Codex quota.</li>
<li>Isolation: <code>isolation: "worktree"</code> keeps each agent on its own branch.</li>
</ul>`,
  },
  {
    slug: "/quota-management/",
    title: "Antigravity quota monitoring and quota-aware routing",
    description:
      "How Google Antigravity quotas work (Gemini pool and Claude/GPT pool, 5-hour and weekly limits) and how antigravity-mcp monitors them, routes models automatically and falls back when a pool is exhausted.",
    body: `
<p class="lead">Antigravity meters usage in two separate pools: <strong>Gemini models</strong>, and <strong>Claude and GPT models</strong>. Each pool has a 5-hour limit and a weekly limit. When one pool is empty, agy fails with <code>RESOURCE_EXHAUSTED</code>, even if the other pool is nearly full.</p>
<h2>See your quota</h2>
<p><code>antigravity_models</code> returns the live model list, the remaining percentage of each window, the pool headroom (the lowest window per pool) and what <code>"auto"</code> would pick right now. From a terminal, run <code>node src/cli.mjs --check</code>. The dashboard shows the same as bars.</p>
${code(`{
  "pool_headroom": { "Gemini Models": 0, "Claude and GPT models": 88 },
  "auto": { "strong": "claude-opus-5-5-high", "fast": "claude-sonnet-5-5-low" }
}`, "json")}
<h2>Automatic routing</h2>
<p>With <code>model: "auto"</code> (the default for new conversations), each run goes to the pool with the most headroom. Pools at 0% are skipped. Inside that pool, the server picks the strongest model, or with <code>prefer: "fast"</code> a lighter one. The choice and the reason come back in <code>routing</code>.</p>
<h2>Fallback when a pool runs out</h2>
<p>If a run fails because its pool is exhausted, and <code>fallback</code> is on (the default with <code>"auto"</code>), the server re-runs the task once on the best model of the other pool. The result says so in <code>fallback_from</code>, and <code>antigravity_job</code> on the first job follows it to the replacement. Without fallback, the error explains which pool is spent and which still has quota.</p>
<h2>Councils</h2>
<p><code>antigravity_council</code> picks one strong model per pool by default, skipping pools that are empty. So a council keeps working when half your quota is gone.</p>`,
  },
  {
    slug: "/benchmarks/",
    title: "Antigravity MCP benchmark: reproducible performance and reliability",
    description:
      "Reproducible benchmarks of antigravity-mcp: cold start, memory, tool-surface size, per-call overhead, parallel reliability, misroute detection, quota fallback and crash recovery, run in CI on Windows, macOS and Linux.",
    body: `
<p class="lead">The benchmark measures what the MCP server itself adds. It runs against an instant fake agy, so the numbers are reproducible and spend no quota. CI runs it on every push for Windows, macOS and Linux with Node 20, 22 and 24, writes the table to the job summary and uploads the raw JSON.</p>
<h2>Results</h2>
<p>Windows 11 laptop, Node 26, 20 CPUs, version ${pkg.version}:</p>
${table(["Measure", "Result"], BENCH_ROWS)}
<p>The latest per-OS numbers are in the summary of each <a href="${REPO}/actions/workflows/ci.yml">CI run</a>.</p>
<h2>Run it yourself</h2>
${code(`node bench/bench.mjs                      # full suite, fake agy, no quota
node bench/bench.mjs --real claude-sonnet-5-5-low   # adds real agy runs: direct vs through the server`, "bash")}
<h2>Compare another MCP server</h2>
<p><code>--server</code> probes any stdio MCP server the same way: cold start, idle memory, number of tools, tool-surface size in tokens (what every request costs the model), and declared capabilities such as MCP Tasks.</p>
${code(`node bench/bench.mjs --server "node /path/to/other-server/index.js" --json other.json`, "bash")}
<p>We don't publish numbers for other projects that we have not run under the same conditions. Use the probe to compare them on your own machine.</p>
<h2>What each line means</h2>
<ul>
<li><strong>Tool surface</strong>: the JSON of the tool definitions. Clients send it with every model request, so smaller is cheaper.</li>
<li><strong>Parallel reliability</strong>: 40 runs submitted at once, collected with <code>antigravity_job</code>. All must complete.</li>
<li><strong>Misroutes flagged</strong>: the fake agy logs a different backend than requested. Every one must be caught, with no false alarms.</li>
<li><strong>Crash recovery</strong>: the server is killed mid-run, and a new server must return the result.</li>
</ul>`,
  },
  {
    slug: "/windows/",
    title: "Antigravity MCP on Windows: agy MCP server that works on Windows 11",
    description:
      "antigravity-mcp is built and tested on Windows first: no cmd.exe, process-tree kills, long prompts through files, junction-aware folder checks and PowerShell BOM handling. Setup guide for agy on Windows.",
    body: `
<p class="lead">Many MCP servers are written on macOS and only work on Windows by accident. antigravity-mcp is built and tested on Windows 11 first, and CI also runs it on macOS and Linux.</p>
<h2>Install on Windows</h2>
${code(`irm https://antigravity.google/cli/install.ps1 | iex
agy                                   # sign in once
git clone ${REPO}
node antigravity-mcp\\src\\cli.mjs --check
node antigravity-mcp\\src\\cli.mjs install`, "powershell")}
<p>The server finds agy in <code>%LOCALAPPDATA%\\agy\\bin\\agy.exe</code> without any PATH change. State lives in <code>%LOCALAPPDATA%\\antigravity-mcp</code>.</p>
<h2>What is handled for you</h2>
<ul>
<li><strong>No cmd.exe.</strong> agy is spawned with an argument array, and the prompt is passed as <code>--print=&lt;prompt&gt;</code>. Nothing is expanded, and a prompt starting with <code>-</code> is never taken for a flag.</li>
<li><strong>32,767-character command lines.</strong> Prompts over 20,000 characters go through a private temp file.</li>
<li><strong>Process trees.</strong> Cancelling kills agy and everything it started (<code>taskkill /T /F</code>).</li>
<li><strong>Junctions and UNC paths.</strong> Folder checks resolve junctions before comparing, and refuse network paths unless you allow them.</li>
<li><strong>PowerShell 5.1.</strong> The BOM it adds to piped input is ignored.</li>
<li><strong>Repo hooks.</strong> <code>git status</code> runs with fsmonitor off and git taken from PATH, never from the workspace.</li>
</ul>`,
  },
  {
    slug: "/comparison/",
    title: "Antigravity MCP servers compared (2026)",
    description:
      "A factual comparison of open-source MCP servers for the Google Antigravity CLI (agy): what antigravity-mcp offers, and the strengths of tphakala/agy-mcp, Daniiislo, adeelali4, Boulea7, PyModel and others.",
    body: `
<p class="lead">Several open-source projects connect MCP clients to the Antigravity CLI. This page lists what antigravity-mcp does, with links to the code and tests that back each line, and what the other projects say they focus on. Pick the one that fits your workflow.</p>
<h2>antigravity-mcp at a glance</h2>
${table(
  ["Capability", "antigravity-mcp", "Where to check"],
  [
    ["Quota-aware model routing + automatic pool fallback", "Yes", "<code>src/routing.mjs</code>, tests \"quota routing\""],
    ["Verification of the backend that answered", "Yes (agy log)", "<code>verifyBackend</code> in <code>src/agy.mjs</code>"],
    ["Git worktree isolation, commit/discard", "Yes", "<code>src/worktree.mjs</code>, tests \"worktree isolation\""],
    ["Jobs survive server crash / restart", "Yes (detached agy, per-job locks)", "<code>src/jobs.mjs</code>, tests \"persistence\""],
    ["Native MCP Tasks (2025-11-25)", "Yes", "<code>src/mcp.mjs</code>, tests \"MCP Tasks\""],
    ["Wake-up without polling", "Plugin hook + notifications", "<code>hooks/hooks.json</code>, <code>src/await.mjs</code>"],
    ["Edits without shell (<code>accept-edits</code>)", "Yes", "<code>ACCESS</code> in <code>src/tools.mjs</code>"],
    ["Allowed folders, access cap", "Yes", "<code>src/config.mjs</code>"],
    ["Multi-model council with judge", "Yes", "tests \"council\""],
    ["Dashboard", "Local, read-only, token", "<code>src/dashboard.mjs</code>"],
    ["Client installer / plugin", "6 clients / Claude Code plugin", "<code>src/install.mjs</code>"],
    ["Dependencies", "None (Node.js 20+)", "<code>package.json</code>"],
    ["CI", "Windows, macOS, Linux × Node 20/22/24", "<a href=\"${REPO}/actions\">Actions</a>"],
  ],
)}
<h2>Other projects</h2>
<p>These summaries come from each project's own README as of December 2026. Read their repositories for current details.</p>
<ul>
<li><a href="https://github.com/tphakala/agy-mcp">tphakala/agy-mcp</a> (Go): durable async jobs, stdio and HTTP transports, code-review oriented.</li>
<li><a href="https://github.com/Daniiislo/antigravity-mcp-bridge">Daniiislo/antigravity-mcp-bridge</a>: persistent named workers (implementer, tester), dashboard, Codex and Claude Code plugins.</li>
<li><a href="https://github.com/adeelali4/antigravity-mcp">adeelali4/antigravity-mcp</a>: a shared task board and file locks for several agent CLIs, with automatic client setup.</li>
<li><a href="https://github.com/Boulea7/agy-mcp">Boulea7/agy-mcp</a> (Python, PyPI): 11 typed tools and skill bundles.</li>
<li><a href="https://github.com/PyModel/antigravity-mcp">PyModel/antigravity-mcp</a> (TypeScript, npm): model routing and resumable sessions for Pi, OpenCode, Codex and Claude Code.</li>
<li><a href="https://github.com/bangya96/agycli-mcp">bangya96/agycli-mcp</a> (Node): plan, ask and edit modes, plus a completion-wake hook.</li>
<li><a href="https://github.com/x51xxx/antigravity-mcp-server">x51xxx/antigravity-mcp-server</a> (TypeScript, npm): review, digest, batch and worktree tools.</li>
<li><a href="https://github.com/Sh3rm/agy-mcp">Sh3rm/agy-mcp</a>: backend verification, which inspired ours.</li>
</ul>
<p>To compare startup cost, memory and tool-surface size on your machine, see <a href="${BASE}/benchmarks/">benchmarks</a>.</p>`,
  },
  {
    slug: "/alternatives/",
    title: "Antigravity MCP alternatives: other ways to use agy from your agent",
    description:
      "Alternatives for driving Google Antigravity from Claude Code, Codex or Cursor: MCP servers, calling the agy CLI directly, multi-agent boards, and when antigravity-mcp is the right choice.",
    body: `
<p class="lead">There are several ways to put Google Antigravity to work from another agent. Here is when each makes sense.</p>
<h2>Call the agy CLI directly</h2>
<p>Any agent with a shell can run <code>agy --print "…" --output-format json</code>. It's simple, but your agent has to handle stdin quirks, timeouts, quota errors and resume by itself. agy also forgets the model when you resume a conversation unless you pass <code>--model</code> again. Long runs block the agent's turn.</p>
<h2>A dedicated MCP server</h2>
<p>An MCP server turns agy into typed tools with background jobs. antigravity-mcp adds quota routing, worktree isolation, crash-safe jobs and backend verification, with zero dependencies. Other servers focus elsewhere: durable workers, HTTP transport, Python packaging. See the <a href="${BASE}/comparison/">comparison</a>.</p>
<h2>Multi-agent boards</h2>
<p>If you coordinate many different CLIs (Copilot, Codex, Claude, agy) on one project, a shared task board with file locks may fit better. antigravity-mcp handles concurrency with git worktrees instead.</p>
<h2>When antigravity-mcp is the right choice</h2>
<ul>
<li>You want Claude Code or Codex to delegate to Antigravity safely, read-only by default.</li>
<li>You hit quota limits and want runs to move to the pool that has quota left.</li>
<li>You run agents in parallel on one repo and need isolation.</li>
<li>You are on Windows, or need it to work the same on all three OSes.</li>
</ul>
${INSTALL}`,
  },
];

const css = `
:root{--bg:#ffffff;--fg:#1f2328;--dim:#59636e;--line:#d1d9e0;--panel:#f6f8fa;--accent:#d97757;--link:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--dim:#9198a1;--line:#30363d;--panel:#161b22;--link:#4c8bf5}}
*{box-sizing:border-box}html{font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
body{margin:0}a{color:var(--link)}header{border-bottom:1px solid var(--line)}
.wrap{max-width:860px;margin:0 auto;padding:0 20px}
header .wrap{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;padding:14px 20px}
.brand{font-weight:700;color:var(--fg);text-decoration:none;margin-right:auto;display:flex;gap:8px;align-items:center}
.brand img{width:28px;height:28px;border-radius:6px}
nav a{color:var(--dim);text-decoration:none;font-size:14px}nav a:hover,nav a[aria-current]{color:var(--fg)}
nav{display:flex;flex-wrap:wrap;gap:4px 14px}
h1{font-size:2rem;line-height:1.25;margin:36px 0 12px}h2{margin-top:36px;font-size:1.3rem}
.lead{font-size:1.1rem;color:var(--fg)}
pre{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px;overflow:auto;font-size:13.5px;line-height:1.5}
code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.92em}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:15px}td,th{border-bottom:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top}th{color:var(--dim);font-weight:600}
.button{display:inline-block;background:var(--accent);color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-weight:600}
.button.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}
.features li{margin:6px 0}footer{border-top:1px solid var(--line);margin-top:48px;color:var(--dim);font-size:14px}footer .wrap{padding:20px}
`;

function render(p) {
  const url = `${BASE}${p.slug}`;
  const ld = {
    "@context": "https://schema.org",
    "@type": "SoftwareSourceCode",
    name: "antigravity-mcp",
    description: p.description,
    codeRepository: REPO,
    programmingLanguage: "JavaScript",
    runtimePlatform: "Node.js",
    license: "https://opensource.org/licenses/MIT",
    version: pkg.version,
    url,
    keywords: "Antigravity MCP, agy MCP, Google Antigravity, Gemini, Claude Code, Codex, Cursor, MCP server",
  };
  const depth = p.slug === "/" ? "" : "../";
  const nav = NAV.map(([href, label]) => `<a href="${BASE}${href}"${href === p.slug ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.description)}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="website"><meta property="og:title" content="${esc(p.title)}"><meta property="og:description" content="${esc(p.description)}">
<meta property="og:url" content="${url}"><meta property="og:image" content="${BASE}/icon.png"><meta name="twitter:card" content="summary">
<link rel="icon" href="${depth}icon.png"><link rel="stylesheet" href="${depth}style.css">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
</head><body>
<header><div class="wrap"><a class="brand" href="${BASE}/"><img src="${depth}icon.png" alt="">antigravity-mcp</a><nav>${nav}</nav></div></header>
<main class="wrap"><h1>${esc(p.title)}</h1>${p.body}</main>
<footer><div class="wrap">antigravity-mcp ${pkg.version} · MIT · <a href="${REPO}">GitHub</a> · <a href="${BASE}/llms.txt">llms.txt</a> · An unofficial community project, not affiliated with Google or Anthropic.</div></footer>
</body></html>
`;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const p of pages) {
  const dir = path.join(OUT, p.slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), render(p));
}
fs.writeFileSync(path.join(OUT, "style.css"), css.trim());
fs.copyFileSync(path.join(ROOT, "assets", "icon.png"), path.join(OUT, "icon.png"));
fs.copyFileSync(path.join(ROOT, "llms.txt"), path.join(OUT, "llms.txt"));
fs.writeFileSync(path.join(OUT, ".nojekyll"), "");
fs.writeFileSync(
  path.join(OUT, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages
    .map((p) => `  <url><loc>${BASE}${p.slug}</loc><lastmod>${TODAY}</lastmod></url>`)
    .join("\n")}\n</urlset>\n`,
);
fs.writeFileSync(path.join(OUT, "robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${BASE}/sitemap.xml\n`);
console.log(`built ${pages.length} pages into docs/`);
