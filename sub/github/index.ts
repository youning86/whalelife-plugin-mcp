/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置 GitHub MCP 服务器子插件入口。
 * GitHub Token 由本子插件自己管理：data/config.json 只保存 AES-256-GCM 密文 tokenEnc，
 * 加密密钥独立保存在 data/secret.key.json；主插件不接触、不保存 Token。
 */
import type { PluginContext } from "../../shared/context.ts";
import { MCP_SERVICE, type McpService } from "../../shared/contract.ts";
import { registerBuiltinPage, type BuiltinPageState } from "../../shared/builtin-page.ts";
import { errorMessage, parseLineList } from "../../shared/http.ts";
import { TokenVault } from "../../shared/secret.ts";
import {
  GithubServer,
  normalizeGithubConfig,
  publicGithubConfig,
  type GithubConfig,
} from "./github.ts";

const BASE = "/plugins/mcp/github/";
const CONFIG_FILE = "config.json";

export async function apply(ctx: PluginContext): Promise<void> {
  const vault = new TokenVault(ctx.config);
  let cfg: GithubConfig = normalizeGithubConfig({});
  let secretError: string | undefined;

  const persist = async (next: GithubConfig): Promise<void> => {
    const { token, ...rest } = next;
    const stored: Record<string, unknown> = { ...rest };
    if (token) stored.tokenEnc = await vault.encrypt(token);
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
    cfg = normalizeGithubConfig({ ...stored, token: "", tokenEnc: undefined });
  } catch (error) {
    ctx.logger.warn("GitHub 子插件配置无效，使用默认值", { error: errorMessage(error) });
    cfg = normalizeGithubConfig({});
  }
  const encryptedToken = typeof stored.tokenEnc === "string" ? stored.tokenEnc.trim() : "";
  const legacyToken = typeof stored.token === "string" ? stored.token.trim() : "";
  if (encryptedToken) {
    try {
      cfg = { ...cfg, token: await vault.decrypt(encryptedToken) };
    } catch (error) {
      secretError = errorMessage(error);
      ctx.logger.warn("GitHub Token 解密失败，请重新填写并保存", { error: secretError });
    }
  } else if (legacyToken) {
    // 兼容旧版明文 token：加载时自动迁移为加密保存，并移除明文。
    cfg = { ...cfg, token: legacyToken };
    try {
      await persist(cfg);
      ctx.logger.info("GitHub Token 已从旧版明文迁移为加密保存");
    } catch (error) {
      ctx.logger.warn("迁移旧版 GitHub 明文 Token 失败，将在下次保存时重试", { error: errorMessage(error) });
    }
  }

  const server = new GithubServer({ getConfig: () => cfg, getSecretError: () => secretError });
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
      "内置 GitHub MCP 服务器子插件：用 GitHub Token 通过 REST API 查看和操作仓库、Issue、PR、分支、提交、文件、Actions 与 Releases。Token 由本子插件加密保存。",
    urlLabel: "GitHub API 地址",
    urlKey: "apiUrl",
    urlPlaceholder: "https://api.github.com",
    urlHint: "github.com 用 https://api.github.com；GitHub Enterprise Server 填 https://<host>/api/v3。",
    tokenLabel: "GitHub Token",
    tokenPlaceholder: "ghp_... / github_pat_...",
    tokenHint: "建议用 Fine-grained PAT 只授予需要的仓库权限；Token 由本子插件加密保存在 data/config.json，不回传页面。",
    allowLabel: "允许的仓库（allowedRepos）",
    allowKey: "allowedRepos",
    allowHint: "每行一个 owner/repo 模式，支持 * 通配（如 your-name/*）。留空表示不限制可见仓库；搜索结果也会按此过滤。",
    allowPlaceholder: "owner/repo\nyour-name/*",
    blockLabel: "禁止的仓库（blockedRepos）",
    blockKey: "blockedRepos",
    blockHint: "每行一个模式；命中时禁止访问（优先于 allowedRepos）。",
    blockPlaceholder: "owner/secret-repo",
    modeHint: "readonly 只读；modify 可新建/修改/合并，禁用删除工具；full 额外开放 delete_file。WhaleLife 侧仍受工具权限档位约束。",
    toolPrefix: "mcp__github__",
    state,
    async save(input: Record<string, any>): Promise<BuiltinPageState> {
      const token = input.clearToken === true
        ? ""
        : typeof input.token === "string" && input.token.trim()
          ? input.token.trim()
          : cfg.token;
      const next = normalizeGithubConfig({
        enabled: input.enabled !== false,
        token,
        apiUrl: input.url,
        permissionMode: input.permissionMode,
        allowedRepos: parseLineList(input.allowedList),
        blockedRepos: parseLineList(input.blockedList),
        timeoutSeconds: Number(input.timeoutSeconds),
        allowedTools: parseLineList(input.allowedTools),
        blockedTools: parseLineList(input.blockedTools),
      });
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
      return await server.testConnection(ctx.signal);
    },
  });

  ctx.logger.info("GitHub 内置 MCP 服务器已启动", {
    enabled: cfg.enabled,
    tokenConfigured: Boolean(cfg.token),
    tokenEncrypted: Boolean(encryptedToken) || Boolean(cfg.token),
    permissionMode: cfg.permissionMode,
    apiUrl: cfg.apiUrl,
  });
}
