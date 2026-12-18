/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 局域网 MCP 代理：把本机配置的多个 MCP 服务器（默认自动读取 OpenCode 配置里的本地 stdio MCP）
 * 聚合成一个带访问密钥的 Streamable HTTP MCP 端点 /mcp，供内网其他机器上的 WhaleLife MCP 插件连接。
 *
 * 用法：
 *   node proxy/server.ts [--host 0.0.0.0] [--port 8790] [--key 密钥]
 *                        [--config 路径] [--opencode-config 路径] [--no-opencode]
 *                        [--include a,b] [--exclude c,d]
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpClient, type McpClient } from "../src/client.ts";
import { normalizeServerConfig, parsePluginConfig, type McpServerConfig } from "../src/config.ts";
import { errorMessage, matchesPattern } from "../shared/http.ts";
import type { McpCallResult, McpToolDefinition } from "../shared/contract.ts";

export const PROXY_VERSION = "0.1.0";
export const PROXY_DEFAULT_PORT = 8790;
const DEFAULT_UPSTREAM_TIMEOUT_SECONDS = 300;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export type ProxyLog = (level: "debug" | "info" | "warn" | "error", message: string, detail?: unknown) => void;

export type ProxyUpstreamStatus = {
  id: string;
  name: string;
  state: "connecting" | "ready" | "error";
  error?: string;
  toolCount: number;
  tools: string[];
};

export type ProxyExposeMode = "discover" | "all";

export type ProxyOptions = {
  host: string;
  port: number;
  key: string;
  servers: McpServerConfig[];
  /** discover（默认）：只暴露 3 个发现/调用元工具；all：把所有上游工具平铺暴露。 */
  mode?: ProxyExposeMode;
  logger?: ProxyLog;
};

export type ProxyHandle = {
  server: Server;
  host: string;
  port: number;
  url: string;
  hub: ProxyHub;
  close(): Promise<void>;
};

type UpstreamEntry = {
  id: string;
  name: string;
  config: McpServerConfig;
  state: "connecting" | "ready" | "error";
  error?: string;
  client?: McpClient;
  tools: McpToolDefinition[];
};

type ProxyToolHit = {
  entry: UpstreamEntry;
  upstreamName: string;
  proxyName: string;
  tool: McpToolDefinition;
};

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = String(value ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function proxyToolName(entryId: string, toolName: string, used: Set<string>): string {
  const prefix = `${sanitizeSegment(entryId, "server")}__${sanitizeSegment(toolName, "tool")}`;
  let name = prefix.length > 100 ? `${prefix.slice(0, 91)}_${shortHash(`${entryId}\0${toolName}`)}` : prefix;
  if (used.has(name)) {
    let index = 2;
    while (used.has(`${name.slice(0, 92)}_${index}`)) index += 1;
    name = `${name.slice(0, 92)}_${index}`;
  }
  used.add(name);
  return name;
}

function toolError(message: string): McpCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function toolText(data: unknown): McpCallResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(data !== null && typeof data === "object" ? { structuredContent: data } : {}),
    isError: false,
  };
}

const META_TOOLS: McpToolDefinition[] = [
  {
    name: "proxy_list_services",
    title: "列出本机 MCP 服务",
    description: "列出本机 MCP 代理聚合的服务（服务 id、名称、状态、工具数量和错误）。先调用它发现有哪些服务可用。",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "proxy_list_tools",
    title: "查看服务下的工具",
    description: "查看某个本机 MCP 服务提供的工具、说明和参数 JSON Schema；可用 query 过滤，limit 控制返回数量。",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "服务 id（来自 proxy_list_services）" },
        query: { type: "string", description: "按工具名/描述过滤的关键字（可选）" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "最多返回多少个工具定义，默认 20" },
      },
      required: ["service"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "proxy_call_tool",
    title: "调用本机 MCP 工具",
    description: "调用某个本机 MCP 服务的指定工具；先用 proxy_list_services / proxy_list_tools 获取服务 id、工具名和参数结构。",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "服务 id（来自 proxy_list_services）" },
        tool: { type: "string", description: "工具名（来自 proxy_list_tools）" },
        arguments: { type: "object", description: "传给上游工具的参数对象（可选，默认空对象）" },
      },
      required: ["service", "tool"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
];

/* ============================== 上游聚合 ============================== */

export class ProxyHub {
  #entries: UpstreamEntry[];
  #toolMap = new Map<string, ProxyToolHit>();
  #discoverPromise?: Promise<void>;
  #logger: ProxyLog;
  #mode: ProxyExposeMode;
  #closed = false;

  constructor(servers: McpServerConfig[], logger: ProxyLog = () => undefined, mode: ProxyExposeMode = "discover") {
    this.#logger = logger;
    this.#mode = mode === "all" ? "all" : "discover";
    this.#entries = servers.map((config) => ({
      id: config.id,
      name: config.name || config.id,
      config,
      state: "connecting",
      tools: [],
    }));
  }

  #log(level: "debug" | "info" | "warn" | "error", message: string, detail?: unknown): void {
    try {
      this.#logger(level, message, detail);
    } catch {
      /* 日志失败不影响代理 */
    }
  }

  discover(): Promise<void> {
    if (!this.#discoverPromise) this.#discoverPromise = this.#discoverAll();
    return this.#discoverPromise;
  }

  async #discoverAll(): Promise<void> {
    await Promise.all(this.#entries.map((entry) => this.#connectEntry(entry)));
    this.#rebuildToolMap();
  }

  async #connectEntry(entry: UpstreamEntry): Promise<void> {
    if (entry.state === "ready" || entry.state === "error") return;
    entry.state = "connecting";
    let client: McpClient | undefined;
    try {
      client = createMcpClient(entry.config, {
        onLog: (line) => this.#log("debug", `[${entry.id}] ${line}`),
        onClose: (error) => {
          if (this.#closed || entry.client !== client) return;
          entry.client = undefined;
          entry.state = "error";
          entry.error = `连接已断开：${errorMessage(error)}`;
          entry.tools = [];
          this.#log("warn", `上游 MCP 连接断开：${entry.id}`, { error: entry.error });
          this.#rebuildToolMap();
        },
      });
      entry.client = client;
      await client.connect({ timeoutMs: entry.config.connectTimeoutSeconds * 1000 });
      if (this.#closed) {
        await client.close().catch(() => undefined);
        return;
      }
      const tools = await client.listTools({ timeoutMs: entry.config.timeoutSeconds * 1000 });
      if (this.#closed) {
        await client.close().catch(() => undefined);
        return;
      }
      entry.tools = tools;
      entry.state = "ready";
      entry.error = undefined;
      this.#log("info", `上游 MCP 已连接：${entry.id}（${tools.length} 个工具）`);
    } catch (error) {
      entry.state = "error";
      entry.error = errorMessage(error);
      entry.tools = [];
      if (entry.client === client) entry.client = undefined;
      if (client) await client.close().catch(() => undefined);
      this.#log("warn", `上游 MCP 连接失败：${entry.id}`, { error: entry.error });
    }
  }

  #rebuildToolMap(): void {
    const map = new Map<string, ProxyToolHit>();
    const used = new Set<string>();
    for (const entry of this.#entries) {
      if (entry.state !== "ready") continue;
      for (const tool of entry.tools) {
        if (!tool || typeof tool.name !== "string" || !tool.name.trim()) continue;
        const name = proxyToolName(entry.id, tool.name, used);
        map.set(name, { entry, upstreamName: tool.name, proxyName: name, tool });
      }
    }
    this.#toolMap = map;
  }

  listTools(): McpToolDefinition[] {
    if (this.#mode === "discover") return META_TOOLS;
    const out: McpToolDefinition[] = [];
    for (const hit of this.#toolMap.values()) {
      const descriptionBase = hit.tool.description || hit.tool.title || hit.tool.name;
      const title = hit.tool.title ? `${hit.entry.name} · ${hit.tool.title}` : hit.entry.name;
      out.push({
        ...hit.tool,
        name: hit.proxyName,
        title,
        description: `[${hit.entry.name}] ${descriptionBase}`.slice(0, 4000),
        inputSchema: hit.tool.inputSchema && typeof hit.tool.inputSchema === "object"
          ? hit.tool.inputSchema
          : { type: "object", properties: {} },
      });
    }
    return out;
  }

  async callTool(
    proxyName: string,
    args: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpCallResult> {
    await this.discover();
    if (options.signal?.aborted) return toolError("已取消");
    if (this.#mode === "discover") {
      if (proxyName === "proxy_list_services") return this.listServicesResult();
      if (proxyName === "proxy_list_tools") {
        const record = isRecord(args) ? args : {};
        const service = typeof record.service === "string" ? record.service.trim() : "";
        if (!service) return toolError("缺少参数 service（先调用 proxy_list_services 获取服务 id）");
        const query = typeof record.query === "string" ? record.query.trim() : "";
        const limitRaw = Number(record.limit);
        const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 20;
        return this.listToolsResult(service, query, limit);
      }
      if (proxyName === "proxy_call_tool") {
        const record = isRecord(args) ? args : {};
        const service = typeof record.service === "string" ? record.service.trim() : "";
        const tool = typeof record.tool === "string" ? record.tool.trim() : "";
        if (!service) return toolError("缺少参数 service（先调用 proxy_list_services 获取服务 id）");
        if (!tool) return toolError("缺少参数 tool（先用 proxy_list_tools 查看工具名）");
        const toolArgs = record.arguments === undefined ? {} : record.arguments;
        if (!isRecord(toolArgs)) return toolError("参数 arguments 必须是对象");
        return this.callServiceToolResult(service, tool, toolArgs, options);
      }
      return toolError(`未知的代理工具：${proxyName}（可用：proxy_list_services、proxy_list_tools、proxy_call_tool）`);
    }
    const hit = this.#toolMap.get(proxyName);
    if (!hit) return toolError(`未知的代理工具：${proxyName}`);
    const entry = hit.entry;
    return this.callServiceToolResult(entry.id, hit.upstreamName, isRecord(args) ? args : {}, options);
  }

  listServicesResult(): McpCallResult {
    const data = {
      hint: "用 proxy_list_tools(service) 查看该服务的工具与参数结构，再用 proxy_call_tool(service, tool, arguments) 调用。",
      services: this.status(),
    };
    return toolText(data);
  }

  #findEntry(service: string): UpstreamEntry | undefined {
    const exact = this.#entries.find((entry) => entry.id === service);
    if (exact) return exact;
    const lower = service.toLowerCase();
    return this.#entries.find((entry) => entry.id.toLowerCase() === lower || entry.name.toLowerCase() === lower);
  }

  listToolsResult(service: string, query: string, limit: number): McpCallResult {
    const entry = this.#findEntry(service);
    if (!entry) {
      return toolError(`未知的 MCP 服务：${service}；可用服务：${this.#entries.map((item) => item.id).join(", ") || "（无）"}`);
    }
    if (entry.state !== "ready") {
      return toolError(`MCP 服务 ${entry.id} 当前不可用${entry.error ? `：${entry.error}` : ""}`);
    }
    const needle = query.toLowerCase();
    const matched = entry.tools.filter((tool) => {
      if (!needle) return true;
      const text = `${tool.name} ${tool.title || ""} ${tool.description || ""}`.toLowerCase();
      return text.includes(needle);
    });
    const selected = matched.slice(0, limit).map((tool) => ({
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} },
    }));
    return toolText({
      service: entry.id,
      total: entry.tools.length,
      matched: matched.length,
      returned: selected.length,
      ...(matched.length > selected.length ? { hint: "结果已截断，请用 query 过滤或增大 limit（最大 100）" } : {}),
      tools: selected,
    });
  }

  async callServiceToolResult(
    service: string,
    toolName: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpCallResult> {
    const entry = this.#findEntry(service);
    if (!entry) {
      return toolError(`未知的 MCP 服务：${service}；可用服务：${this.#entries.map((item) => item.id).join(", ") || "（无）"}`);
    }
    if (entry.state !== "ready" || !entry.client) {
      return toolError(`上游 MCP 服务 ${entry.id} 当前不可用${entry.error ? `：${entry.error}` : ""}`);
    }
    if (!entry.tools.some((tool) => tool.name === toolName)) {
      return toolError(`服务 ${entry.id} 没有名为 ${toolName} 的工具；请先用 proxy_list_tools(service="${entry.id}") 查看可用工具`);
    }
    try {
      const result = await entry.client.callTool(toolName, args, {
        timeoutMs: entry.config.timeoutSeconds * 1000,
        signal: options.signal,
      });
      return result;
    } catch (error) {
      if (options.signal?.aborted) return toolError("已取消");
      return toolError(errorMessage(error));
    }
  }

  status(): ProxyUpstreamStatus[] {
    return this.#entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      state: entry.state,
      ...(entry.error ? { error: entry.error } : {}),
      toolCount: entry.tools.length,
      tools: entry.tools.map((tool) => tool.name),
    }));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const clients = this.#entries.map((entry) => entry.client).filter((client): client is McpClient => Boolean(client));
    for (const entry of this.#entries) entry.client = undefined;
    this.#toolMap.clear();
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}

/* ============================== HTTP / MCP ============================== */

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    try { res.end(); } catch { /* 忽略 */ }
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function isAuthorized(req: IncomingMessage, key: string): boolean {
  if (!key) return false;
  const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const apiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
  let supplied = "";
  if (/^Bearer\s+/i.test(header)) supplied = header.replace(/^Bearer\s+/i, "").trim();
  else if (apiKey) supplied = apiKey.trim();
  const left = Buffer.from(supplied, "utf8");
  const right = Buffer.from(key, "utf8");
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
}

export async function startProxyServer(options: ProxyOptions): Promise<ProxyHandle> {
  if (!options.key) throw new Error("代理访问密钥不能为空");
  const hub = new ProxyHub(options.servers ?? [], options.logger, options.mode);
  const server = createServer((req, res) => {
    void handleRequest(req, res, hub, options.key).catch((error) => {
      try {
        sendJson(res, 500, { error: errorMessage(error) });
      } catch {
        /* 响应可能已关闭 */
      }
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port, options.host);
  });
  const address = server.address();
  const port = isRecord(address) && typeof address.port === "number" ? address.port : options.port;
  return {
    server,
    host: options.host,
    port,
    url: `http://${options.host.includes(":") && !options.host.startsWith("[") ? `[${options.host}]` : options.host}:${port}/mcp`,
    hub,
    async close() {
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      });
      await hub.close();
    },
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  hub: ProxyHub,
  key: string,
): Promise<void> {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true, name: "whalelife-mcp-proxy", version: PROXY_VERSION });
    return;
  }
  if (!isAuthorized(req, key)) {
    sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    return;
  }
  if (url.pathname === "/api/services") {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET" });
      return;
    }
    await hub.discover();
    sendJson(res, 200, {
      ok: true,
      name: "whalelife-mcp-proxy",
      version: PROXY_VERSION,
      services: hub.status(),
    });
    return;
  }
  if (url.pathname !== "/mcp") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
    return;
  }
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort(new Error("客户端已断开"));
  });
  let parsed: unknown;
  try {
    const raw = await readBody(req);
    parsed = JSON.parse(raw);
  } catch (error) {
    sendJson(res, 400, rpcError(null, -32700, `Parse error: ${errorMessage(error)}`));
    return;
  }
  const batch = Array.isArray(parsed);
  const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const responses: Record<string, unknown>[] = [];
  for (const message of messages) {
    const response = await handleRpcMessage(message, hub, controller.signal);
    if (response) responses.push(response);
  }
  if (responses.length === 0) {
    res.writeHead(202, { "Cache-Control": "no-store" });
    res.end();
    return;
  }
  sendJson(res, 200, batch ? responses : responses[0]);
}

async function handleRpcMessage(
  message: unknown,
  hub: ProxyHub,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  if (!isRecord(message) || typeof message.method !== "string") {
    const id = isRecord(message) && message.id !== undefined ? message.id : null;
    return rpcError(id, -32600, "Invalid Request");
  }
  const id = message.id;
  const method = message.method;
  const params = isRecord(message.params) ? message.params : {};
  // JSON-RPC 通知（没有 id）不需要响应。
  if (method.startsWith("notifications/")) return undefined;
  if (id === undefined) return undefined;
  const respond = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    const version = typeof params.protocolVersion === "string" && params.protocolVersion
      ? params.protocolVersion
      : "2025-06-18";
    return respond({
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "whalelife-mcp-proxy", version: PROXY_VERSION },
      instructions: "WhaleLife MCP 代理：聚合本机多个 MCP 服务。先调用 proxy_list_services 查看可用服务，再用 proxy_list_tools 查看工具与参数，最后用 proxy_call_tool 调用。",
    });
  }
  if (method === "ping") return respond({});
  if (method === "tools/list") {
    await hub.discover();
    return respond({ tools: hub.listTools() });
  }
  if (method === "tools/call") {
    const name = params.name;
    if (typeof name !== "string" || !name.trim()) return rpcError(id, -32602, "Invalid params: name");
    await hub.discover();
    const argumentsValue = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(argumentsValue)) return rpcError(id, -32602, "Invalid params: arguments");
    const result = await hub.callTool(name, argumentsValue, { signal });
    return respond(result);
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

/* ============================== 配置加载 ============================== */

/** 解析带引号的命令行字符串（Windows 路径中的反斜杠按字面保留）。 */
export function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote = "";
  let hasToken = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current) {
        out.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
  }
  if (hasToken || current) out.push(current);
  return out;
}

export type OpenCodeLoadOptions = {
  include?: string[];
  exclude?: string[];
  logger?: ProxyLog;
};

/** 读取 OpenCode 配置中的本地 stdio MCP 服务（跳过 remote 和 disabled）。 */
export function loadOpenCodeLocalServers(filePath: string, options: OpenCodeLoadOptions = {}): McpServerConfig[] {
  const include = options.include ?? [];
  const exclude = options.exclude ?? [];
  if (!existsSync(filePath)) throw new Error(`OpenCode 配置不存在：${filePath}`);
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  const servers: Record<string, any> = isRecord(raw?.mcp?.servers)
    ? raw.mcp.servers
    : isRecord(raw?.mcp)
      ? raw.mcp
      : {};
  const out: McpServerConfig[] = [];
  for (const [id, value] of Object.entries(servers)) {
    if (!isRecord(value)) continue;
    if (value.enabled === false) continue;
    if (value.type !== undefined && value.type !== "local") continue;
    if (include.length && !include.some((pattern) => matchesPattern(pattern, id))) continue;
    if (exclude.some((pattern) => matchesPattern(pattern, id))) continue;
    const commandRaw = value.command;
    let command = "";
    let args: string[] = [];
    if (Array.isArray(commandRaw)) {
      const parts = commandRaw.map(String);
      command = parts[0] || "";
      args = parts.slice(1);
    } else if (typeof commandRaw === "string" && commandRaw.trim()) {
      const parts = splitCommandLine(commandRaw);
      command = parts[0] || "";
      args = parts.slice(1);
    }
    if (!command) continue;
    try {
      out.push(normalizeServerConfig({
        id,
        name: id,
        transport: "stdio",
        command,
        args,
        env: isRecord(value.environment) ? value.environment : {},
        cwd: typeof value.cwd === "string" ? value.cwd : "",
        timeoutSeconds: DEFAULT_UPSTREAM_TIMEOUT_SECONDS,
        connectTimeoutSeconds: 15,
      }));
    } catch (error) {
      options.logger?.("warn", `跳过无效的 OpenCode MCP 配置：${id}`, { error: errorMessage(error) });
    }
  }
  return out;
}

export function mergeProxyUpstreams(
  opencodeServers: McpServerConfig[],
  extraRaw: unknown,
  include: string[] = [],
  exclude: string[] = [],
  logger?: ProxyLog,
): McpServerConfig[] {
  const byId = new Map<string, McpServerConfig>();
  for (const server of opencodeServers) byId.set(server.id, server);
  if (Array.isArray(extraRaw) && extraRaw.length) {
    const parsed = parsePluginConfig({ servers: extraRaw });
    for (const message of parsed.errors) logger?.("warn", `代理配置里的上游服务无效：${message}`);
    for (const server of parsed.config.servers) {
      byId.set(server.id, {
        ...server,
        name: server.name || server.id,
      });
    }
  }
  const out: McpServerConfig[] = [];
  for (const server of byId.values()) {
    if (include.length && !include.some((pattern) => matchesPattern(pattern, server.id))) continue;
    if (exclude.some((pattern) => matchesPattern(pattern, server.id))) continue;
    out.push(server);
  }
  return out;
}

export type CliFlags = {
  host?: string;
  port?: number;
  key?: string;
  mode?: ProxyExposeMode;
  config?: string;
  opencodeConfig?: string;
  noOpencode?: boolean;
  include?: string[];
  exclude?: string[];
  help?: boolean;
};

export function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {};
  const list = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "--no-opencode") {
      flags.noOpencode = true;
      continue;
    }
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const name = match[1];
    const value = match[2] !== undefined ? match[2] : argv[++index];
    if (value === undefined) throw new Error(`参数 --${name} 缺少值`);
    if (name === "host") flags.host = value;
    else if (name === "port") {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`无效端口：${value}`);
      flags.port = port;
    } else if (name === "key") flags.key = value;
    else if (name === "mode") {
      if (value !== "discover" && value !== "all") throw new Error(`无效模式：${value}（只支持 discover / all）`);
      flags.mode = value;
    } else if (name === "config") flags.config = value;
    else if (name === "opencode-config") flags.opencodeConfig = value;
    else if (name === "include") flags.include = list(value);
    else if (name === "exclude") flags.exclude = list(value);
    else throw new Error(`未知参数：--${name}`);
  }
  return flags;
}

function printUsage(): void {
  console.log(`WhaleLife MCP 代理 v${PROXY_VERSION}

用法：
  node proxy/server.ts [选项]

选项：
  --host <地址>               监听地址（默认 0.0.0.0；只给本机用可设 127.0.0.1）
  --port <端口>               监听端口（默认 ${PROXY_DEFAULT_PORT}）
  --key <密钥>                访问密钥（也可用环境变量 MCP_PROXY_KEY；首次运行未提供时自动生成并保存）
  --mode <discover|all>       工具暴露方式：discover（默认，3 个发现/调用元工具）或 all（平铺全部上游工具）
  --config <文件>             配置文件（默认 ~/.config/whalelife-mcp-proxy/config.json）
  --opencode-config <文件>    读取本地 stdio MCP 的 OpenCode 配置（默认 ~/.config/opencode/opencode.json）
  --no-opencode               不自动读取 OpenCode 配置
  --include <名称,名称>       只代理匹配的 MCP 服务（支持 *）
  --exclude <名称,名称>       排除匹配的 MCP 服务（支持 *）

配置文件 JSON 字段：host、port、key、mode（discover/all）、discoverOpenCode、opencodeConfig、include、exclude、servers（可选额外上游配置）。
客户端连接地址：http://<本机IP>:<端口>/mcp，请求头 Authorization: Bearer <密钥>。`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const flags = parseCliFlags(argv);
  if (flags.help) {
    printUsage();
    return;
  }
  const configPath = flags.config ?? process.env.MCP_PROXY_CONFIG ?? join(homedir(), ".config", "whalelife-mcp-proxy", "config.json");
  let fileConfig: Record<string, any> = {};
  let existed = false;
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    if (isRecord(parsed)) {
      fileConfig = parsed;
      existed = true;
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw new Error(`读取代理配置失败（${configPath}）：${errorMessage(error)}`);
  }
  let key = typeof flags.key === "string" && flags.key.trim()
    ? flags.key.trim()
    : typeof process.env.MCP_PROXY_KEY === "string" && process.env.MCP_PROXY_KEY.trim()
      ? process.env.MCP_PROXY_KEY.trim()
      : typeof fileConfig.key === "string" && fileConfig.key.trim()
        ? fileConfig.key.trim()
        : "";
  let generatedKey = false;
  if (!key) {
    key = randomBytes(24).toString("base64url");
    generatedKey = true;
  }
  const host = flags.host ?? (typeof fileConfig.host === "string" && fileConfig.host.trim() ? fileConfig.host.trim() : "0.0.0.0");
  const port = flags.port ?? (Number.isInteger(Number(fileConfig.port)) && Number(fileConfig.port) >= 0 ? Number(fileConfig.port) : PROXY_DEFAULT_PORT);
  const discoverOpenCode = flags.noOpencode ? false : fileConfig.discoverOpenCode !== false;
  const opencodeConfig = flags.opencodeConfig ?? (typeof fileConfig.opencodeConfig === "string" && fileConfig.opencodeConfig.trim()
    ? fileConfig.opencodeConfig.trim()
    : join(homedir(), ".config", "opencode", "opencode.json"));
  const include = flags.include ?? (Array.isArray(fileConfig.include) ? fileConfig.include.map(String) : []);
  const exclude = flags.exclude ?? (Array.isArray(fileConfig.exclude) ? fileConfig.exclude.map(String) : []);
  const mode: ProxyExposeMode = flags.mode ?? (fileConfig.mode === "all" ? "all" : "discover");

  const logger: ProxyLog = (level, message, detail) => {
    const text = detail === undefined ? "" : ` ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}${text}`;
    if (level === "error" || level === "warn") console.error(line);
    else console.log(line);
  };

  let opencodeServers: McpServerConfig[] = [];
  if (discoverOpenCode) {
    try {
      opencodeServers = loadOpenCodeLocalServers(opencodeConfig, { logger });
      logger("info", `从 OpenCode 配置读取到 ${opencodeServers.length} 个本地 MCP 服务`, { path: opencodeConfig });
    } catch (error) {
      logger("warn", "读取 OpenCode 配置失败，将只使用配置里的 servers", { error: errorMessage(error) });
    }
  }
  const servers = mergeProxyUpstreams(
    opencodeServers,
    Array.isArray(fileConfig.servers) ? fileConfig.servers : [],
    include,
    exclude,
    logger,
  );
  if (!existed || generatedKey) {
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      host,
      port,
      key,
      mode,
      discoverOpenCode,
      opencodeConfig,
      include,
      exclude,
      servers: Array.isArray(fileConfig.servers) ? fileConfig.servers : [],
    }, null, 2), { encoding: "utf8", mode: 0o600 });
  }
  const handle = await startProxyServer({ host, port, key, servers, mode, logger });
  logger("info", `WhaleLife MCP 代理已监听 ${host}:${handle.port}`);
  const interfaces = networkInterfaces();
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.family === "IPv4" && !addr.internal) logger("info", `内网客户端地址：http://${addr.address}:${handle.port}/mcp`);
    }
  }
  if (host === "0.0.0.0" || host === "::") logger("info", `本机地址：http://127.0.0.1:${handle.port}/mcp`);
  logger("info", `配置文件：${configPath}`);
  logger("info", `暴露模式：${mode === "all" ? "all（平铺全部工具）" : "discover（proxy_list_services / proxy_list_tools / proxy_call_tool）"}`);
  logger("info", `访问密钥：${key}${generatedKey ? "（首次运行自动生成，已写入配置文件）" : ""}`);
  logger("info", `可用上游服务：${servers.map((server) => server.id).join(", ") || "（无）"}`);
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void handle.close().then(() => process.exit(0)).catch((error) => {
      logger("error", "关闭代理失败", { error: errorMessage(error) });
      process.exit(1);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((error) => {
    console.error(`MCP 代理启动失败：${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
