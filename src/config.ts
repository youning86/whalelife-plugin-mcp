/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash } from "node:crypto";

export type McpTransport = "stdio" | "http" | "sse";
export type McpDanger = "auto" | "safe" | "ask" | "full";

export type McpServerConfig = {
  id: string;
  name?: string;
  enabled: boolean;
  transport: McpTransport;
  // stdio
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  // http / sse
  url: string;
  headers: Record<string, string>;
  // behavior
  timeoutSeconds: number;
  connectTimeoutSeconds: number;
  danger: McpDanger;
  allowedTools: string[];
  blockedTools: string[];
  maxResultChars: number;
};

export type McpPluginConfig = {
  servers: McpServerConfig[];
};

export type ParsedConfig<T> = {
  config: T;
  errors: string[];
};

const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_TIMEOUT = 3600;
const DEFAULT_TIMEOUT = 60;
const DEFAULT_CONNECT_TIMEOUT = 15;
const DEFAULT_MAX_RESULT = 40_000;
const MAX_RESULT = 500_000;
const DANGER_VALUES = new Set<McpDanger>(["auto", "safe", "ask", "full"]);

/** 内置子插件服务器占用的 ID；外部服务器配置不能与它们重名。 */
export const RESERVED_SERVER_IDS: readonly string[] = ["github", "gitlab", "lan"];
export function isReservedServerId(id: string): boolean {
  return RESERVED_SERVER_IDS.includes(id.trim().toLowerCase());
}

const firstString = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

const stringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
};

const recordOfStrings = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!key.trim()) continue;
    if (typeof item === "string") out[key] = item;
    else if (typeof item === "number" || typeof item === "boolean") out[key] = String(item);
  }
  return out;
};

function normalizeTransport(raw: any): McpTransport | null {
  const value = firstString(raw?.transport, raw?.type).toLowerCase().replaceAll("_", "-");
  if (!value) return raw?.url ? "http" : raw?.command ? "stdio" : null;
  if (value === "stdio") return "stdio";
  if (value === "http" || value === "streamable-http" || value === "streamablehttp") return "http";
  if (value === "sse" || value === "http-sse") return "sse";
  return null;
}

function validateUrl(value: string): string {
  if (!value) throw Error("缺少 url");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error(`url 不是合法地址：${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw Error("url 只支持 http/https");
  return url.toString();
}

/** 把单个服务器配置规范化；失败时抛出带原因的错误。 */
export function normalizeServerConfig(raw: any, fallbackId = ""): McpServerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("服务器配置必须是对象");
  const id = firstString(raw.id, fallbackId);
  if (!id) throw Error("缺少 id");
  if (!SERVER_ID.test(id)) throw Error(`id "${id}" 只能包含字母、数字、下划线和短横线，且不能以符号开头（最长 64）`);
  const transport = normalizeTransport(raw);
  if (!transport) throw Error(`服务器 ${id} 的 transport/type 无效（支持 stdio / http / sse）`);
  const timeout = Number(raw.timeoutSeconds ?? raw.timeout_seconds ?? DEFAULT_TIMEOUT);
  const connectTimeout = Number(raw.connectTimeoutSeconds ?? raw.connect_timeout_seconds ?? DEFAULT_CONNECT_TIMEOUT);
  const maxResultRaw = Number(raw.maxResultChars ?? raw.max_result_chars ?? DEFAULT_MAX_RESULT);
  const dangerRaw = String(raw.danger ?? "auto").trim().toLowerCase();
  const danger = (DANGER_VALUES.has(dangerRaw as McpDanger) ? dangerRaw : "auto") as McpDanger;
  const argsValue = raw.args ?? [];
  if (!Array.isArray(argsValue) || argsValue.some((item: unknown) => typeof item !== "string")) {
    throw Error(`服务器 ${id} 的 args 必须是字符串数组`);
  }
  const envValue = raw.env ?? {};
  if (envValue !== null && (typeof envValue !== "object" || Array.isArray(envValue))) throw Error(`服务器 ${id} 的 env 必须是对象`);
  const headersValue = raw.headers ?? {};
  if (headersValue !== null && (typeof headersValue !== "object" || Array.isArray(headersValue))) {
    throw Error(`服务器 ${id} 的 headers 必须是对象`);
  }
  const urlRaw = firstString(raw.url);
  const command = firstString(raw.command);
  if (transport === "stdio") {
    if (!command) throw Error(`服务器 ${id} 使用 stdio，缺少 command`);
  } else if (!urlRaw) {
    throw Error(`服务器 ${id} 使用 ${transport}，缺少 url`);
  }
  return {
    id,
    ...(firstString(raw.name) ? { name: firstString(raw.name) } : {}),
    enabled: raw.enabled !== false,
    transport,
    command: transport === "stdio" ? command : "",
    args: transport === "stdio" ? argsValue.map(String) : [],
    env: transport === "stdio" ? recordOfStrings(envValue) : {},
    cwd: transport === "stdio" ? firstString(raw.cwd) : "",
    url: transport === "stdio" ? "" : validateUrl(urlRaw),
    headers: transport === "stdio" ? {} : recordOfStrings(headersValue),
    timeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? Math.min(MAX_TIMEOUT, Math.floor(timeout)) : DEFAULT_TIMEOUT,
    connectTimeoutSeconds:
      Number.isFinite(connectTimeout) && connectTimeout > 0
        ? Math.min(300, Math.floor(connectTimeout))
        : DEFAULT_CONNECT_TIMEOUT,
    danger,
    allowedTools: stringArray(raw.allowedTools ?? raw.allowed_tools),
    blockedTools: stringArray(raw.blockedTools ?? raw.blocked_tools),
    maxResultChars: Number.isFinite(maxResultRaw) && maxResultRaw > 0
      ? Math.min(MAX_RESULT, Math.max(500, Math.floor(maxResultRaw)))
      : DEFAULT_MAX_RESULT,
  };
}

/** 解析父插件配置；兼容 `{ servers: [...] }` 与常见 `{ mcpServers: { id: {...} } }`。 */
export function parsePluginConfig(raw: any, options: { strict?: boolean } = {}): ParsedConfig<McpPluginConfig> {
  const errors: string[] = [];
  let items: Array<{ raw: any; fallbackId: string }> = [];
  if (Array.isArray(raw)) {
    errors.push("配置必须是 JSON 对象");
  } else if (raw && typeof raw === "object") {
    if (Array.isArray(raw.servers)) {
      items = raw.servers.map((item: any) => ({ raw: item, fallbackId: firstString(item?.id) }));
    } else if (raw.mcpServers && typeof raw.mcpServers === "object" && !Array.isArray(raw.mcpServers)) {
      items = Object.entries(raw.mcpServers).map(([id, item]) => ({
        raw: { ...(item && typeof item === "object" ? item : {}), id: firstString((item as any)?.id, id) },
        fallbackId: id,
      }));
    } else if (raw.servers !== undefined) {
      errors.push("servers 必须是数组");
    }
  } else if (raw !== undefined && raw !== null) {
    errors.push("配置必须是 JSON 对象");
  }
  const servers: McpServerConfig[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    try {
      const server = normalizeServerConfig(item.raw, item.fallbackId);
      if (seen.has(server.id)) throw Error(`服务器 id 重复：${server.id}`);
      seen.add(server.id);
      servers.push(server);
    } catch (error: any) {
      const message = error?.message ?? String(error);
      errors.push(message);
      if (options.strict) throw Error(message);
    }
  }
  if (errors.length && options.strict) throw Error(errors.join("；"));
  return { config: { servers }, errors };
}

/* ============================ 工具过滤 / 命名 / 权限映射 ============================ */

/** 简单 glob 匹配：`*` 匹配任意字符，其余按字面量忽略大小写。 */
export function matchesToolPattern(pattern: string, name: string): boolean {
  const escaped = pattern.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  if (!escaped) return false;
  try {
    return new RegExp(`^${escaped}$`, "i").test(name);
  } catch {
    return pattern.trim().toLowerCase() === name.toLowerCase();
  }
}

export function isToolAllowed(config: Pick<McpServerConfig, "allowedTools" | "blockedTools">, toolName: string): boolean {
  if (config.allowedTools.length && !config.allowedTools.some((pattern) => matchesToolPattern(pattern, toolName))) return false;
  if (config.blockedTools.some((pattern) => matchesToolPattern(pattern, toolName))) return false;
  return true;
}

function sanitizeToolSegment(value: string, fallback: string): string {
  const cleaned = String(value ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  return cleaned || fallback;
}

/** 生成稳定、合法且不与其他工具冲突的 WL 工具名（最长 64 字符）。 */
export function buildToolName(serverId: string, toolName: string, used: Set<string>): string {
  const prefix = `mcp__${sanitizeToolSegment(serverId, "server")}__${sanitizeToolSegment(toolName, "tool")}`;
  let name = prefix;
  if (name.length > 64) {
    const digest = createHash("sha256").update(`${serverId}\0${toolName}`).digest("hex").slice(0, 8);
    name = prefix.slice(0, 55).replace(/[_-]+$/g, "") + "_" + digest;
  }
  if (used.has(name)) {
    let index = 2;
    while (used.has(`${name.slice(0, 60)}_${index}`)) index += 1;
    name = `${name.slice(0, 60)}_${index}`;
  }
  used.add(name);
  return name;
}

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
};

/** 将 MCP 工具暴露给 WL 时的危险级别：auto 时只读工具 safe，其余 ask。 */
export function toolDanger(mode: McpDanger, annotations: McpToolAnnotations | undefined): "safe" | "ask" | "full" {
  if (mode === "safe" || mode === "ask" || mode === "full") return mode;
  return annotations?.readOnlyHint === true ? "safe" : "ask";
}

/** 规范化 MCP inputSchema，保证可作为 WL/OpenAI 工具参数 JSON Schema 使用。 */
export function normalizeInputSchema(input: any): Record<string, any> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { type: "object", properties: {} };
  }
  const schema: Record<string, any> = structuredClone(input);
  delete schema.$schema;
  if (!schema.type) schema.type = "object";
  if (schema.type === "object" && (!schema.properties || typeof schema.properties !== "object")) {
    schema.properties = {};
  }
  return schema;
}

/** 状态页展示时隐藏外部服务器的 env/headers 值，保存时再按 id/key 合并回真实值。 */
export function maskServersForDisplay(servers: McpServerConfig[]): any[] {
  return servers.map((server) => ({
    ...server,
    env: Object.fromEntries(Object.keys(server.env).map((key) => [key, "••••••"])),
    headers: Object.fromEntries(Object.keys(server.headers).map((key) => [key, "••••••"])),
  }));
}

export function mergeMaskedSecrets(input: any, previous: McpServerConfig[]): any {
  if (!input || typeof input !== "object") return input;
  const byId = new Map(previous.map((server) => [server.id, server]));
  const mergeRecord = (incoming: any, old: Record<string, string> | undefined) => {
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return incoming;
    const out: Record<string, any> = { ...incoming };
    for (const [key, value] of Object.entries(out)) {
      if (value === "••••••" && old && Object.hasOwn(old, key)) out[key] = old[key];
    }
    return out;
  };
  const mergeOne = (server: any) => {
    if (!server || typeof server !== "object") return server;
    const old = byId.get(firstString(server.id));
    return { ...server, env: mergeRecord(server.env, old?.env), headers: mergeRecord(server.headers, old?.headers) };
  };
  if (Array.isArray(input.servers)) return { ...input, servers: input.servers.map(mergeOne) };
  if (input.mcpServers && typeof input.mcpServers === "object" && !Array.isArray(input.mcpServers)) {
    const mcpServers: Record<string, any> = {};
    for (const [id, value] of Object.entries(input.mcpServers)) {
      const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {};
      const normalizedId = firstString((raw as any).id, id);
      mcpServers[id] = mergeOne({ ...(raw as any), id: normalizedId });
    }
    return { ...input, mcpServers };
  }
  return input;
}
