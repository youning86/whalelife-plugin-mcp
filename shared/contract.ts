/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 父插件（MCP 客户端）与内置子插件（GitHub / GitLab MCP 服务器）之间的纯数据契约。
 * 双方运行在各自独立的插件子进程中，只能通过宿主公开的 ctx.provide / ctx.get 服务交互。
 */
export const MCP_SERVICE = "mcp";

export type McpAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  title?: string;
  [key: string]: unknown;
};

export type McpToolDefinition = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpAnnotations;
  [key: string]: unknown;
};

export type McpContent = {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  description?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type McpCallResult = {
  content?: McpContent[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
};

export type BuiltinServerInfo = {
  id: string;
  name: string;
  description?: string;
  version?: string;
};

export type BuiltinServerStatus = {
  /** 子插件配置里的启用开关。 */
  enabled: boolean;
  /** 是否已具备运行条件（例如已填写 Token）；未就绪时父插件不暴露工具。 */
  configured: boolean;
  /** 给设置页/总览页看的摘要。 */
  detail?: string;
  /** 非致命错误或最近一次配置问题。 */
  error?: string;
};

export type BuiltinMcpServer = {
  info: BuiltinServerInfo;
  listTools(): Promise<McpToolDefinition[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<McpCallResult>;
  status(): Promise<BuiltinServerStatus>;
  reload?(): Promise<void>;
};

export type McpService = {
  /** 子插件启动时注册自己为内置 MCP 服务器；返回注销函数。 */
  registerBuiltin(server: BuiltinMcpServer): () => void;
  /** 子插件保存配置后通知父插件重新拉取 status / tools。 */
  builtinChanged(id: string): Promise<void>;
};
