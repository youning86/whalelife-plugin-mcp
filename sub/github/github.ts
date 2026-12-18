/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置 GitHub MCP 服务器：直接调用 GitHub REST API（github.com 或 GitHub Enterprise），
 * 工具划分参考 github/github-mcp-server 的 repos / issues / pull_requests 工具集，
 * 并采用成熟的权限模式（readonly / modify / full）、仓库白名单与工具过滤做法。
 */
import type {
  BuiltinMcpServer,
  BuiltinServerStatus,
  McpCallResult,
  McpToolDefinition,
} from "../../shared/contract.ts";
import type { BuiltinToolInfo } from "../../shared/builtin-page.ts";
import {
  describeNetworkError,
  errorMessage,
  isToolListed,
  matchesPattern,
  mcpAnnotations,
  mcpError,
  mcpSuccess,
  parseLineList,
  readResponseText,
  tryParseJson,
  type BuiltinToolKind,
} from "../../shared/http.ts";

export type GithubPermissionMode = "readonly" | "modify" | "full";
export type FetchLike = (input: any, init?: any) => Promise<Response>;

export type GithubConfig = {
  enabled: boolean;
  token: string;
  apiUrl: string;
  permissionMode: GithubPermissionMode;
  allowedRepos: string[];
  blockedRepos: string[];
  timeoutSeconds: number;
  allowedTools: string[];
  blockedTools: string[];
};

export const GITHUB_DEFAULTS: GithubConfig = {
  enabled: true,
  token: "",
  apiUrl: "https://api.github.com",
  permissionMode: "modify",
  allowedRepos: [],
  blockedRepos: [],
  timeoutSeconds: 60,
  allowedTools: [],
  blockedTools: [],
};

const PERMISSION_MODES: GithubPermissionMode[] = ["readonly", "modify", "full"];

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function toList(value: unknown): string[] {
  if (Array.isArray(value)) return parseLineList(value.filter((item): item is string => typeof item === "string").join("\n"));
  if (typeof value === "string") return parseLineList(value);
  return [];
}

function normalizeApiUrl(value: unknown): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : GITHUB_DEFAULTS.apiUrl;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) throw new Error("apiUrl 只支持 http/https");
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`apiUrl 不是合法地址：${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("apiUrl 只支持 http/https");
  return withScheme.replace(/\/+$/, "");
}

export function normalizeGithubConfig(raw: any): GithubConfig {
  const input = isRecord(raw) ? raw : {};
  const mode = String(input.permissionMode ?? GITHUB_DEFAULTS.permissionMode).trim().toLowerCase();
  const timeout = Number(input.timeoutSeconds ?? GITHUB_DEFAULTS.timeoutSeconds);
  return {
    enabled: input.enabled === undefined ? GITHUB_DEFAULTS.enabled : input.enabled !== false,
    token: typeof input.token === "string" ? input.token.trim() : "",
    apiUrl: normalizeApiUrl(input.apiUrl ?? input.url),
    permissionMode: (PERMISSION_MODES.includes(mode as GithubPermissionMode) ? mode : GITHUB_DEFAULTS.permissionMode) as GithubPermissionMode,
    allowedRepos: toList(input.allowedRepos ?? input.allowed_repos),
    blockedRepos: toList(input.blockedRepos ?? input.blocked_repos),
    timeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? Math.min(3600, Math.max(1, Math.floor(timeout))) : GITHUB_DEFAULTS.timeoutSeconds,
    allowedTools: toList(input.allowedTools ?? input.allowed_tools),
    blockedTools: toList(input.blockedTools ?? input.blocked_tools),
  };
}

export function publicGithubConfig(config: GithubConfig): Record<string, any> {
  return {
    enabled: config.enabled,
    hasToken: Boolean(config.token),
    apiUrl: config.apiUrl,
    permissionMode: config.permissionMode,
    allowedRepos: [...config.allowedRepos],
    blockedRepos: [...config.blockedRepos],
    timeoutSeconds: config.timeoutSeconds,
    allowedTools: [...config.allowedTools],
    blockedTools: [...config.blockedTools],
  };
}

export function githubModeAllows(mode: GithubPermissionMode, kind: BuiltinToolKind): boolean {
  if (mode === "readonly") return kind === "read";
  if (mode === "modify") return kind !== "destructive";
  return true;
}

export function repoAllowed(config: Pick<GithubConfig, "allowedRepos" | "blockedRepos">, fullName: string): boolean {
  if (config.blockedRepos.some((pattern) => matchesPattern(pattern, fullName))) return false;
  if (config.allowedRepos.length > 0 && !config.allowedRepos.some((pattern) => matchesPattern(pattern, fullName))) return false;
  return true;
}

function policyRestricted(config: Pick<GithubConfig, "allowedRepos" | "blockedRepos">): boolean {
  return config.allowedRepos.length > 0 || config.blockedRepos.length > 0;
}

function enforceRepo(config: Pick<GithubConfig, "allowedRepos" | "blockedRepos">, owner: string, repo: string): void {
  const fullName = `${owner}/${repo}`;
  if (!repoAllowed(config, fullName)) {
    throw new Error(`仓库 ${fullName} 不在允许范围内（请检查 allowedRepos / blockedRepos）`);
  }
}

/* ================================ 参数校验 ================================ */

function optText(args: any, key: string): string | undefined {
  const value = args?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`参数 ${key} 必须是字符串`);
  return value;
}

function reqText(args: any, key: string, allowEmpty = false): string {
  const value = optText(args, key);
  if (value === undefined || (!allowEmpty && !value.trim())) throw new Error(`缺少参数 ${key}`);
  return value;
}

function reqString(args: any, key: string): string {
  return reqText(args, key).trim();
}

function optString(args: any, key: string): string | undefined {
  const value = optText(args, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function reqInt(args: any, key: string, min = 1): number {
  const raw = args?.[key];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^-?\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value)) throw new Error(`参数 ${key} 必须是整数`);
  if (value < min) throw new Error(`参数 ${key} 不能小于 ${min}`);
  return value;
}

function optInt(args: any, key: string, min = 1): number | undefined {
  const raw = args?.[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  return reqInt(args, key, min);
}

function optBool(args: any, key: string): boolean | undefined {
  const raw = args?.[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "boolean") return raw;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`参数 ${key} 必须是布尔值`);
}

function optList(args: any, key: string): string[] | undefined {
  const raw = args?.[key];
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    if (raw.some((item) => typeof item !== "string")) throw new Error(`参数 ${key} 必须是字符串数组`);
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw === "string") return parseLineList(raw);
  throw new Error(`参数 ${key} 必须是字符串数组`);
}

function perPageArg(args: any): number {
  return Math.min(100, Math.max(1, optInt(args, "perPage") ?? 20));
}

function pageArg(args: any): number {
  return Math.min(10_000, Math.max(1, optInt(args, "page") ?? 1));
}

function defined(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function repoArgs(args: any, config: GithubConfig): { owner: string; repo: string } {
  const owner = reqString(args, "owner");
  const repo = reqString(args, "repo");
  enforceRepo(config, owner, repo);
  return { owner, repo };
}

function splitRepoRef(value: string): { owner: string; repo: string } {
  const match = /^\/?([^/\s]+)\/([^/\s]+)$/.exec(value.trim());
  if (!match) throw new Error("repo 参数格式应为 owner/repo");
  return { owner: match[1], repo: match[2] };
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

function encodeContentPath(value: string): string {
  const cleaned = value.replace(/^\/+/, "");
  if (!cleaned) throw new Error("path 不能为空");
  return cleaned.split("/").map(encodeURIComponent).join("/");
}

function withQuery(path: string, params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

function repoBase(owner: string, repo: string): string {
  return `/repos/${encodeSegment(owner)}/${encodeSegment(repo)}`;
}

/* ================================ GitHub API ================================ */

export class GithubApi {
  #config: GithubConfig;
  #fetch: FetchLike;
  #signal?: AbortSignal;

  constructor(config: GithubConfig, fetchImpl: FetchLike = fetch, signal?: AbortSignal) {
    this.#config = config;
    this.#fetch = fetchImpl;
    this.#signal = signal;
  }

  get signal(): AbortSignal | undefined {
    return this.#signal;
  }

  async request(
    method: string,
    path: string,
    options: { body?: unknown; accept?: string; text?: boolean } = {},
  ): Promise<any> {
    const url = `${this.#config.apiUrl}${path}`;
    const timeoutMs = Math.max(1, this.#config.timeoutSeconds * 1000);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      Accept: options.accept || "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "whalelife-mcp-github",
    };
    if (this.#config.token) headers.Authorization = `Bearer ${this.#config.token}`;
    const init: RequestInit = { method, headers, signal, redirect: "error" };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const fetchImpl = this.#fetch;
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      if (this.#signal?.aborted) throw new Error("已取消");
      if (timeoutSignal.aborted) throw new Error(`GitHub API 请求超时（${this.#config.timeoutSeconds} 秒）`);
      throw new Error(`无法连接 GitHub API：${describeNetworkError(error, timeoutMs, timeoutSignal, this.#signal)}`);
    }
    if (!response.ok) {
      const text = await readResponseText(response, 8192);
      let message = text.trim();
      const parsed = tryParseJson(text);
      if (isRecord(parsed)) {
        const parts: string[] = [];
        if (typeof parsed.message === "string" && parsed.message) parts.push(parsed.message);
        if (Array.isArray(parsed.errors)) {
          for (const item of parsed.errors) {
            if (typeof item === "string") parts.push(item);
            else if (isRecord(item)) {
              const detail = [item.resource, item.field, item.code, item.message]
                .filter((piece): piece is string => typeof piece === "string" && piece !== "")
                .join(" ");
              if (detail) parts.push(detail);
            }
          }
        }
        if (parts.length) message = [...new Set(parts)].join("；");
      }
      if (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
        const reset = Number(response.headers.get("x-ratelimit-reset"));
        if (reset > 0) message = `${message}（GitHub 限流，重置于 ${new Date(reset * 1000).toISOString()}）`;
      }
      if (response.status === 404 && !message) message = "资源不存在或无权访问";
      throw new Error(`GitHub API ${response.status}：${message || "请求失败"}`);
    }
    if (response.status === 204) return null;
    if (options.text) return await response.text();
    const raw = await response.text();
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`GitHub API 返回了非法 JSON（HTTP ${response.status}）`);
    }
  }
}

/* ================================ 响应裁剪 ================================ */

function compactUser(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    login: raw.login,
    id: raw.id,
    name: raw.name ?? null,
    ...(raw.email !== undefined ? { email: raw.email } : {}),
    type: raw.type,
    html_url: raw.html_url,
    avatar_url: raw.avatar_url,
  };
}

function compactRepo(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    full_name: raw.full_name,
    name: raw.name,
    owner: raw.owner?.login,
    description: raw.description ?? null,
    private: raw.private,
    fork: raw.fork,
    archived: raw.archived,
    disabled: raw.disabled,
    html_url: raw.html_url,
    default_branch: raw.default_branch,
    language: raw.language ?? null,
    stargazers_count: raw.stargazers_count,
    forks_count: raw.forks_count,
    open_issues_count: raw.open_issues_count,
    license: raw.license?.spdx_id ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    pushed_at: raw.pushed_at,
  };
}

function compactLabel(raw: any): any {
  if (typeof raw === "string") return { name: raw };
  if (!isRecord(raw)) return raw;
  return { name: raw.name, color: raw.color, ...(raw.description ? { description: raw.description } : {}) };
}

function compactIssue(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    number: raw.number,
    title: raw.title,
    state: raw.state,
    state_reason: raw.state_reason ?? null,
    user: raw.user?.login ?? null,
    labels: Array.isArray(raw.labels) ? raw.labels.map(compactLabel) : [],
    assignees: Array.isArray(raw.assignees) ? raw.assignees.map((u: any) => u?.login).filter(Boolean) : [],
    milestone: raw.milestone?.title ?? null,
    comments: raw.comments,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    closed_at: raw.closed_at ?? null,
    html_url: raw.html_url,
    body: raw.body ?? null,
    ...(raw.pull_request ? { is_pull_request: true } : {}),
  };
}

function compactComment(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    user: raw.user?.login ?? null,
    body: raw.body ?? "",
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    html_url: raw.html_url,
  };
}

function compactPull(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    number: raw.number,
    title: raw.title,
    state: raw.state,
    draft: raw.draft === true,
    user: raw.user?.login ?? null,
    head: { ref: raw.head?.ref, sha: raw.head?.sha },
    base: { ref: raw.base?.ref, sha: raw.base?.sha },
    body: raw.body ?? null,
    merged: raw.merged === true,
    mergeable: raw.mergeable ?? null,
    mergeable_state: raw.mergeable_state ?? null,
    comments: raw.comments,
    review_comments: raw.review_comments,
    commits: raw.commits,
    additions: raw.additions,
    deletions: raw.deletions,
    changed_files: raw.changed_files,
    labels: Array.isArray(raw.labels) ? raw.labels.map(compactLabel) : [],
    requested_reviewers: Array.isArray(raw.requested_reviewers)
      ? raw.requested_reviewers.map((u: any) => u?.login).filter(Boolean)
      : [],
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    merged_at: raw.merged_at ?? null,
    html_url: raw.html_url,
  };
}

function compactReview(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    user: raw.user?.login ?? null,
    state: raw.state,
    body: raw.body ?? "",
    submitted_at: raw.submitted_at,
    html_url: raw.html_url,
  };
}

function compactBranch(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    name: raw.name,
    protected: raw.protected === true,
    commit: { sha: raw.commit?.sha },
  };
}

function compactCommitListItem(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  const commit = isRecord(raw.commit) ? raw.commit : {};
  return {
    sha: raw.sha,
    message: commit.message,
    author: commit.author
      ? { name: commit.author.name, email: commit.author.email, date: commit.author.date }
      : null,
    committer: commit.committer
      ? { name: commit.committer.name, email: commit.committer.email, date: commit.committer.date }
      : null,
    html_url: raw.html_url,
    parents: Array.isArray(raw.parents) ? raw.parents.map((p: any) => p?.sha).filter(Boolean) : [],
  };
}

function compactCommitFile(raw: any): any {
  if (!isRecord(raw)) return raw;
  return {
    filename: raw.filename,
    status: raw.status,
    additions: raw.additions,
    deletions: raw.deletions,
    changes: raw.changes,
    ...(typeof raw.patch === "string" ? { patch: raw.patch.length > 4000 ? `${raw.patch.slice(0, 4000)}\n…（patch 已截断）` : raw.patch } : {}),
  };
}

function compactCommitDetail(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  const item = compactCommitListItem(raw) ?? {};
  return {
    ...item,
    stats: raw.stats,
    files: Array.isArray(raw.files) ? raw.files.map(compactCommitFile) : [],
  };
}

function compactWorkflowRun(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    name: raw.name,
    display_title: raw.display_title,
    run_number: raw.run_number,
    event: raw.event,
    status: raw.status,
    conclusion: raw.conclusion ?? null,
    head_branch: raw.head_branch,
    head_sha: raw.head_sha,
    html_url: raw.html_url,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    run_started_at: raw.run_started_at,
    actor: raw.actor?.login ?? null,
  };
}

function compactRelease(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    tag_name: raw.tag_name,
    name: raw.name,
    draft: raw.draft,
    prerelease: raw.prerelease,
    html_url: raw.html_url,
    created_at: raw.created_at,
    published_at: raw.published_at,
    body: raw.body ?? null,
    assets: Array.isArray(raw.assets)
      ? raw.assets.map((asset: any) => ({
          name: asset.name,
          size: asset.size,
          download_count: asset.download_count,
          browser_download_url: asset.browser_download_url,
        }))
      : [],
  };
}

function looksBinary(buffer: Buffer): boolean {
  const length = Math.min(buffer.length, 8000);
  let control = 0;
  for (let index = 0; index < length; index += 1) {
    const byte = buffer[index];
    if (byte === 0) return true;
    if (byte < 7 || (byte > 13 && byte < 32)) control += 1;
  }
  return length > 0 && control / length > 0.1;
}

function decodeGithubContents(raw: any): any {
  if (Array.isArray(raw)) {
    return raw.map((item: any) =>
      isRecord(item)
        ? {
            name: item.name,
            path: item.path,
            type: item.type,
            size: item.size,
            sha: item.sha,
            html_url: item.html_url,
            download_url: item.download_url,
          }
        : item,
    );
  }
  if (!isRecord(raw)) return raw;
  const base: Record<string, any> = {
    type: raw.type,
    name: raw.name,
    path: raw.path,
    sha: raw.sha,
    size: raw.size,
    html_url: raw.html_url,
    download_url: raw.download_url,
  };
  if (raw.type !== "file") {
    return { ...base, note: "非普通文件（目录/子模块/符号链接），未内联内容" };
  }
  const size = Number(raw.size ?? 0);
  if (size > 1_000_000) return { ...base, note: `文件过大（${size} 字节），未内联内容` };
  if (raw.encoding !== "base64" || typeof raw.content !== "string") {
    return { ...base, note: "GitHub 未返回内联内容（可能文件过大或为二进制）" };
  }
  const bytes = Buffer.from(raw.content.replace(/\s+/g, ""), "base64");
  if (looksBinary(bytes)) return { ...base, encoding: "binary", note: "二进制文件，未内联内容" };
  return { ...base, encoding: "utf-8", content: bytes.toString("utf8") };
}

/* ================================ 工具定义 ================================ */

type ToolContext = {
  config: GithubConfig;
  api: GithubApi;
  fetch: FetchLike;
  signal?: AbortSignal;
};

export type GithubToolSpec = {
  name: string;
  title: string;
  description: string;
  kind: BuiltinToolKind;
  inputSchema: Record<string, any>;
  handler(args: any, context: ToolContext): Promise<any>;
};

const OWNER = { type: "string", description: "仓库所有者（用户或组织）" };
const REPO = { type: "string", description: "仓库名（不含 owner）" };
const PER_PAGE = { type: "integer", minimum: 1, maximum: 100, description: "每页数量（默认 20，最多 100）" };
const PAGE = { type: "integer", minimum: 1, description: "页码（默认 1）" };
const ISSUE_NUMBER = { type: "integer", minimum: 1, description: "Issue 编号" };
const PULL_NUMBER = { type: "integer", minimum: 1, description: "Pull Request 编号" };

const GITHUB_TOOLS: GithubToolSpec[] = [
  {
    name: "get_me",
    title: "获取当前 GitHub 用户",
    description: "返回当前 Token 对应的 GitHub 用户信息。",
    kind: "read",
    inputSchema: { type: "object", properties: {} },
    handler: async (_args, { api }) => compactUser(await api.request("GET", "/user")),
  },
  {
    name: "search_repositories",
    title: "搜索仓库",
    description: "用 GitHub 搜索语法查找仓库（如 'language:typescript stars:>100'）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "GitHub 仓库搜索查询" }, perPage: PER_PAGE, page: PAGE },
      required: ["query"],
    },
    handler: async (args, { api, config }) => {
      const query = reqString(args, "query");
      const perPage = perPageArg(args);
      const page = pageArg(args);
      const data = await api.request("GET", withQuery("/search/repositories", { q: query, per_page: perPage, page }));
      const items = Array.isArray(data?.items) ? data.items : [];
      const filtered = policyRestricted(config)
        ? items.filter((item: any) => typeof item?.full_name === "string" && repoAllowed(config, item.full_name))
        : items;
      return {
        total_count: data?.total_count ?? items.length,
        returned: filtered.length,
        ...(policyRestricted(config) ? { filtered_by_policy: true } : {}),
        items: filtered.map(compactRepo),
      };
    },
  },
  {
    name: "get_repository",
    title: "获取仓库信息",
    description: "读取单个仓库的基本信息（默认分支、可见性、统计等）。",
    kind: "read",
    inputSchema: { type: "object", properties: { owner: OWNER, repo: REPO }, required: ["owner", "repo"] },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      return compactRepo(await api.request("GET", repoBase(owner, repo)));
    },
  },
  {
    name: "list_issues",
    title: "列出仓库 Issues",
    description: "列出仓库的 Issue（不包含 Pull Request），可按状态、标签、创建者过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        state: { type: "string", enum: ["open", "closed", "all"], description: "状态，默认 open" },
        labels: { type: "string", description: "逗号分隔的标签名" },
        creator: { type: "string", description: "创建者用户名" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["owner", "repo"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const data = await api.request(
        "GET",
        withQuery(`${repoBase(owner, repo)}/issues`, {
          state: optString(args, "state") ?? "open",
          labels: optString(args, "labels"),
          creator: optString(args, "creator"),
          per_page: perPageArg(args),
          page: pageArg(args),
        }),
      );
      const items = Array.isArray(data) ? data : [];
      return items.filter((item: any) => !item?.pull_request).map(compactIssue);
    },
  },
  {
    name: "search_issues",
    title: "搜索 Issues / PR",
    description: "用 GitHub 搜索语法搜索 Issue 与 Pull Request（is:issue / is:pr 等）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索查询，例如 'is:issue is:open crash'" },
        repo: { type: "string", description: "可选，限定到 owner/repo；配置了仓库白名单/黑名单时必填" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["query"],
    },
    handler: async (args, { api, config }) => {
      let query = reqString(args, "query");
      const repoRef = optString(args, "repo");
      if (policyRestricted(config)) {
        if (!repoRef) throw new Error("配置了 allowedRepos / blockedRepos 时必须用 repo 参数指定 owner/repo");
        if (/(^|\s)repo:/i.test(query)) throw new Error("配置了仓库白名单/黑名单时 query 不能包含 repo: 限定符，请改用 repo 参数");
        const { owner, repo } = splitRepoRef(repoRef);
        enforceRepo(config, owner, repo);
        query = `${query} repo:${owner}/${repo}`;
      } else if (repoRef) {
        const { owner, repo } = splitRepoRef(repoRef);
        query = `${query} repo:${owner}/${repo}`;
      }
      const data = await api.request(
        "GET",
        withQuery("/search/issues", { q: query, per_page: perPageArg(args), page: pageArg(args) }),
      );
      const items = Array.isArray(data?.items) ? data.items : [];
      return {
        total_count: data?.total_count ?? items.length,
        returned: items.length,
        items: items.map(compactIssue),
      };
    },
  },
  {
    name: "get_issue",
    title: "获取 Issue 详情",
    description: "读取单个 Issue 的详情；include_comments=true 时附带最新评论。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE_NUMBER,
        include_comments: { type: "boolean", description: "是否附带评论（最多 50 条）" },
      },
      required: ["owner", "repo", "issueNumber"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const issueNumber = reqInt(args, "issueNumber");
      const base = repoBase(owner, repo);
      const issue = compactIssue(await api.request("GET", `${base}/issues/${issueNumber}`));
      if (optBool(args, "include_comments") === true) {
        const comments = await api.request("GET", withQuery(`${base}/issues/${issueNumber}/comments`, { per_page: 50, page: 1 }));
        return { issue, comments: (Array.isArray(comments) ? comments : []).map(compactComment) };
      }
      return { issue };
    },
  },
  {
    name: "list_pull_requests",
    title: "列出 Pull Requests",
    description: "列出仓库的 Pull Request，可按状态、head、base 过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        state: { type: "string", enum: ["open", "closed", "all"], description: "状态，默认 open" },
        head: { type: "string", description: "owner:branch 或 branch" },
        base: { type: "string", description: "目标分支名" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["owner", "repo"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const data = await api.request(
        "GET",
        withQuery(`${repoBase(owner, repo)}/pulls`, {
          state: optString(args, "state") ?? "open",
          head: optString(args, "head"),
          base: optString(args, "base"),
          per_page: perPageArg(args),
          page: pageArg(args),
        }),
      );
      return (Array.isArray(data) ? data : []).map(compactPull);
    },
  },
  {
    name: "get_pull_request",
    title: "获取 Pull Request 详情",
    description: "读取单个 PR 的详情；可选附带改动文件列表与 patch（include_files=true）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        pullNumber: PULL_NUMBER,
        include_files: { type: "boolean", description: "是否附带改动文件列表（含 patch）" },
      },
      required: ["owner", "repo", "pullNumber"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const pullNumber = reqInt(args, "pullNumber");
      const base = repoBase(owner, repo);
      const pull = compactPull(await api.request("GET", `${base}/pulls/${pullNumber}`)) ?? {};
      if (optBool(args, "include_files") === true) {
        const files = await api.request("GET", withQuery(`${base}/pulls/${pullNumber}/files`, { per_page: 100, page: 1 }));
        return { ...pull, files: (Array.isArray(files) ? files : []).map(compactCommitFile) };
      }
      return pull;
    },
  },
  {
    name: "get_pull_request_diff",
    title: "获取 Pull Request diff",
    description: "以 unified diff 文本返回 Pull Request 的完整改动。",
    kind: "read",
    inputSchema: { type: "object", properties: { owner: OWNER, repo: REPO, pullNumber: PULL_NUMBER }, required: ["owner", "repo", "pullNumber"] },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const pullNumber = reqInt(args, "pullNumber");
      const diff = await api.request("GET", `${repoBase(owner, repo)}/pulls/${pullNumber}`, {
        accept: "application/vnd.github.v3.diff",
        text: true,
      });
      return typeof diff === "string" && diff.trim() ? diff : "(diff 为空)";
    },
  },
  {
    name: "list_branches",
    title: "列出分支",
    description: "列出仓库的分支。",
    kind: "read",
    inputSchema: { type: "object", properties: { owner: OWNER, repo: REPO, perPage: PER_PAGE, page: PAGE }, required: ["owner", "repo"] },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const data = await api.request(
        "GET",
        withQuery(`${repoBase(owner, repo)}/branches`, { per_page: perPageArg(args), page: pageArg(args) }),
      );
      return (Array.isArray(data) ? data : []).map(compactBranch);
    },
  },
  {
    name: "list_commits",
    title: "列出提交",
    description: "列出仓库提交记录，可按分支/提交、路径过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        sha: { type: "string", description: "分支名、标签或提交 SHA（可选）" },
        path: { type: "string", description: "只列该文件/目录的提交（可选）" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["owner", "repo"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const data = await api.request(
        "GET",
        withQuery(`${repoBase(owner, repo)}/commits`, {
          sha: optString(args, "sha"),
          path: optString(args, "path"),
          per_page: perPageArg(args),
          page: pageArg(args),
        }),
      );
      return (Array.isArray(data) ? data : []).map(compactCommitListItem);
    },
  },
  {
    name: "get_commit",
    title: "获取提交详情",
    description: "读取单个提交的详情、统计信息和改动文件（含 patch）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: { owner: OWNER, repo: REPO, sha: { type: "string", description: "提交 SHA（也可用分支名）" } },
      required: ["owner", "repo", "sha"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const sha = reqString(args, "sha");
      return compactCommitDetail(await api.request("GET", `${repoBase(owner, repo)}/commits/${encodeSegment(sha)}`));
    },
  },
  {
    name: "get_file_contents",
    title: "读取文件或目录",
    description: "读取仓库中文件的内容（UTF-8 文本内联）或目录列表；可指定 ref（分支/标签/SHA）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        path: { type: "string", description: "文件或目录路径，例如 src/index.ts" },
        ref: { type: "string", description: "分支、标签或提交 SHA（可选）" },
      },
      required: ["owner", "repo", "path"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const path = encodeContentPath(reqString(args, "path"));
      const data = await api.request(
        "GET",
        withQuery(`${repoBase(owner, repo)}/contents/${path}`, { ref: optString(args, "ref") }),
      );
      return decodeGithubContents(data);
    },
  },
  {
    name: "list_workflow_runs",
    title: "列出 Actions 运行记录",
    description: "列出仓库的 GitHub Actions 工作流运行记录（可按 workflow、分支、状态过滤）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        workflow: { type: "string", description: "工作流 ID 或文件名（如 ci.yml），省略为全部" },
        branch: { type: "string", description: "分支名（可选）" },
        status: { type: "string", description: "状态/结论过滤（可选）" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["owner", "repo"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const workflow = optString(args, "workflow");
      const path = workflow
        ? `${repoBase(owner, repo)}/actions/workflows/${encodeSegment(workflow)}/runs`
        : `${repoBase(owner, repo)}/actions/runs`;
      const data = await api.request(
        "GET",
        withQuery(path, {
          branch: optString(args, "branch"),
          status: optString(args, "status"),
          per_page: perPageArg(args),
          page: pageArg(args),
        }),
      );
      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      return { total_count: data?.total_count ?? runs.length, workflow_runs: runs.map(compactWorkflowRun) };
    },
  },
  {
    name: "list_releases",
    title: "列出 Releases",
    description: "列出仓库的 GitHub Releases。",
    kind: "read",
    inputSchema: { type: "object", properties: { owner: OWNER, repo: REPO, perPage: PER_PAGE, page: PAGE }, required: ["owner", "repo"] },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const data = await api.request(
        "GET",
        withQuery(`${repoBase(owner, repo)}/releases`, { per_page: perPageArg(args), page: pageArg(args) }),
      );
      return (Array.isArray(data) ? data : []).map(compactRelease);
    },
  },
  {
    name: "create_issue",
    title: "新建 Issue",
    description: "在仓库中新建一个 Issue。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        title: { type: "string", description: "Issue 标题" },
        body: { type: "string", description: "Issue 正文（Markdown）" },
        labels: { type: "array", items: { type: "string" }, description: "标签名列表" },
        assignees: { type: "array", items: { type: "string" }, description: "指派用户名列表" },
      },
      required: ["owner", "repo", "title"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const body = defined({
        title: reqString(args, "title"),
        body: optText(args, "body"),
        labels: optList(args, "labels"),
        assignees: optList(args, "assignees"),
      });
      return compactIssue(await api.request("POST", `${repoBase(owner, repo)}/issues`, { body }));
    },
  },
  {
    name: "update_issue",
    title: "更新 Issue",
    description: "修改 Issue 的标题、正文、状态、标签或指派对象。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE_NUMBER,
        title: { type: "string", description: "新标题" },
        body: { type: "string", description: "新正文" },
        state: { type: "string", enum: ["open", "closed"], description: "新状态" },
        state_reason: { type: "string", enum: ["completed", "not_planned", "reopened"], description: "关闭/重开原因" },
        labels: { type: "array", items: { type: "string" }, description: "标签名列表（整体替换）" },
        assignees: { type: "array", items: { type: "string" }, description: "指派用户名列表（整体替换）" },
      },
      required: ["owner", "repo", "issueNumber"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const issueNumber = reqInt(args, "issueNumber");
      const body = defined({
        title: optString(args, "title"),
        body: optText(args, "body"),
        state: optString(args, "state"),
        state_reason: optString(args, "state_reason"),
        labels: optList(args, "labels"),
        assignees: optList(args, "assignees"),
      });
      if (Object.keys(body).length === 0) throw new Error("没有要更新的字段");
      return compactIssue(await api.request("PATCH", `${repoBase(owner, repo)}/issues/${issueNumber}`, { body }));
    },
  },
  {
    name: "create_issue_comment",
    title: "评论 Issue",
    description: "在 Issue 或 Pull Request 下发表评论。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: { owner: OWNER, repo: REPO, issueNumber: ISSUE_NUMBER, body: { type: "string", description: "评论正文（Markdown）" } },
      required: ["owner", "repo", "issueNumber", "body"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const issueNumber = reqInt(args, "issueNumber");
      return compactComment(
        await api.request("POST", `${repoBase(owner, repo)}/issues/${issueNumber}/comments`, {
          body: { body: reqText(args, "body") },
        }),
      );
    },
  },
  {
    name: "create_pull_request",
    title: "新建 Pull Request",
    description: "从 head 分支向 base 分支新建 Pull Request。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        title: { type: "string", description: "PR 标题" },
        head: { type: "string", description: "来源分支名（或 owner:branch）" },
        base: { type: "string", description: "目标分支名" },
        body: { type: "string", description: "PR 描述（Markdown）" },
        draft: { type: "boolean", description: "是否创建为草稿" },
      },
      required: ["owner", "repo", "title", "head", "base"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const body = defined({
        title: reqString(args, "title"),
        head: reqString(args, "head"),
        base: reqString(args, "base"),
        body: optText(args, "body"),
        draft: optBool(args, "draft"),
      });
      return compactPull(await api.request("POST", `${repoBase(owner, repo)}/pulls`, { body }));
    },
  },
  {
    name: "update_pull_request",
    title: "更新 Pull Request",
    description: "修改 PR 的标题、描述、状态（open/closed）或目标分支。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        pullNumber: PULL_NUMBER,
        title: { type: "string", description: "新标题" },
        body: { type: "string", description: "新描述" },
        state: { type: "string", enum: ["open", "closed"], description: "新状态" },
        base: { type: "string", description: "新目标分支" },
      },
      required: ["owner", "repo", "pullNumber"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const pullNumber = reqInt(args, "pullNumber");
      const body = defined({
        title: optString(args, "title"),
        body: optText(args, "body"),
        state: optString(args, "state"),
        base: optString(args, "base"),
      });
      if (Object.keys(body).length === 0) throw new Error("没有要更新的字段");
      return compactPull(await api.request("PATCH", `${repoBase(owner, repo)}/pulls/${pullNumber}`, { body }));
    },
  },
  {
    name: "merge_pull_request",
    title: "合并 Pull Request",
    description: "合并一个可合并的 Pull Request（merge / squash / rebase）。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        pullNumber: PULL_NUMBER,
        commit_title: { type: "string", description: "合并提交标题（可选）" },
        commit_message: { type: "string", description: "合并提交说明（可选）" },
        merge_method: { type: "string", enum: ["merge", "squash", "rebase"], description: "合并方式，默认 merge" },
        sha: { type: "string", description: "要求 head 提交等于该 SHA 才合并（可选）" },
      },
      required: ["owner", "repo", "pullNumber"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const pullNumber = reqInt(args, "pullNumber");
      const method = optString(args, "merge_method") ?? "merge";
      if (!["merge", "squash", "rebase"].includes(method)) throw new Error("merge_method 只能是 merge / squash / rebase");
      const body = defined({
        commit_title: optString(args, "commit_title"),
        commit_message: optText(args, "commit_message"),
        merge_method: method,
        sha: optString(args, "sha"),
      });
      const data = await api.request("PUT", `${repoBase(owner, repo)}/pulls/${pullNumber}/merge`, { body });
      if (!data?.merged) throw new Error(`未合并：${data?.message || "GitHub 拒绝合并该 Pull Request"}`);
      return { merged: true, sha: data.sha, message: data.message };
    },
  },
  {
    name: "create_pull_request_review",
    title: "评审 Pull Request",
    description: "对 PR 提交评审（APPROVE / REQUEST_CHANGES / COMMENT）。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        pullNumber: PULL_NUMBER,
        body: { type: "string", description: "评审说明（Markdown）" },
        event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"], description: "评审动作，默认 COMMENT" },
      },
      required: ["owner", "repo", "pullNumber"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const pullNumber = reqInt(args, "pullNumber");
      const body = optText(args, "body");
      const event = (optString(args, "event") ?? "COMMENT").toUpperCase();
      if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(event)) {
        throw new Error("event 只能是 APPROVE / REQUEST_CHANGES / COMMENT");
      }
      if (!body && event !== "APPROVE") throw new Error("提交 COMMENT 或 REQUEST_CHANGES 评审需要 body");
      const payload = defined({ body, event });
      return compactReview(
        await api.request("POST", `${repoBase(owner, repo)}/pulls/${pullNumber}/reviews`, { body: payload }),
      );
    },
  },
  {
    name: "create_or_update_file",
    title: "创建或更新文件",
    description: "在指定分支创建或更新一个文本文件（自动 base64 编码）。更新已有文件时必须提供其 blob sha（可由 get_file_contents 获得）。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        path: { type: "string", description: "仓库内文件路径，例如 docs/a.md" },
        content: { type: "string", description: "文件文本内容（UTF-8）" },
        message: { type: "string", description: "提交说明" },
        branch: { type: "string", description: "目标分支名" },
        sha: { type: "string", description: "更新已有文件时的 blob sha" },
      },
      required: ["owner", "repo", "path", "content", "message", "branch"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const path = encodeContentPath(reqString(args, "path"));
      const body = defined({
        message: reqString(args, "message"),
        content: Buffer.from(reqText(args, "content", true), "utf8").toString("base64"),
        branch: reqString(args, "branch"),
        sha: optString(args, "sha"),
      });
      const data = await api.request("PUT", `${repoBase(owner, repo)}/contents/${path}`, { body });
      return {
        content: { path: data?.content?.path, sha: data?.content?.sha, html_url: data?.content?.html_url },
        commit: { sha: data?.commit?.sha, html_url: data?.commit?.html_url, message: data?.commit?.message },
      };
    },
  },
  {
    name: "create_branch",
    title: "创建分支",
    description: "从已有分支、标签或提交创建新分支。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        branch: { type: "string", description: "新分支名（不含 refs/heads/）" },
        fromRef: { type: "string", description: "起点：分支名、标签名或提交 SHA" },
      },
      required: ["owner", "repo", "branch", "fromRef"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const branch = reqString(args, "branch").replace(/^refs\/heads\//, "");
      if (!branch) throw new Error("branch 不能为空");
      const fromRef = reqString(args, "fromRef");
      const base = repoBase(owner, repo);
      const cleaned = fromRef.replace(/^refs\//, "");
      const refPath = cleaned.startsWith("heads/") || cleaned.startsWith("tags/") ? cleaned : `heads/${cleaned}`;
      let sha = "";
      try {
        const ref = await api.request("GET", `${base}/git/ref/${refPath.split("/").map(encodeSegment).join("/")}`);
        if (typeof ref?.object?.sha === "string") sha = ref.object.sha;
      } catch (error) {
        if (!/GitHub API 404/.test(errorMessage(error))) throw error;
      }
      if (!sha) {
        const commit = await api.request("GET", `${base}/commits/${encodeSegment(fromRef)}`);
        if (typeof commit?.sha === "string") sha = commit.sha;
      }
      if (!sha) throw new Error(`无法解析起点引用：${fromRef}`);
      const data = await api.request("POST", `${base}/git/refs`, {
        body: { ref: `refs/heads/${branch}`, sha },
      });
      return { ref: data?.ref, sha: data?.object?.sha };
    },
  },
  {
    name: "delete_file",
    title: "删除文件",
    description: "删除分支上的一个文件（破坏性操作；需要在 get_file_contents 获取 blob sha）。",
    kind: "destructive",
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        path: { type: "string", description: "仓库内文件路径" },
        message: { type: "string", description: "提交说明" },
        branch: { type: "string", description: "目标分支名" },
        sha: { type: "string", description: "待删除文件的 blob sha" },
      },
      required: ["owner", "repo", "path", "message", "branch", "sha"],
    },
    handler: async (args, { api, config }) => {
      const { owner, repo } = repoArgs(args, config);
      const path = encodeContentPath(reqString(args, "path"));
      const data = await api.request("DELETE", `${repoBase(owner, repo)}/contents/${path}`, {
        body: {
          message: reqString(args, "message"),
          branch: reqString(args, "branch"),
          sha: reqString(args, "sha"),
        },
      });
      return {
        commit: { sha: data?.commit?.sha, html_url: data?.commit?.html_url, message: data?.commit?.message },
        content: data?.content ?? null,
      };
    },
  },
];

export function githubToolSpecs(): GithubToolSpec[] {
  return GITHUB_TOOLS;
}

export class GithubServer implements BuiltinMcpServer {
  readonly info = {
    id: "github",
    name: "GitHub",
    description: "内置 GitHub MCP 服务器（REST API）：仓库、Issue、PR、分支、提交、文件、Actions 与 Releases。",
    version: "0.1.0",
  };
  #getConfig: () => GithubConfig;
  #getSecretError?: () => string | undefined;
  #fetch: FetchLike;

  constructor(options: { getConfig: () => GithubConfig; fetch?: FetchLike; getSecretError?: () => string | undefined }) {
    this.#getConfig = options.getConfig;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#getSecretError = options.getSecretError;
  }

  async status(): Promise<BuiltinServerStatus> {
    const config = this.#getConfig();
    if (!config.enabled) return { enabled: false, configured: false, detail: "子插件已停用" };
    if (!config.token) {
      const secretError = this.#getSecretError?.();
      if (secretError) {
        return {
          enabled: true,
          configured: false,
          detail: "已保存的 GitHub Token 无法解密，请重新填写并保存",
          error: secretError,
        };
      }
      return { enabled: true, configured: false, detail: "尚未填写 GitHub Token；填写并保存后才会向 WhaleLife 暴露工具" };
    }
    return {
      enabled: true,
      configured: true,
      detail: `${config.permissionMode} · ${config.apiUrl} · 超时 ${config.timeoutSeconds}s`,
    };
  }

  describe(config: GithubConfig = this.#getConfig()): BuiltinToolInfo[] {
    return githubToolSpecs().map((spec) => {
      let reason: string | undefined;
      if (!config.enabled) reason = "子插件已停用";
      else if (!config.token) reason = this.#getSecretError?.() ? "Token 无法解密，请重新填写" : "尚未配置 Token";
      else if (!githubModeAllows(config.permissionMode, spec.kind)) reason = `权限模式 ${config.permissionMode} 不允许`;
      else if (!isToolListed(config.allowedTools, config.blockedTools, spec.name)) reason = "被工具清单过滤";
      return {
        name: spec.name,
        kind: spec.kind,
        description: spec.description,
        available: !reason,
        ...(reason ? { reason } : {}),
      };
    });
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const config = this.#getConfig();
    if (!config.enabled || !config.token) return [];
    const specs = githubToolSpecs();
    const definitions: McpToolDefinition[] = [];
    for (const spec of specs) {
      if (!githubModeAllows(config.permissionMode, spec.kind)) continue;
      if (!isToolListed(config.allowedTools, config.blockedTools, spec.name)) continue;
      definitions.push({
        name: spec.name,
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: mcpAnnotations(spec.kind, spec.title),
      });
    }
    return definitions;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpCallResult> {
    try {
      const config = this.#getConfig();
      if (!config.enabled) return mcpError("GitHub 内置 MCP 服务器已停用");
      if (!config.token) {
        return mcpError(
          this.#getSecretError?.()
            ? "已保存的 GitHub Token 无法解密，请先在 GitHub 子插件页重新填写并保存"
            : "尚未配置 GitHub Token，请先在 GitHub 子插件页填写并保存",
        );
      }
      const spec = githubToolSpecs().find((item) => item.name === name);
      if (!spec) return mcpError(`未知的 GitHub MCP 工具：${name}`);
      if (!githubModeAllows(config.permissionMode, spec.kind)) {
        return mcpError(`当前权限模式 ${config.permissionMode} 不允许调用 ${name}（${spec.kind}）`);
      }
      if (!isToolListed(config.allowedTools, config.blockedTools, name)) {
        return mcpError(`工具 ${name} 已被 allowedTools / blockedTools 过滤`);
      }
      const api = new GithubApi(config, this.#fetch, options?.signal);
      const result = await spec.handler(isRecord(args) ? args : {}, {
        config,
        api,
        fetch: this.#fetch,
        signal: options?.signal,
      });
      return mcpSuccess(result);
    } catch (error) {
      return mcpError(errorMessage(error));
    }
  }

  async testConnection(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }> {
    const config = this.#getConfig();
    if (!config.enabled) return { ok: false, error: "子插件已停用" };
    if (!config.token) return { ok: false, error: "请先填写并保存 GitHub Token" };
    try {
      const api = new GithubApi(config, this.#fetch, signal);
      const user = await api.request("GET", "/user");
      const login = typeof user?.login === "string" ? user.login : "未知用户";
      return {
        ok: true,
        detail: `已认证为 ${login}${user?.name ? `（${user.name}）` : ""} · ${config.apiUrl}`,
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }
}
