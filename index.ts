/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * WhaleLife「MCP 服务器」父插件入口。
 * - 提供 mcp 服务给内置子插件（GitHub / GitLab MCP 服务器）注册
 * - 连接外部 MCP 服务器（stdio / http / sse），把所有工具注册成 mcp__<serverId>__<tool>
 * - 设置页 /plugins/mcp/：状态、工具总览、外部服务器 JSON 配置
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
} from "./src/config.ts";
import { McpHub } from "./src/hub.ts";
import { registerParentPage } from "./src/page.ts";

export async function apply(ctx: PluginContext): Promise<void> {
  let initialErrors: string[] = [];
  let config: McpPluginConfig = { servers: [] };
  try {
    const raw = await ctx.config.read<any>("config.json");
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

  const hub = new McpHub({
    config,
    tools: {
      register: (tool) => ctx.tools.register(tool),
    },
    logger: ctx.logger,
    initialErrors,
  });

  const service: McpService = Object.freeze({
    registerBuiltin: (server) => hub.registerBuiltin(server),
    builtinChanged: (id) => hub.builtinChanged(id),
  });
  ctx.provide(MCP_SERVICE, service);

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
          `服务器 id "${server.id}" 是内置服务器保留名（${RESERVED_SERVER_IDS.join(" / ")}），请改用其他 id`,
        );
      }
    }
    await ctx.config.save("config.json", parsed.config);
    config = parsed.config;
    await hub.applyExternalConfig(config);
  };

  const reloadConfig = async (): Promise<void> => {
    const raw = await ctx.config.read<any>("config.json");
    const parsed = parsePluginConfig(raw, { strict: true });
    for (const server of parsed.config.servers) {
      if (isReservedServerId(server.id)) {
        throw new Error(
          `服务器 id "${server.id}" 是内置服务器保留名（${RESERVED_SERVER_IDS.join(" / ")}），请改用其他 id`,
        );
      }
    }
    config = parsed.config;
    await hub.applyExternalConfig(config);
    await hub.reloadBuiltins();
  };

  registerParentPage(ctx, {
    snapshot: () => hub.snapshot(),
    saveConfigText,
    reloadConfig,
  });

  ctx.effect(() => () => hub.close());
  hub.start();
  ctx.logger.info("MCP 插件已启动", {
    external: config.servers.map((server) => `${server.id}(${server.transport})`),
  });
}
