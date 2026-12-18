/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * WhaleLife「MCP 服务器」父插件入口。
 * - 提供 mcp 服务给内置子插件（GitHub / GitLab MCP 服务器）注册
 * - 连接外部 MCP 服务器（stdio / http / sse），把所有工具注册成 mcp__<serverId>__<tool>
 * - 局域网 MCP 代理连接：填写 IP/域名、端口、密钥即可发现并调用本机代理聚合的工具
 * - 设置页 /plugins/mcp/：状态、工具总览、局域网代理、外部服务器 JSON 配置
 */
import type { PluginContext } from "./shared/context.ts";
import { MCP_SERVICE, type McpService } from "./shared/contract.ts";
import { errorMessage } from "./shared/http.ts";
import {
  isReservedServerId,
  mergeMaskedSecrets,
  parsePluginConfig,
  RESERVED_SERVER_IDS,
  type McpPluginConfig,
  type McpServerConfig,
} from "./src/config.ts";
import { McpHub } from "./src/hub.ts";
import {
  buildLanProxyServerConfig,
  normalizeLanProxyConfig,
  publicLanProxyConfig,
  validateLanProxyInput,
  type LanProxyConfig,
} from "./src/lan-proxy.ts";
import { registerParentPage } from "./src/page.ts";

export async function apply(ctx: PluginContext): Promise<void> {
  let initialErrors: string[] = [];
  let config: McpPluginConfig = { servers: [] };
  let lanConfig: LanProxyConfig = normalizeLanProxyConfig(undefined);
  let lanStored = false;
  try {
    const raw = await ctx.config.read<any>("config.json");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      lanStored = Object.prototype.hasOwnProperty.call(raw, "lanProxy");
      lanConfig = normalizeLanProxyConfig(raw.lanProxy);
    }
    const parsed = parsePluginConfig(raw);
    config = parsed.config;
    initialErrors = parsed.errors;
    if (initialErrors.length) {
      ctx.logger.warn("MCP 插件配置有部分条目无效，已跳过", { errors: initialErrors });
    }
  } catch (error) {
    initialErrors = [`读取配置失败：${errorMessage(error)}`];
    ctx.logger.warn("读取 MCP 插件配置失败，使用空配置", { error: errorMessage(error) });
  }

  const extraServersFor = (lan: LanProxyConfig): McpServerConfig[] => {
    if (!lan.enabled) return [];
    try {
      return [buildLanProxyServerConfig(lan)];
    } catch (error) {
      ctx.logger.warn("局域网 MCP 代理连接配置无效，未启用", { error: errorMessage(error) });
      return [];
    }
  };

  const hub = new McpHub({
    config,
    tools: {
      register: (tool) => ctx.tools.register(tool),
    },
    logger: ctx.logger,
    initialErrors,
    extraServers: extraServersFor(lanConfig),
  });

  const service: McpService = Object.freeze({
    registerBuiltin: (server) => hub.registerBuiltin(server),
    builtinChanged: (id) => hub.builtinChanged(id),
  });
  ctx.provide(MCP_SERVICE, service);

  const saveCombined = async (
    nextConfig: McpPluginConfig,
    nextLan: LanProxyConfig,
    storeLan: boolean,
  ): Promise<void> => {
    const payload: Record<string, unknown> = { ...nextConfig };
    if (storeLan || nextLan.enabled || nextLan.host || nextLan.key) payload.lanProxy = nextLan;
    await ctx.config.save("config.json", payload);
  };

  const saveConfigText = async (text: string): Promise<void> => {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(text);
    } catch (error) {
      throw new Error(`配置不是合法 JSON：${errorMessage(error)}`);
    }
    // 页面上被脱敏成 •••••• 的 env / headers 值保持原值。
    const merged = mergeMaskedSecrets(parsedRaw, hub.rawServers());
    const parsed = parsePluginConfig(merged, { strict: true });
    for (const server of parsed.config.servers) {
      if (isReservedServerId(server.id)) {
        throw new Error(
          `服务器 id "${server.id}" 是保留名（${RESERVED_SERVER_IDS.join(" / ")}），请改用其他 id`,
        );
      }
    }
    await saveCombined(parsed.config, lanConfig, lanStored);
    config = parsed.config;
    await hub.applyExternalConfig(config);
  };

  const saveLanProxy = async (input: unknown): Promise<void> => {
    const nextLan = validateLanProxyInput(lanConfig, input);
    const nextExtra = nextLan.enabled ? [buildLanProxyServerConfig(nextLan)] : [];
    await saveCombined(config, nextLan, true);
    lanConfig = nextLan;
    lanStored = true;
    await hub.setExtraServers(nextExtra);
  };

  const reloadConfig = async (): Promise<void> => {
    const raw = await ctx.config.read<any>("config.json");
    const parsed = parsePluginConfig(raw, { strict: true });
    for (const server of parsed.config.servers) {
      if (isReservedServerId(server.id)) {
        throw new Error(
          `服务器 id "${server.id}" 是保留名（${RESERVED_SERVER_IDS.join(" / ")}），请改用其他 id`,
        );
      }
    }
    const isObject = raw && typeof raw === "object" && !Array.isArray(raw);
    const nextLan = normalizeLanProxyConfig(isObject ? raw.lanProxy : undefined);
    lanStored = isObject && Object.prototype.hasOwnProperty.call(raw, "lanProxy");
    lanConfig = nextLan;
    config = parsed.config;
    await hub.applyExternalConfig(config, { extraServers: extraServersFor(nextLan) });
    await hub.reloadBuiltins();
  };

  registerParentPage(ctx, {
    snapshot: async () => ({ ...(await hub.snapshot()), lanProxy: publicLanProxyConfig(lanConfig) }),
    saveConfigText,
    saveLanProxy,
    reloadConfig,
  });

  ctx.effect(() => () => hub.close());
  hub.start();
  ctx.logger.info("MCP 插件已启动", {
    external: config.servers.map((server) => `${server.id}(${server.transport})`),
    lanProxy: lanConfig.enabled ? `${lanConfig.host}:${lanConfig.port}` : "disabled",
  });
}
