// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), no SDK.
// initialize / ping / tools/list / tools/call, progress notifications, and native MCP Tasks
// (spec 2025-11-25): task-augmented tools/call, tasks/get, tasks/result, tasks/list, tasks/cancel.
// The stdio layer is adapted from claude-codex-mcp (MIT, Iqbal Attila).

import crypto from "node:crypto";
import readline from "node:readline";

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const RELATED = "io.modelcontextprotocol/related-task";
const TASK_TTL_DEFAULT = 3_600_000;
const TASK_TTL_MAX = 24 * 3_600_000;
const TASK_POLL_MS = 5000;
const TASK_PAGE = 50;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function startMcpServer({ name, version, instructions, tools, callTool, onClose }) {
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const tasks = new Map();

  // ---------- MCP Tasks ----------

  const view = (t) => ({
    taskId: t.taskId,
    status: t.status,
    ...(t.statusMessage ? { statusMessage: t.statusMessage } : {}),
    createdAt: t.createdAt,
    lastUpdatedAt: t.lastUpdatedAt,
    ttl: t.ttl,
    pollInterval: TASK_POLL_MS,
  });

  function setStatus(t, status, message) {
    if (TERMINAL.has(t.status)) return; // terminal states never change
    t.status = status;
    if (message !== undefined) t.statusMessage = message;
    t.lastUpdatedAt = new Date().toISOString();
    send({ jsonrpc: "2.0", method: "notifications/tasks/status", params: view(t) });
    if (TERMINAL.has(status)) t.settle?.();
  }

  function getTask(params) {
    const t = tasks.get(String(params?.taskId ?? ""));
    if (!t) throw new RpcError(-32602, `Unknown taskId: ${params?.taskId}`);
    return t;
  }

  function createTask(toolName, args, taskParams, ctx) {
    const now = new Date().toISOString();
    const requested = Number(taskParams?.ttl);
    const t = {
      taskId: crypto.randomUUID(),
      status: "working",
      statusMessage: `${toolName} is running.`,
      createdAt: now,
      lastUpdatedAt: now,
      ttl: Number.isFinite(requested) && requested > 0 ? Math.min(requested, TASK_TTL_MAX) : TASK_TTL_DEFAULT,
      cancel: null,
      result: null,
    };
    // Settles when the task reaches a terminal status, whether the tool finished or it was cancelled.
    t.final = new Promise((r) => {
      t.settle = r;
    });
    tasks.set(t.taskId, t);
    const taskCtx = {
      ...ctx,
      progress: ctx.progress && ((msg) => !TERMINAL.has(t.status) && ctx.progress(msg, t.taskId)),
      asTask: true,
      onCancel: (fn) => {
        t.cancel = fn;
      },
      setStatusMessage: (m) => {
        if (TERMINAL.has(t.status) || m === t.statusMessage) return;
        t.statusMessage = m;
        t.lastUpdatedAt = new Date().toISOString();
      },
    };
    // Start the work only after CreateTaskResult has been written.
    t.promise = new Promise((r) => setImmediate(r))
      .then(() => callTool(toolName, args, taskCtx))
      .catch((e) => ({ content: [{ type: "text", text: `Error: ${e.message}` }], isError: true }))
      .then((result) => {
        t.result = result;
        const firstText = result?.content?.find((c) => c.type === "text")?.text || "";
        if (result?.isError) setStatus(t, "failed", firstText.slice(0, 500));
        else setStatus(t, "completed", `${toolName} finished.`);
        t.settle();
        return result;
      });
    return t;
  }

  // Forget finished tasks once their ttl has passed.
  setInterval(() => {
    const now = Date.now();
    for (const [id, t] of tasks)
      if (TERMINAL.has(t.status) && Date.parse(t.createdAt) + t.ttl < now) tasks.delete(id);
  }, 60_000).unref();

  // ---------- dispatch ----------

  async function dispatch(method, params) {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        return {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: {
            tools: { listChanged: false },
            logging: {},
            tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
          },
          serverInfo: { name, version },
          instructions,
        };
      }
      case "ping":
      case "logging/setLevel":
        return {};
      case "tools/list":
        return { tools };
      case "tools/call": {
        const tool = tools.find((t) => t.name === params?.name);
        const token = params?._meta?.progressToken;
        let n = 0;
        const ctx = {
          progress:
            token === undefined
              ? undefined
              : (msg, taskId) =>
                  send({
                    jsonrpc: "2.0",
                    method: "notifications/progress",
                    params: {
                      progressToken: token,
                      progress: ++n,
                      message: msg,
                      ...(taskId ? { _meta: { [RELATED]: { taskId } } } : {}),
                    },
                  }),
        };
        const support = tool?.execution?.taskSupport || "forbidden";
        if (params?.task) {
          if (support === "forbidden") throw new RpcError(-32601, `Tool ${params?.name} does not support task execution`);
          const t = createTask(params.name, params.arguments || {}, params.task, ctx);
          return {
            task: view(t),
            _meta: {
              "io.modelcontextprotocol/model-immediate-response":
                `Started ${params.name} as background task ${t.taskId}. The result will be available when it finishes.`,
            },
          };
        }
        if (support === "required") throw new RpcError(-32601, `Tool ${params?.name} must be called as a task`);
        try {
          return await callTool(params?.name, params?.arguments || {}, ctx);
        } catch (e) {
          return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
        }
      }
      case "tasks/get":
        return view(getTask(params));
      case "tasks/result": {
        const t = getTask(params);
        await t.final;
        const out = t.status === "cancelled" ? { content: [{ type: "text", text: "The task was cancelled." }], isError: true } : t.result;
        return { ...out, _meta: { ...(out._meta || {}), [RELATED]: { taskId: t.taskId } } };
      }
      case "tasks/list": {
        const key = (t) => `${t.createdAt}|${t.taskId}`;
        const all = [...tasks.values()].sort((a, b) => key(a).localeCompare(key(b)));
        let rest = all;
        if (params?.cursor !== undefined) {
          let after;
          try {
            after = JSON.parse(Buffer.from(String(params.cursor), "base64url").toString("utf8"));
          } catch {
            throw new RpcError(-32602, "Invalid cursor");
          }
          if (typeof after !== "string" || !/^\d{4}-\d\d-\d\dT[^|]+\|[0-9a-f-]{36}$/.test(after)) throw new RpcError(-32602, "Invalid cursor");
          rest = all.filter((t) => key(t) > after); // tasks that expired since do not shift the page
        }
        const page = rest.slice(0, TASK_PAGE);
        const next = rest.length > TASK_PAGE ? Buffer.from(JSON.stringify(key(page.at(-1)))).toString("base64url") : undefined;
        return { tasks: page.map(view), ...(next ? { nextCursor: next } : {}) };
      }
      case "tasks/cancel": {
        const t = getTask(params);
        if (TERMINAL.has(t.status)) throw new RpcError(-32602, `Cannot cancel task: already in terminal status '${t.status}'`);
        try {
          t.cancel?.();
        } catch {
          /* still mark it cancelled */
        }
        setStatus(t, "cancelled", "The task was cancelled by request.");
        return view(t);
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  async function handle(msg) {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    if (!isRequest) return; // notifications (initialized, cancelled, …) need no answer
    try {
      send({ jsonrpc: "2.0", id, result: await dispatch(method, params) });
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: e.code || -32603, message: e.message } });
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (raw) => {
    // Windows PowerShell 5.1 prefixes piped input with a UTF-8 BOM.
    const line = raw.replace(/^﻿/, "");
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    handle(msg);
  });
  rl.on("close", () => onClose?.());

  return {
    /** A log notification (notifications/message) the client can surface, e.g. "job finished". */
    notify: (data, level = "info") => send({ jsonrpc: "2.0", method: "notifications/message", params: { level, logger: "antigravity", data } }),
  };
}
