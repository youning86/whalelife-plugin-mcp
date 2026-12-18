/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置 GitHub MCP 服务器子插件入口。
 * 通过 GitHub App 的 App ID + 私钥认证；仓库权限由 GitHub App 自身的权限与安装范围决定。
 * 私钥由本子插件自己管理：data/config.json 只保存 AES-256-GCM 密文 privateKeyEnc，
 * 加密密钥独立保存在 data/secret.key.json；主插件不接触、不保存私钥。
 */
import type { PluginContext } from "../../shared/context.ts";
import { MCP_SERVICE, type McpService } from "../../shared/contract.ts";
import { registerBuiltinPage, type BuiltinPageState } from "../../shared/builtin-page.ts";
import { errorMessage, parseLineList } from "../../shared/http.ts";
import { TokenVault } from "../../shared/secret.ts";
import {
  GithubServer,
  normalizeGithubConfig,
  normalizeGithubPrivateKey,
  publicGithubConfig,
  validateGithubPrivateKey,
  type FetchLike,
  type GithubConfig,
} from "./github.ts";

const BASE = "/plugins/mcp/github/";
const CONFIG_FILE = "config.json";

export async function apply(ctx: PluginContext, options: { fetch?: FetchLike } = {}): Promise<void> {
  const vault = new TokenVault(ctx.config, "GitHub App 私钥");
  let cfg: GithubConfig = normalizeGithubConfig({});
  let secretError: string | undefined;

  const persist = async (next: GithubConfig): Promise<void> => {
    const { privateKey, ...rest } = next;
    const stored: Record<string, unknown> = { ...rest };
    if (privateKey) stored.privateKeyEnc = await vault.encrypt(privateKey);
    await ctx.config.save(CONFIG_FILE, stored);
  };

  let stored: Record<string, any> = {};
  try {
    const raw = await ctx.config.read<any>(CONFIG_FILE);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) stored = raw as Record<string, any>;
  } catch (error) {
    ctx.logger.warn("读取 GitHub 子插件配置失败，使用默认值", { error: errorMessage(error) });
  }
  try {
    cfg = normalizeGithubConfig({ ...stored, privateKey: "", privateKeyEnc: undefined });
  } catch (error) {
    ctx.logger.warn("GitHub 子插件配置无效，使用默认值", { error: errorMessage(error) });
    cfg = normalizeGithubConfig({});
  }

  // 旧版个人令牌（token / tokenEnc）与本地 permissionMode 已不再使用，加载时清理。
  // 直接基于原始 stored 删除字段、保留 privateKeyEnc，避免私钥解密失败时误删密文。
  if ("token" in stored || "tokenEnc" in stored || "permissionMode" in stored) {
    const cleaned = { ...stored };
    delete cleaned.token;
    delete cleaned.tokenEnc;
    delete cleaned.permissionMode;
    try {
      await ctx.config.save(CONFIG_FILE, cleaned);
      stored = cleaned;
      ctx.logger.info("已清理旧版 GitHub 令牌/权限模式配置，改用 GitHub App 认证");
    } catch (error) {
      ctx.logger.warn("清理旧版 GitHub 配置失败，将在下次保存时清理", { error: errorMessage(error) });
    }
  }

  const encryptedPrivateKey = typeof stored.privateKeyEnc === "string" ? stored.privateKeyEnc.trim() : "";
  if (encryptedPrivateKey) {
    try {
      const decrypted = normalizeGithubPrivateKey(await vault.decrypt(encryptedPrivateKey));
      validateGithubPrivateKey(decrypted);
      cfg = { ...cfg, privateKey: decrypted };
    } catch (error) {
      secretError = errorMessage(error);
      ctx.logger.warn("GitHub App 私钥解密失败，请重新填写并保存", { error: secretError });
    }
  }

  const server = new GithubServer({
    getConfig: () => cfg,
    getSecretError: () => secretError,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    // 远程拒绝本地 JSON 允许的权限时，由 callTool 自动重新同步并回调这里落盘。
    onPermissionScope: async (scope) => {
      cfg = { ...cfg, permissionScope: scope };
      try {
        await persist(cfg);
        ctx.logger.info("GitHub App 权限范围已同步到本地配置", { installationId: scope.installationId });
      } catch (error) {
        ctx.logger.warn("保存 GitHub App 权限范围到本地配置失败", { error: errorMessage(error) });
      }
    },
  });
  const parent = ctx.get<McpService>(MCP_SERVICE, false);

  const state = async (): Promise<BuiltinPageState> => {
    const status = await server.status();
    return {
      config: publicGithubConfig(cfg),
      tools: server.describe(cfg),
      status: [status.detail, status.error ? `错误：${status.error}` : ""].filter(Boolean).join(" · "),
    };
  };

  if (parent) {
    const dispose = parent.registerBuiltin(server) as unknown as () => unknown;
    ctx.effect(() => () => {
      try {
        const result = dispose();
        if (result && typeof (result as any).catch === "function") void (result as any).catch(() => undefined);
      } catch {
        /* 父插件已停止 */
      }
    });
  } else {
    ctx.logger.error("缺少父插件 mcp 服务，GitHub 内置 MCP 服务器未注册");
  }

  registerBuiltinPage(ctx, {
    id: "github",
    title: "GitHub MCP",
    basePath: BASE,
    intro:
      "内置 GitHub MCP 服务器子插件：用 GitHub App（App ID + 私钥）通过 REST API 查看、创建和操作仓库、Issue、PR、分支、提交、文件、Actions 与 Releases。仓库权限由 GitHub App 的权限与安装范围决定；点击「测试连接」会把安装权限范围同步到本地配置用于快速预检，私钥由本子插件加密保存。",
    urlLabel: "GitHub API 地址",
    urlKey: "apiUrl",
    urlPlaceholder: "https://api.github.com",
    urlHint: "github.com 用 https://api.github.com；GitHub Enterprise Server 填 https://<host>/api/v3。",
    fields: [
      {
        key: "appId",
        label: "GitHub App ID",
        placeholder: "123456",
        hint: "在 GitHub App 设置页的 About 区域查看数字 App ID（不是 Client ID，也不是安装 ID）。",
        kind: "text",
      },
      {
        key: "privateKey",
        label: "GitHub App 私钥（PEM）",
        placeholder: "-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----",
        hint: "在 GitHub App 设置页生成并下载私钥，粘贴完整 PEM 内容；私钥由本子插件加密保存在 data/config.json，不回传页面。",
        kind: "secret-textarea",
        hasKey: "hasPrivateKey",
        clearKey: "clearPrivateKey",
        clearLabel: "清除已保存的私钥",
        savedText: "已保存私钥，留空保持不变",
        emptyText: "尚未保存私钥",
        savedNotice: "已保存私钥（不会回传页面）。",
        emptyNotice: "尚未保存私钥。",
      },
      {
        key: "installationId",
        label: "安装 ID（installationId，可选）",
        placeholder: "12345678",
        hint: "留空时按仓库自动发现安装；使用搜索等非仓库工具且 App 有多个安装时请填写。可在 GitHub App 的 Install App 页面或安装设置的 URL 中查看。",
        kind: "text",
      },
    ],
    showPermissionMode: false,
    allowLabel: "允许的仓库（allowedRepos）",
    allowKey: "allowedRepos",
    allowHint: "每行一个 owner/repo 模式，支持 * 通配（如 your-name/*）。留空表示不限制可见仓库；搜索结果也会按此过滤。",
    allowPlaceholder: "owner/repo\nyour-name/*",
    blockLabel: "禁止的仓库（blockedRepos）",
    blockKey: "blockedRepos",
    blockHint: "每行一个模式；命中时禁止访问（优先于 allowedRepos）。",
    blockPlaceholder: "owner/secret-repo",
    toolPrefix: "mcp__github__",
    state,
    async save(input: Record<string, any>): Promise<BuiltinPageState> {
      const privateKey = input.clearPrivateKey === true
        ? ""
        : typeof input.privateKey === "string" && input.privateKey.trim()
          ? normalizeGithubPrivateKey(input.privateKey)
          : cfg.privateKey;
      const baseNext = normalizeGithubConfig({
        enabled: input.enabled !== false,
        appId: input.appId !== undefined ? input.appId : cfg.appId,
        privateKey,
        installationId: input.installationId !== undefined ? input.installationId : cfg.installationId,
        apiUrl: input.url !== undefined ? input.url : cfg.apiUrl,
        allowedRepos: parseLineList(input.allowedList),
        blockedRepos: parseLineList(input.blockedList),
        timeoutSeconds: Number(input.timeoutSeconds),
        allowedTools: parseLineList(input.allowedTools),
        blockedTools: parseLineList(input.blockedTools),
      });
      // 仅修改仓库白名单/工具过滤等非认证配置时保留上次同步的权限范围；App/安装/私钥/API 地址变化则清空，等待重新测试连接同步。
      const authChanged = baseNext.appId !== cfg.appId
        || baseNext.installationId !== cfg.installationId
        || baseNext.apiUrl !== cfg.apiUrl
        || baseNext.privateKey !== cfg.privateKey;
      const next: GithubConfig = {
        ...baseNext,
        ...(!authChanged && cfg.permissionScope ? { permissionScope: cfg.permissionScope } : {}),
      };
      await persist(next);
      cfg = next;
      secretError = undefined;
      if (parent) {
        try {
          await parent.builtinChanged("github");
        } catch (error) {
          ctx.logger.warn("通知父插件刷新 GitHub 工具失败", { error: errorMessage(error) });
        }
      }
      return state();
    },
    async test() {
      const result = await server.testConnection(ctx.signal);
      // 点击测试连接时向 GitHub 询问权限范围，并同步写入本地 config.json 的 permissionScope。
      if (result.ok && result.scope) {
        const scope = result.scope;
        cfg = { ...cfg, permissionScope: scope };
        try {
          await persist(cfg);
          ctx.logger.info("GitHub App 权限范围已同步到本地配置", { installationId: scope.installationId });
        } catch (error) {
          ctx.logger.warn("保存 GitHub App 权限范围到本地配置失败", { error: errorMessage(error) });
        }
      }
      return { ok: result.ok, detail: result.detail, error: result.error };
    },
  });

  ctx.logger.info("GitHub 内置 MCP 服务器已启动", {
    enabled: cfg.enabled,
    appId: cfg.appId || null,
    privateKeyConfigured: Boolean(cfg.privateKey),
    privateKeyEncrypted: Boolean(encryptedPrivateKey) || Boolean(cfg.privateKey),
    installationId: cfg.installationId || null,
    apiUrl: cfg.apiUrl,
  });
}
