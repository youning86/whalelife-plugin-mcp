/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置 GitLab MCP 服务器子插件入口。
 * GitLab 令牌由本子插件自己管理：data/config.json 只保存 AES-256-GCM 密文 tokenEnc，
 * 加密密钥独立保存在 data/secret.key.json；主插件不接触、不保存令牌。
 */
import type { PluginContext } from "../../shared/context.ts";
import { MCP_SERVICE, type McpService } from "../../shared/contract.ts";
import { registerBuiltinPage, type BuiltinPageState } from "../../shared/builtin-page.ts";
import { errorMessage, parseLineList } from "../../shared/http.ts";
import { TokenVault } from "../../shared/secret.ts";
import {
  GitlabServer,
  normalizeGitlabConfig,
  publicGitlabConfig,
  type GitlabConfig,
} from "./gitlab.ts";

const BASE = "/plugins/mcp/gitlab/";
const CONFIG_FILE = "config.json";

export async function apply(ctx: PluginContext): Promise<void> {
  const vault = new TokenVault(ctx.config);
  let cfg: GitlabConfig = normalizeGitlabConfig({});
  let secretError: string | undefined;

  const persist = async (next: GitlabConfig): Promise<void> => {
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
    ctx.logger.warn("读取 GitLab 子插件配置失败，使用默认值", { error: errorMessage(error) });
  }
  try {
    cfg = normalizeGitlabConfig({ ...stored, token: "", tokenEnc: undefined });
  } catch (error) {
    ctx.logger.warn("GitLab 子插件配置无效，使用默认值", { error: errorMessage(error) });
    cfg = normalizeGitlabConfig({});
  }
  const encryptedToken = typeof stored.tokenEnc === "string" ? stored.tokenEnc.trim() : "";
  const legacyToken = typeof stored.token === "string" ? stored.token.trim() : "";
  if (encryptedToken) {
    try {
      cfg = { ...cfg, token: await vault.decrypt(encryptedToken) };
    } catch (error) {
      secretError = errorMessage(error);
      ctx.logger.warn("GitLab 令牌解密失败，请重新填写并保存", { error: secretError });
    }
  } else if (legacyToken) {
    // 兼容旧版明文 token：加载时自动迁移为加密保存，并移除明文。
    cfg = { ...cfg, token: legacyToken };
    try {
      await persist(cfg);
      ctx.logger.info("GitLab 令牌已从旧版明文迁移为加密保存");
    } catch (error) {
      ctx.logger.warn("迁移旧版 GitLab 明文令牌失败，将在下次保存时重试", { error: errorMessage(error) });
    }
  }

  const server = new GitlabServer({ getConfig: () => cfg, getSecretError: () => secretError });
  const parent = ctx.get<McpService>(MCP_SERVICE, false);

  const state = async (): Promise<BuiltinPageState> => {
    const status = await server.status();
    return {
      config: publicGitlabConfig(cfg),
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
    ctx.logger.error("缺少父插件 mcp 服务，GitLab 内置 MCP 服务器未注册");
  }

  registerBuiltinPage(ctx, {
    id: "gitlab",
    title: "GitLab MCP",
    basePath: BASE,
    intro:
      "内置 GitLab MCP 服务器子插件：用 GitLab 令牌通过 REST API v4 查看和操作项目、Issue、Merge Request、分支、提交、文件、流水线与作业日志。令牌由本子插件加密保存。",
    urlLabel: "GitLab 地址",
    urlKey: "gitlabUrl",
    urlPlaceholder: "https://gitlab.com",
    urlHint: "gitlab.com 或自建实例根地址（可带 /gitlab 子路径），会自动拼接 /api/v4；也可直接填到 /api/v4。",
    fields: [
      {
        key: "token",
        label: "GitLab 令牌",
        placeholder: "glpat-...",
        hint: "建议用个人或项目访问令牌，只授予 api 或 read_api 等所需 scope；令牌由本子插件加密保存在 data/config.json，不回传页面。",
        kind: "password",
        hasKey: "hasToken",
        clearKey: "clearToken",
        clearLabel: "清除已保存的令牌",
        savedText: "已保存令牌，留空保持不变",
        emptyText: "尚未保存令牌",
        savedNotice: "已保存令牌（不会回传页面）。",
        emptyNotice: "尚未保存令牌。",
      },
    ],
    showPermissionMode: true,
    allowLabel: "允许的项目（allowedProjects）",
    allowKey: "allowedProjects",
    allowHint: "每行一个项目路径模式（如 group/*）或数字项目 ID，支持 * 通配；留空表示不限制。传入数字 ID 而白名单写路径时会查一次项目元数据复核。",
    allowPlaceholder: "group/project\ngroup/*",
    blockLabel: "禁止的项目（blockedProjects）",
    blockKey: "blockedProjects",
    blockHint: "每行一个路径模式或数字 ID；命中时禁止访问（优先于 allowedProjects）。",
    blockPlaceholder: "group/secret-project",
    modeHint: "readonly 只读；modify 可新建/修改/合并，禁用删除分支与删除文件；full 额外开放 delete_branch / delete_file。WhaleLife 侧仍受工具权限档位约束。",
    toolPrefix: "mcp__gitlab__",
    state,
    async save(input: Record<string, any>): Promise<BuiltinPageState> {
      const token = input.clearToken === true
        ? ""
        : typeof input.token === "string" && input.token.trim()
          ? input.token.trim()
          : cfg.token;
      const next = normalizeGitlabConfig({
        enabled: input.enabled !== false,
        token,
        gitlabUrl: input.url,
        permissionMode: input.permissionMode,
        allowedProjects: parseLineList(input.allowedList),
        blockedProjects: parseLineList(input.blockedList),
        timeoutSeconds: Number(input.timeoutSeconds),
        allowedTools: parseLineList(input.allowedTools),
        blockedTools: parseLineList(input.blockedTools),
      });
      await persist(next);
      cfg = next;
      secretError = undefined;
      if (parent) {
        try {
          await parent.builtinChanged("gitlab");
        } catch (error) {
          ctx.logger.warn("通知父插件刷新 GitLab 工具失败", { error: errorMessage(error) });
        }
      }
      return state();
    },
    async test() {
      return await server.testConnection(ctx.signal);
    },
  });

  ctx.logger.info("GitLab 内置 MCP 服务器已启动", {
    enabled: cfg.enabled,
    tokenConfigured: Boolean(cfg.token),
    tokenEncrypted: Boolean(encryptedToken) || Boolean(cfg.token),
    permissionMode: cfg.permissionMode,
    gitlabUrl: cfg.gitlabUrl,
  });
}
