/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 父插件设置里的「局域网 MCP 代理」连接信息：IP/域名 + 端口 + 访问密钥。 */
import type { McpServerConfig } from "./config.ts";

export const LAN_PROXY_SERVER_ID = "lan";
export const LAN_PROXY_DEFAULT_PORT = 8790;

export type LanProxyConfig = {
  enabled: boolean;
  host: string;
  port: number;
  key: string;
};

export type LanProxyPublicConfig = {
  enabled: boolean;
  host: string;
  port: number;
  hasKey: boolean;
};

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function validPort(value: unknown): number | undefined {
  const port = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

export function normalizeLanProxyConfig(raw: unknown): LanProxyConfig {
  const input = isRecord(raw) ? raw : {};
  return {
    enabled: input.enabled === true,
    host: typeof input.host === "string" ? input.host.trim() : "",
    port: validPort(input.port) ?? LAN_PROXY_DEFAULT_PORT,
    key: typeof input.key === "string" ? input.key.trim() : "",
  };
}

export function publicLanProxyConfig(config: LanProxyConfig): LanProxyPublicConfig {
  return {
    enabled: config.enabled,
    host: config.host,
    port: config.port,
    hasKey: Boolean(config.key),
  };
}

export function buildLanProxyUrl(config: Pick<LanProxyConfig, "host" | "port">): string {
  const raw = config.host.trim();
  if (!raw) throw new Error("请填写局域网 MCP 代理的 IP/域名");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new Error("代理地址只支持 http/https");
  }
  let hostPart = raw;
  if (!/^https?:\/\//i.test(raw) && /^[0-9a-f:]+$/i.test(hostPart) && hostPart.includes(":") && !hostPart.startsWith("[")) {
    hostPart = `[${hostPart}]`;
  }
  const withScheme = /^https?:\/\//i.test(raw) ? hostPart : `http://${hostPart}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`代理地址不是合法地址：${config.host}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("代理地址只支持 http/https");
  if (!url.hostname) throw new Error("代理地址缺少主机名");
  url.port = String(config.port);
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = basePath.endsWith("/mcp") ? basePath || "/mcp" : `${basePath}/mcp`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** 合并页面提交的字段：密钥留空保持已保存的密钥，勾选清除才清空。 */
export function validateLanProxyInput(current: LanProxyConfig, input: unknown): LanProxyConfig {
  const body = isRecord(input) ? input : {};
  const enabled = body.enabled === true;
  const host = typeof body.host === "string" ? body.host.trim() : "";
  const port = validPort(body.port) ?? (enabled ? undefined : current.port);
  const key = body.clearKey === true
    ? ""
    : typeof body.key === "string" && body.key.trim()
      ? body.key.trim()
      : current.key;
  if (enabled) {
    if (!host) throw new Error("请填写局域网 MCP 代理的 IP/域名");
    if (!port) throw new Error("端口必须是 1-65535 的整数");
    if (!key) throw new Error("请填写访问密钥");
    const next: LanProxyConfig = { enabled: true, host, port, key };
    buildLanProxyUrl(next);
    return next;
  }
  return { enabled: false, host, port: current.port, key };
}

export function buildLanProxyServerConfig(config: LanProxyConfig): McpServerConfig {
  if (!config.key) throw new Error("缺少局域网 MCP 代理访问密钥");
  const url = buildLanProxyUrl(config);
  return {
    id: LAN_PROXY_SERVER_ID,
    name: "局域网 MCP 代理",
    enabled: true,
    transport: "http",
    command: "",
    args: [],
    env: {},
    cwd: "",
    url,
    headers: { Authorization: `Bearer ${config.key}` },
    timeoutSeconds: 300,
    connectTimeoutSeconds: 15,
    danger: "auto",
    allowedTools: [],
    blockedTools: [],
    maxResultChars: 40000,
  };
}
