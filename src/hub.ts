/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * MCP 父插件核心：管理外部 MCP 连接（stdio / http / sse）与内置子插件服务器，
 * 把两边的工具统一成 `mcp__<serverId>__<toolName>` 注册给 WhaleLife。
 */
import type { Logger, ToolDefinitionLike, ToolSessionLike } from "../shared/context.ts";
import type {
  BuiltinMcpServer,
  BuiltinServerInfo,
  BuiltinServerStatus,
  McpCallResult,
  McpToolDefinition,
} from "../shared/contract.ts";
import { errorMessage } from "../shared/http.ts";
import {
  buildToolName,
  isReservedServerId,
  isToolAllowed,
  maskServersForDisplay,
  normalizeInputSchema,
  RESERVED_SERVER_IDS,
  toolDanger,
  type McpDanger,
  type McpPluginConfig,
  type McpServerConfig,
} from "./config.ts";
import { createMcpClient, type McpClient } from "./client.ts";
import { formatMcpResult } from "./format.ts";

export type ServerState = "connecting" | "ready" | "error" | "disabled" | "unconfigured";

export type McpClientLike = Pick<McpClient, "connect" | "listTools" | "callTool" | "close"> & {
  readonly serverInfo?: McpClient["serverInfo"];
  readonly protocolVersion?: McpClient["protocolVersion"];
};

export type CreateClient = (
  config: McpServerConfig,
  handlers: { onLog?: (line: string) => void; onClose?: (error: Error) => void },
) => McpClientLike;

export type ToolSink = {
  register(tool: ToolDefinitionLike): () => void;
};

export type SnapshotTool = {
  name: string;
  tool: string;
  danger: "safe" | "ask" | "full";
  description: string;
};

export type SnapshotServer = {
  id: string;
  name: string;
  source: "builtin" | "external";
  transport: string;
  enabled: boolean;
  state: ServerState;
  error?: string;
  lastError?: string;
  detail?: string;
  toolCount: number;
  tools: SnapshotTool[];
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
};

export type Snapshot = {
  ok: true;
  servers: SnapshotServer[];
  tools: Array<{ name: string; serverId: string; tool: string; danger: string; description: string }>;
  skipped: Array<{ name: string; serverId: string; tool: string; error: string }>;
  config: { servers: any[] };
  configErrors: string[];
  reservedServerIds: string[];
};

export type HubOptions = {
  config: McpPluginConfig;
  tools: ToolSink;
  logger: Logger;
  createClient?: CreateClient;
  initialErrors?: string[];
  /** 由父插件内置功能（例如局域网 MCP 代理客户端）注入的额外服务器，不写入外部 servers 配置。 */
  extraServers?: McpServerConfig[];
};

type BuiltinEntry = {
  server: BuiltinMcpServer;
  id: string;
  name: string;
  info: BuiltinServerInfo;
  tools: McpToolDefinition[];
  state: ServerState;
  error?: string;
  detail?: string;
  status?: BuiltinServerStatus;
  generation: number;
};

type ExternalEntry = {
  config: McpServerConfig;
  id: string;
  name: string;
  tools: McpToolDefinition[];
  state: ServerState;
  error?: string;
  lastError?: string;
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  client?: McpClientLike;
  generation: number;
  life?: AbortController;
  connectPromise?: Promise<void>;
};

type DesiredTool = {
  wlName: string;
  serverId: string;
  toolName: string;
  description: string;
  schema: Record<string, unknown>;
  danger: "safe" | "ask" | "full";
  signature: string;
  maxChars: number;
};

type RegisteredTool = {
  signature: string;
  danger: "safe" | "ask" | "full";
  dispose: () => void;
  serverId: string;
  toolName: string;
  wlName: string;
  description: string;
};

type SkippedTool = {
  name: string;
  serverId: string;
  tool: string;
  error: string;
  signature: string;
};

const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_MAX_RESULT = 40_000;
const MAX_DESCRIPTION = 4000;

function describeError(error: unknown, signal: AbortSignal | undefined, fallback: string): string {
  if (signal?.aborted) return "已取消";
  const message = errorMessage(error);
  return message && message !== "undefined" ? message : fallback;
}

function errorJson(message: string): string {
  return JSON.stringify({ ok: false, error: message });
}

function buildDescription(tool: McpToolDefinition, serverName: string): string {
  const base = (tool.description || tool.title || tool.name || "MCP 工具").trim();
  const suffix = `\n（来源：MCP 服务器 ${serverName}）`;
  return (base + suffix).slice(0, MAX_DESCRIPTION);
}

function safeSchema(input: unknown): Record<string, unknown> {
  try {
    return normalizeInputSchema(input);
  } catch {
    return { type: "object", properties: {} };
  }
}

export class McpHub {
  #tools: ToolSink;
  #logger: Logger;
  #createClient: CreateClient;
  #config: McpPluginConfig;
  #extraServers: McpServerConfig[];
  #configErrors: string[];
  #builtins = new Map<string, BuiltinEntry>();
  #externals = new Map<string, ExternalEntry>();
  #registered = new Map<string, RegisteredTool>();
  #registeredByServer = new Map<string, Map<string, SnapshotTool>>();
  #skipped = new Map<string, SkippedTool>();
  #background = new Set<Promise<void>>();
  #syncChain: Promise<void> = Promise.resolve();
  #configChain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: HubOptions) {
    this.#tools = options.tools;
    this.#logger = options.logger;
    this.#createClient = options.createClient ?? ((config, handlers) => createMcpClient(config, handlers));
    this.#config = options.config;
    this.#extraServers = options.extraServers ? [...options.extraServers] : [];
    this.#configErrors = options.initialErrors ? [...options.initialErrors] : [];
    this.#buildExternals();
  }

  get closed(): boolean {
    return this.#closed;
  }

  rawServers(): McpServerConfig[] {
    return structuredClone(this.#config.servers);
  }

  /** 启动后台连接所有启用的外部服务器；不阻塞插件初始化。 */
  start(): void {
    if (this.#closed) return;
    for (const entry of this.#externals.values()) {
      if (entry.state !== "connecting") continue;
      const task = this.#connectExternal(entry);
      entry.connectPromise = task;
      this.#track(task);
    }
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    void promise.catch(() => undefined);
    const done = promise.then(
      () => undefined,
      () => undefined,
    );
    this.#background.add(done);
    void done.finally(() => this.#background.delete(done));
    return promise;
  }

  async waitForIdle(): Promise<void> {
    for (let round = 0; round < 100; round += 1) {
      const tasks = [...this.#background];
      if (tasks.length) await Promise.allSettled(tasks);
      await this.#syncChain.catch(() => undefined);
      if (this.#background.size === 0) {
        const pending = [...this.#externals.values()]
          .map((entry) => entry.connectPromise)
          .filter((item): item is Promise<void> => Boolean(item));
        if (pending.length) await Promise.allSettled(pending);
        await this.#syncChain.catch(() => undefined);
        if (this.#background.size === 0) return;
      }
    }
  }

  #buildExternals(): void {
    const map = new Map<string, ExternalEntry>();
    for (const config of this.#config.servers) {
      if (map.has(config.id)) continue;
      const entry: ExternalEntry = {
        id: config.id,
        name: config.name || config.id,
        config,
        tools: [],
        state: config.enabled ? "connecting" : "disabled",
        generation: 0,
      };
      if (isReservedServerId(config.id)) {
        entry.state = "error";
        entry.error = `服务器 id "${config.id}" 是内置服务器保留名（${RESERVED_SERVER_IDS.join(" / ")}），请改用其他 id`;
      }
      map.set(config.id, entry);
    }
    // 内置功能注入的额外服务器（如局域网 MCP 代理）优先于同名的手工外部配置。
    for (const config of this.#extraServers) {
      map.set(config.id, {
        id: config.id,
        name: config.name || config.id,
        config,
        tools: [],
        state: config.enabled ? "connecting" : "disabled",
        generation: 0,
      });
    }
    this.#externals = map;
  }

  async applyExternalConfig(
    config: McpPluginConfig,
    options: { extraServers?: McpServerConfig[] } = {},
  ): Promise<void> {
    const run = this.#configChain.then(async () => {
      this.#config = config;
      if (options.extraServers !== undefined) this.#extraServers = [...options.extraServers];
      this.#configErrors = [];
      const old = [...this.#externals.values()];
      this.#externals = new Map();
      const clients: McpClientLike[] = [];
      for (const entry of old) {
        entry.generation += 1;
        entry.life?.abort(new Error("配置已更新"));
        entry.life = undefined;
        if (entry.client) {
          clients.push(entry.client);
          entry.client = undefined;
        }
      }
      await this.#syncTools();
      await Promise.allSettled(clients.map((client) => client.close().catch(() => undefined)));
      if (this.#closed) return;
      this.#buildExternals();
      for (const entry of this.#externals.values()) {
        if (entry.state !== "connecting") continue;
        const task = this.#connectExternal(entry);
        entry.connectPromise = task;
        this.#track(task);
      }
      await this.#syncTools();
    });
    this.#configChain = run.catch(() => undefined);
    return run;
  }

  async setExtraServers(servers: McpServerConfig[]): Promise<void> {
    await this.applyExternalConfig(this.#config, { extraServers: servers });
  }

  registerBuiltin(server: BuiltinMcpServer): () => void {
    if (!server || typeof server !== "object") throw new Error("内置 MCP 服务器对象无效");
    const info = server.info;
    if (!info || typeof info.id !== "string" || !SERVER_ID.test(info.id)) {
      throw new Error("内置 MCP 服务器缺少有效的 info.id（字母/数字/_/-，最长 64）");
    }
    const id = info.id;
    if (this.#builtins.has(id)) throw new Error(`内置 MCP 服务器 ID 重复：${id}`);
    const entry: BuiltinEntry = {
      server,
      id,
      name: info.name || id,
      info,
      tools: [],
      state: "connecting",
      generation: 0,
    };
    this.#builtins.set(id, entry);
    this.#track(this.#refreshBuiltin(id));
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.#builtins.get(id);
      if (current !== entry) return;
      entry.generation += 1;
      this.#builtins.delete(id);
      this.#logger.info("内置 MCP 服务器已注销", { id });
      this.#track(this.#syncTools());
    };
  }

  async builtinChanged(id: string): Promise<void> {
    if (!this.#builtins.has(id)) return;
    await this.#track(this.#refreshBuiltin(id));
  }

  async reloadBuiltins(): Promise<void> {
    for (const id of [...this.#builtins.keys()]) {
      const entry = this.#builtins.get(id);
      if (!entry) continue;
      if (typeof entry.server.reload === "function") {
        try {
          await entry.server.reload();
        } catch (error) {
          this.#logger.warn("内置 MCP 服务器重载失败", { id, error: errorMessage(error) });
        }
      }
      await this.#track(this.#refreshBuiltin(id));
    }
  }

  async #refreshBuiltin(id: string): Promise<void> {
    const entry = this.#builtins.get(id);
    if (!entry || this.#closed) return;
    const generation = entry.generation + 1;
    entry.generation = generation;
    try {
      const status = typeof entry.server.status === "function" ? await entry.server.status() : undefined;
      if (generation !== entry.generation || this.#builtins.get(id) !== entry || this.#closed) return;
      entry.status = status;
      entry.detail = status?.detail;
      if (status && status.enabled === false) {
        entry.tools = [];
        entry.state = "disabled";
        entry.error = status.error;
      } else if (status && status.configured === false) {
        entry.tools = [];
        entry.state = "unconfigured";
        entry.error = status.error;
      } else {
        const list = await entry.server.listTools();
        if (generation !== entry.generation || this.#builtins.get(id) !== entry || this.#closed) return;
        entry.tools = Array.isArray(list) ? list : [];
        entry.state = "ready";
        entry.error = status?.error;
      }
    } catch (error) {
      if (generation !== entry.generation || this.#builtins.get(id) !== entry) return;
      entry.tools = [];
      entry.state = "error";
      entry.error = describeError(error, undefined, "内置 MCP 服务器刷新失败");
      if (!this.#closed) this.#logger.warn("内置 MCP 服务器刷新失败", { id, error: entry.error });
    }
    if (generation === entry.generation && this.#builtins.get(id) === entry) await this.#syncTools();
  }

  async #connectExternal(entry: ExternalEntry): Promise<void> {
    const config = entry.config;
    const generation = entry.generation + 1;
    entry.generation = generation;
    entry.life?.abort(new Error("连接已取消"));
    const life = new AbortController();
    entry.life = life;
    entry.state = "connecting";
    entry.error = undefined;
    entry.tools = [];
    await this.#syncTools();
    let client: McpClientLike | undefined;
    try {
      client = this.#createClient(config, {
        onLog: (line) => this.#logger.debug?.("MCP 外部服务输出", { server: entry.id, line: String(line).slice(0, 500) }),
        onClose: (error) => {
          if (entry.client === client && entry.life === life) this.#handleExternalClose(entry, error);
        },
      });
      entry.client = client;
      await client.connect({ timeoutMs: config.connectTimeoutSeconds * 1000, signal: life.signal });
      if (generation !== entry.generation || this.#externals.get(entry.id) !== entry || this.#closed) {
        await client.close().catch(() => undefined);
        return;
      }
      const tools = await client.listTools({ timeoutMs: config.timeoutSeconds * 1000, signal: life.signal });
      if (generation !== entry.generation || this.#externals.get(entry.id) !== entry || this.#closed) {
        await client.close().catch(() => undefined);
        return;
      }
      entry.tools = Array.isArray(tools) ? tools : [];
      entry.state = "ready";
      entry.error = undefined;
      entry.lastError = undefined;
      entry.serverInfo = client.serverInfo;
      entry.protocolVersion = client.protocolVersion;
      this.#logger.info("MCP 外部服务器已连接", {
        id: entry.id,
        tools: entry.tools.length,
        server: entry.serverInfo,
      });
    } catch (error) {
      if (generation !== entry.generation || this.#externals.get(entry.id) !== entry) {
        if (client) await client.close().catch(() => undefined);
        return;
      }
      const message = describeError(error, life.signal, "连接 MCP 服务器失败");
      entry.client = undefined;
      entry.tools = [];
      entry.state = "error";
      entry.error = message;
      if (client) await client.close().catch(() => undefined);
      if (!this.#closed) this.#logger.warn("MCP 外部服务器连接失败", { id: entry.id, error: message });
    } finally {
      if (generation === entry.generation && this.#externals.get(entry.id) === entry) await this.#syncTools();
    }
  }

  #handleExternalClose(entry: ExternalEntry, error: Error): void {
    if (this.#closed || this.#externals.get(entry.id) !== entry) return;
    entry.generation += 1;
    entry.life?.abort(new Error("连接已断开"));
    entry.life = undefined;
    entry.client = undefined;
    entry.tools = [];
    entry.state = "error";
    entry.error = `连接已断开：${errorMessage(error)}`;
    entry.lastError = entry.error;
    this.#logger.warn("MCP 外部服务器连接断开", { id: entry.id, error: entry.error });
    this.#track(this.#syncTools());
  }

  #syncTools(): Promise<void> {
    const next = this.#syncChain.then(() => this.#doSyncTools());
    this.#syncChain = next.catch(() => undefined);
    return next;
  }

  async #doSyncTools(): Promise<void> {
    const desired = new Map<string, DesiredTool>();
    if (!this.#closed) {
      const used = new Set<string>();
      const builtins = [...this.#builtins.values()].sort((a, b) => a.id.localeCompare(b.id));
      for (const entry of builtins) {
        if (entry.state !== "ready") continue;
        for (const tool of entry.tools) this.#addDesired(desired, used, entry.id, entry.name, tool, "auto", DEFAULT_MAX_RESULT);
      }
      const externals = [...this.#externals.values()].sort((a, b) => a.id.localeCompare(b.id));
      for (const entry of externals) {
        if (entry.state !== "ready") continue;
        for (const tool of entry.tools) {
          if (!isToolAllowed(entry.config, tool.name)) continue;
          this.#addDesired(
            desired,
            used,
            entry.id,
            entry.name,
            tool,
            entry.config.danger as McpDanger,
            entry.config.maxResultChars || DEFAULT_MAX_RESULT,
          );
        }
      }
    }

    // 卸载不再需要或定义已变化的旧工具（会中止其进行中的调用）。
    for (const [name, registered] of [...this.#registered]) {
      const target = desired.get(name);
      if (target && target.signature === registered.signature) continue;
      try { registered.dispose(); } catch { /* 忽略 */ }
      this.#registered.delete(name);
    }

    const skipped = new Map<string, SkippedTool>();
    for (const tool of desired.values()) {
      const existing = this.#registered.get(tool.wlName);
      if (existing && existing.signature === tool.signature) continue;
      if (existing) {
        try { existing.dispose(); } catch { /* 忽略 */ }
        this.#registered.delete(tool.wlName);
      }
      const definition: ToolDefinitionLike = {
        name: tool.wlName,
        description: tool.description,
        schema: tool.schema,
        danger: tool.danger,
        run: async (args: any, session: any) =>
          this.#runTool(tool.serverId, tool.toolName, args, session, tool.maxChars),
      };
      try {
        const dispose = this.#tools.register(definition);
        this.#registered.set(tool.wlName, {
          signature: tool.signature,
          danger: tool.danger,
          dispose,
          serverId: tool.serverId,
          toolName: tool.toolName,
          wlName: tool.wlName,
          description: tool.description,
        });
      } catch (error) {
        const message = errorMessage(error);
        skipped.set(tool.wlName, {
          name: tool.wlName,
          serverId: tool.serverId,
          tool: tool.toolName,
          error: message,
          signature: tool.signature,
        });
        const prior = this.#skipped.get(tool.wlName);
        if (!prior || prior.signature !== tool.signature) {
          this.#logger.warn("MCP 工具注册失败（可能与其他插件工具重名）", {
            name: tool.wlName,
            serverId: tool.serverId,
            error: message,
          });
        }
      }
    }
    this.#skipped = skipped;

    const byServer = new Map<string, Map<string, SnapshotTool>>();
    for (const reg of this.#registered.values()) {
      let group = byServer.get(reg.serverId);
      if (!group) {
        group = new Map();
        byServer.set(reg.serverId, group);
      }
      group.set(reg.wlName, {
        name: reg.wlName,
        tool: reg.toolName,
        danger: reg.danger,
        description: reg.description,
      });
    }
    this.#registeredByServer = byServer;
  }

  #addDesired(
    desired: Map<string, DesiredTool>,
    used: Set<string>,
    serverId: string,
    serverName: string,
    tool: McpToolDefinition,
    dangerMode: McpDanger,
    maxChars: number,
  ): void {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) return;
    const wlName = buildToolName(serverId, tool.name, used);
    const description = buildDescription(tool, serverName);
    const schema = safeSchema(tool.inputSchema);
    const danger = toolDanger(dangerMode, tool.annotations);
    const signature = JSON.stringify([serverId, tool.name, danger, description, schema, maxChars]);
    desired.set(wlName, {
      wlName,
      serverId,
      toolName: tool.name,
      description,
      schema,
      danger,
      signature,
      maxChars,
    });
  }

  async #runTool(
    serverId: string,
    toolName: string,
    args: unknown,
    session: ToolSessionLike | undefined,
    maxChars: number,
  ): Promise<string> {
    const signal = session?.signal;
    if (signal?.aborted) return errorJson("已取消");
    try {
      const normalizedArgs = args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
      let result: McpCallResult;
      const external = this.#externals.get(serverId);
      if (external) {
        const client = external.client;
        if (!client || external.state !== "ready") {
          return errorJson(`MCP 服务器 ${serverId} 当前不可用${external.error ? `：${external.error}` : ""}`);
        }
        if (!external.tools.some((tool) => tool.name === toolName) || !isToolAllowed(external.config, toolName)) {
          return errorJson(`MCP 工具已停用：${serverId}/${toolName}`);
        }
        try {
          result = await client.callTool(toolName, normalizedArgs, {
            timeoutMs: external.config.timeoutSeconds * 1000,
            signal,
          });
          if (external.state === "ready") external.lastError = undefined;
        } catch (error) {
          const message = describeError(error, signal, "MCP 工具调用失败");
          if (external.state === "ready") external.lastError = message;
          return errorJson(message);
        }
      } else {
        const builtin = this.#builtins.get(serverId);
        if (!builtin || builtin.state !== "ready") {
          return errorJson(`内置 MCP 服务器 ${serverId} 当前不可用${builtin?.error ? `：${builtin.error}` : ""}`);
        }
        if (!builtin.tools.some((tool) => tool.name === toolName)) {
          return errorJson(`MCP 工具已停用：${serverId}/${toolName}`);
        }
        try {
          result = await builtin.server.callTool(toolName, normalizedArgs, { signal });
        } catch (error) {
          return errorJson(describeError(error, signal, "MCP 工具调用失败"));
        }
      }
      const isError = Boolean(result && typeof result === "object" && (result as McpCallResult).isError === true);
      const text = formatMcpResult(result, maxChars);
      if (isError) return errorJson(text || "MCP 工具返回错误");
      return text;
    } catch (error) {
      return errorJson(describeError(error, signal, "MCP 工具调用失败"));
    }
  }

  async snapshot(): Promise<Snapshot> {
    const servers: SnapshotServer[] = [];
    const builtins = [...this.#builtins.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const entry of builtins) {
      const tools = [...(this.#registeredByServer.get(entry.id)?.values() ?? [])];
      servers.push({
        id: entry.id,
        name: entry.name,
        source: "builtin",
        transport: "builtin",
        enabled: entry.status?.enabled !== false,
        state: entry.state,
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.detail ? { detail: entry.detail } : {}),
        toolCount: tools.length,
        tools,
      });
    }
    const externals = [...this.#externals.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const entry of externals) {
      const tools = [...(this.#registeredByServer.get(entry.id)?.values() ?? [])];
      servers.push({
        id: entry.id,
        name: entry.name,
        source: "external",
        transport: entry.config.transport,
        enabled: entry.config.enabled,
        state: entry.state,
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
        ...(entry.serverInfo ? { serverInfo: entry.serverInfo } : {}),
        ...(entry.protocolVersion ? { protocolVersion: entry.protocolVersion } : {}),
        toolCount: tools.length,
        tools,
      });
    }
    const tools = [...this.#registered.values()].map((reg) => ({
      name: reg.wlName,
      serverId: reg.serverId,
      tool: reg.toolName,
      danger: reg.danger,
      description: reg.description,
    }));
    return {
      ok: true,
      servers,
      tools,
      skipped: [...this.#skipped.values()].map(({ name, serverId, tool, error }) => ({ name, serverId, tool, error })),
      config: { servers: maskServersForDisplay(this.#config.servers) },
      configErrors: [...this.#configErrors],
      reservedServerIds: [...RESERVED_SERVER_IDS],
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const clients: McpClientLike[] = [];
    for (const entry of this.#externals.values()) {
      entry.generation += 1;
      entry.life?.abort(new Error("插件已停止"));
      entry.life = undefined;
      if (entry.client) {
        clients.push(entry.client);
        entry.client = undefined;
      }
    }
    this.#externals.clear();
    for (const entry of this.#builtins.values()) entry.generation += 1;
    this.#builtins.clear();
    for (const registered of [...this.#registered.values()]) {
      try { registered.dispose(); } catch { /* 忽略 */ }
    }
    this.#registered.clear();
    this.#registeredByServer.clear();
    this.#skipped.clear();
    await this.#syncChain.catch(() => undefined);
    await Promise.allSettled(clients.map((client) => client.close().catch(() => undefined)));
  }
}
