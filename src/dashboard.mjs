// Local read-only dashboard: jobs from every session that shares the state folder, live agy logs, quota.
// Loopback only, a random token per process, Host header checked (no DNS rebinding), strict CSP,
// no external assets.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseUsage, runAgy } from "./agy.mjs";
import { isRunDir } from "./jobs.mjs";

/** Only files inside a run folder this server creates are ever read. */
const safeRunFile = (file, runDir) =>
  isRunDir(runDir) && typeof file === "string" && path.dirname(path.resolve(file)) === path.resolve(runDir) ? file : null;

const tailFile = (file, bytes = 6000) => {
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return "";
  }
};

function readDir(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          if (!fs.lstatSync(path.join(dir, f)).isFile()) return null; // no symlinks
          return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

const brief = (j) => ({
  id: j.id,
  status: j.status,
  model: j.meta?.model || "agy default",
  access: j.meta?.access,
  council: j.meta?.councilId || null,
  role: j.meta?.role || null,
  cwd: j.cwd,
  prompt: j.meta?.promptPreview || "",
  createdAt: j.createdAt,
  startedAt: j.startedAt,
  finishedAt: j.finishedAt,
  servedBy: j.backendLabel,
  changed: Array.isArray(j.changedFiles) ? j.changedFiles.length : null,
});

export async function startDashboard({ stateDir, getBin, port = 0, host = "127.0.0.1", keepAlive = false }) {
  const token = crypto.randomBytes(18).toString("base64url");
  const jobsDir = path.join(stateDir, "jobs");
  let quota = { at: 0, data: null, pending: null };

  async function getQuota() {
    if (Date.now() - quota.at < 60_000 || quota.pending) return quota.data;
    quota.pending = runAgy(getBin(), ["usage"], 60_000)
      .then((r) => {
        quota = { at: Date.now(), data: r.status === 0 ? parseUsage(r.stdout) : null, pending: null };
      })
      .catch(() => {
        quota = { at: Date.now(), data: null, pending: null };
      });
    await quota.pending;
    return quota.data;
  }

  const server = http.createServer((req, res) => handle(req, res).catch(() => res.headersSent || (res.writeHead(500), res.end())));
  async function handle(req, res) {
    const deny = (code, msg) => {
      res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
      res.end(msg);
    };
    const addr = server.address();
    const allowedHosts = [`127.0.0.1:${addr.port}`, `localhost:${addr.port}`];
    if (req.method !== "GET") return deny(405, "read-only");
    if (!allowedHosts.includes(req.headers.host)) return deny(403, "bad host");
    let url;
    try {
      url = new URL(req.url, `http://${allowedHosts[0]}`);
    } catch {
      return deny(400, "bad request");
    }
    const given = Buffer.from(url.searchParams.get("token") || "");
    const want = Buffer.from(token);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return deny(401, "missing or wrong token");

    const json = (data) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    };
    try {
      if (url.pathname === "/") {
        const nonce = crypto.randomBytes(12).toString("base64");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        });
        return res.end(PAGE.replaceAll("__NONCE__", nonce));
      }
      if (url.pathname === "/api/jobs") {
        const jobs = readDir(jobsDir).slice(0, 100).map(brief);
        const councils = readDir(path.join(stateDir, "councils")).slice(0, 30);
        return json({ jobs, councils, now: Date.now() });
      }
      if (url.pathname === "/api/quota") return json({ quota: await getQuota() });
      const m = url.pathname.match(/^\/api\/job\/([a-f0-9]{8,32})$/);
      if (m) {
        let job;
        try {
          const file = path.join(jobsDir, `${m[1]}.json`);
          if (!fs.lstatSync(file).isFile()) throw new Error("not a file");
          job = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch {
          return deny(404, "no such job");
        }
        const log = safeRunFile(job.logFile, job.runDir);
        const err = safeRunFile(job.errFile, job.runDir);
        const live = job.status === "running" ? { log: log ? tailFile(log) : "", stderr: err ? tailFile(err, 3000) : "" } : null;
        return json({ job: { ...job, gitBefore: undefined }, live });
      }
      return deny(404, "not found");
    } catch {
      return deny(500, "internal error");
    }
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  if (!keepAlive) server.unref(); // inside the MCP server, never keep the process alive on its own
  const { port: actual } = server.address();
  return { url: `http://127.0.0.1:${actual}/?token=${token}`, close: () => server.close() };
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Antigravity MCP dashboard</title>
<style nonce="__NONCE__">
:root{color-scheme:dark;--bg:#0d1117;--panel:#161b22;--line:#30363d;--fg:#e6edf3;--dim:#8b949e;--ok:#3fb950;--run:#4c8bf5;--bad:#f85149;--warn:#d29922}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
header{display:flex;gap:16px;align-items:center;padding:14px 20px;border-bottom:1px solid var(--line)}
h1{font-size:16px;margin:0}h2{font-size:13px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em;margin:18px 0 8px}
main{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:16px;padding:0 20px 20px}
.quota{display:flex;gap:14px;flex-wrap:wrap;margin-left:auto}.q{min-width:170px}.q small{color:var(--dim);display:block;font-size:11px}
.bar{height:6px;background:var(--line);border-radius:3px;overflow:hidden}.bar i{display:block;height:100%;background:var(--run)}
table{width:100%;border-collapse:collapse}td,th{padding:7px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{color:var(--dim);font-weight:500;font-size:12px}tr.row{cursor:pointer}tr.row:hover,tr.sel{background:var(--panel)}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;border:1px solid currentColor}
.completed{color:var(--ok)}.running,.queued{color:var(--run)}.failed{color:var(--bad)}.cancelled{color:var(--warn)}
.dim{color:var(--dim)}.mono,pre{font-family:ui-monospace,Consolas,monospace;font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:10px;max-height:420px;overflow:auto}
.panel{position:sticky;top:10px;align-self:start}.kv{display:grid;grid-template-columns:120px 1fr;gap:4px 10px}
@media (max-width:900px){main{grid-template-columns:1fr}}
</style></head><body>
<header><h1>Antigravity MCP</h1><span class="dim" id="updated"></span><div class="quota" id="quota"></div></header>
<main><section><h2>Jobs</h2><table><thead><tr><th>Status</th><th>Model</th><th>Prompt</th><th>Folder</th><th>Time</th></tr></thead><tbody id="jobs"></tbody></table></section>
<section class="panel"><h2>Details</h2><div id="detail" class="dim">Select a job.</div></section></main>
<script nonce="__NONCE__">
const token=new URLSearchParams(location.search).get("token");
const api=(p)=>fetch(p+(p.includes("?")?"&":"?")+"token="+encodeURIComponent(token)).then(r=>r.ok?r.json():Promise.reject(r.status));
const el=(tag,props={},...kids)=>{const e=document.createElement(tag);for(const[k,v]of Object.entries(props)){if(k==="class")e.className=v;else if(k==="text")e.textContent=v;else e[k]=v}for(const c of kids)if(c!=null)e.append(c);return e};
const dur=(a,b)=>{if(!a)return"";const s=Math.round(((b||Date.now())-a)/1000);return s<60?s+"s":Math.floor(s/60)+"m"+String(s%60).padStart(2,"0")};
let selected=null;
async function refresh(){
  try{const {jobs}=await api("/api/jobs");const tb=document.getElementById("jobs");tb.replaceChildren();
    for(const j of jobs){const tr=el("tr",{class:"row"+(j.id===selected?" sel":"")},
      el("td",{},el("span",{class:"pill "+j.status,text:j.status})),
      el("td",{},el("div",{text:j.model}),j.servedBy?el("div",{class:"dim",text:"served: "+j.servedBy}):null,j.council?el("div",{class:"dim",text:(j.role||"")+" · "+j.council}):null),
      el("td",{text:j.prompt}),el("td",{class:"mono dim",text:j.cwd||""}),el("td",{class:"dim",text:dur(j.startedAt||j.createdAt,j.finishedAt)}));
      tr.onclick=()=>{selected=j.id;show(j.id);refresh()};tb.append(tr)}
    if(!jobs.length)tb.append(el("tr",{},el("td",{colSpan:5,class:"dim",text:"No jobs yet. They appear here as soon as an MCP client starts one."})));
    document.getElementById("updated").textContent="updated "+new Date().toLocaleTimeString();
    if(selected)show(selected);
  }catch(e){document.getElementById("updated").textContent="offline ("+e+")"}
}
async function show(id){
  const {job,live}=await api("/api/job/"+id);const r=job.result||{};const d=document.getElementById("detail");
  const kv=el("div",{class:"kv"});const add=(k,v)=>{if(v==null||v==="")return;kv.append(el("div",{class:"dim",text:k}),el("div",{class:"mono",text:typeof v==="string"?v:JSON.stringify(v)}))};
  add("job",job.id);add("status",job.status);add("model",job.meta&&job.meta.model);add("served by",job.backendLabel);add("access",job.meta&&job.meta.access);
  add("conversation",r.conversation_id);add("folder",job.cwd);add("changed files",job.changedFiles);add("denied",r.denied_actions&&r.denied_actions.length?r.denied_actions:null);
  add("usage",r.usage);add("errors",job.errors&&job.errors.length?job.errors:null);
  d.replaceChildren(kv,el("h2",{text:"Prompt"}),el("pre",{text:(job.meta&&job.meta.promptPreview)||""}),
    el("h2",{text:job.status==="running"?"Live agy log":"Response"}),el("pre",{text:job.status==="running"?((live&&live.log)||"(waiting for output)"):(r.response||r.error||job.stderrTail||"")}));
}
async function quota(){try{const {quota}=await api("/api/quota");const q=document.getElementById("quota");q.replaceChildren();
  for(const x of quota||[]){const pct=parseInt(x.remaining,10)||0;const bar=el("div",{class:"bar"},el("i"));bar.firstChild.style.width=pct+"%";
    q.append(el("div",{class:"q"},el("small",{text:x.group+" · "+x.window.replace(" Remaining","")}),el("div",{text:x.remaining}),bar))}}catch{}}
refresh();quota();setInterval(refresh,3000);setInterval(quota,60000);
</script></body></html>`;
