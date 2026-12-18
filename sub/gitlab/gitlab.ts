/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置 GitLab MCP 服务器：直接调用 GitLab REST API v4（gitlab.com 或自建实例），
 * 工具划分参考社区流行的 zereight/gitlab-mcp 与 GitLab 官方 MCP 的常见做法，
 * 并采用成熟的权限模式（readonly / modify / full）、项目白名单与工具过滤。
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

export type GitlabPermissionMode = "readonly" | "modify" | "full";
export type FetchLike = (input: any, init?: any) => Promise<Response>;

export type GitlabConfig = {
  enabled: boolean;
  token: string;
  gitlabUrl: string;
  permissionMode: GitlabPermissionMode;
  allowedProjects: string[];
  blockedProjects: string[];
  timeoutSeconds: number;
  allowedTools: string[];
  blockedTools: string[];
};

export const GITLAB_DEFAULTS: GitlabConfig = {
  enabled: true,
  token: "",
  gitlabUrl: "https://gitlab.com",
  permissionMode: "modify",
  allowedProjects: [],
  blockedProjects: [],
  timeoutSeconds: 60,
  allowedTools: [],
  blockedTools: [],
};

const PERMISSION_MODES: GitlabPermissionMode[] = ["readonly", "modify", "full"];

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function toList(value: unknown): string[] {
  if (Array.isArray(value)) return parseLineList(value.filter((item): item is string => typeof item === "string").join("\n"));
  if (typeof value === "string") return parseLineList(value);
  return [];
}

export function normalizeGitlabUrl(value: unknown): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : GITLAB_DEFAULTS.gitlabUrl;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) throw new Error("gitlabUrl 只支持 http/https");
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`gitlabUrl 不是合法地址：${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("gitlabUrl 只支持 http/https");
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/api\/v4$/i, "");
  return `${url.origin}${path}`;
}

export function gitlabApiBase(config: Pick<GitlabConfig, "gitlabUrl">): string {
  return `${config.gitlabUrl}/api/v4`;
}

export function normalizeGitlabConfig(raw: any): GitlabConfig {
  const input = isRecord(raw) ? raw : {};
  const mode = String(input.permissionMode ?? GITLAB_DEFAULTS.permissionMode).trim().toLowerCase();
  const timeout = Number(input.timeoutSeconds ?? GITLAB_DEFAULTS.timeoutSeconds);
  return {
    enabled: input.enabled === undefined ? GITLAB_DEFAULTS.enabled : input.enabled !== false,
    token: typeof input.token === "string" ? input.token.trim() : "",
    gitlabUrl: normalizeGitlabUrl(input.gitlabUrl ?? input.url),
    permissionMode: (PERMISSION_MODES.includes(mode as GitlabPermissionMode) ? mode : GITLAB_DEFAULTS.permissionMode) as GitlabPermissionMode,
    allowedProjects: toList(input.allowedProjects ?? input.allowed_projects),
    blockedProjects: toList(input.blockedProjects ?? input.blocked_projects),
    timeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? Math.min(3600, Math.max(1, Math.floor(timeout))) : GITLAB_DEFAULTS.timeoutSeconds,
    allowedTools: toList(input.allowedTools ?? input.allowed_tools),
    blockedTools: toList(input.blockedTools ?? input.blocked_tools),
  };
}

export function publicGitlabConfig(config: GitlabConfig): Record<string, any> {
  return {
    enabled: config.enabled,
    hasToken: Boolean(config.token),
    gitlabUrl: config.gitlabUrl,
    permissionMode: config.permissionMode,
    allowedProjects: [...config.allowedProjects],
    blockedProjects: [...config.blockedProjects],
    timeoutSeconds: config.timeoutSeconds,
    allowedTools: [...config.allowedTools],
    blockedTools: [...config.blockedTools],
  };
}

export function gitlabModeAllows(mode: GitlabPermissionMode, kind: BuiltinToolKind): boolean {
  if (mode === "readonly") return kind === "read";
  if (mode === "modify") return kind !== "destructive";
  return true;
}

export function normalizeProjectId(raw: string): string {
  let value = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!value) return "";
  if (/^\d+$/.test(value)) return value;
  if (/%2f/i.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch {
      /* 保留原值 */
    }
  }
  return value.replace(/^\/+|\/+$/g, "");
}

export function projectAllowed(config: Pick<GitlabConfig, "allowedProjects" | "blockedProjects">, projectRef: string): boolean {
  const candidate = normalizeProjectId(projectRef).toLowerCase();
  const matches = (pattern: string): boolean => {
    const trimmed = pattern.trim();
    if (!trimmed) return false;
    if (/^\d+$/.test(trimmed)) return trimmed === candidate;
    return matchesPattern(trimmed.replace(/^\/+|\/+$/g, ""), candidate);
  };
  if (config.blockedProjects.some(matches)) return false;
  if (config.allowedProjects.length > 0 && !config.allowedProjects.some(matches)) return false;
  return true;
}

function policyRestricted(config: Pick<GitlabConfig, "allowedProjects" | "blockedProjects">): boolean {
  return config.allowedProjects.length > 0 || config.blockedProjects.length > 0;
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

/** 命名空间参数：同时接受整数字符串、数字和路径字符串。 */
function optIdentifier(args: any, key: string): string | undefined {
  const raw = args?.[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) throw new Error(`参数 ${key} 必须是合法的整数 ID 或字符串路径`);
    return String(raw);
  }
  if (typeof raw !== "string") throw new Error(`参数 ${key} 必须是字符串或整数`);
  const trimmed = raw.trim();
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
    if (raw.some((item) => typeof item !== "string" && typeof item !== "number")) {
      throw new Error(`参数 ${key} 必须是字符串或数字数组`);
    }
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw === "string") return parseLineList(raw);
  throw new Error(`参数 ${key} 必须是数组`);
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

function normalizeState(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const lower = value.toLowerCase();
  if (lower === "open") return "opened";
  return lower;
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

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

function encodeFilePath(value: string): string {
  const cleaned = value.replace(/^\/+/, "");
  if (!cleaned) throw new Error("filePath 不能为空");
  return encodeURIComponent(cleaned);
}

/* ================================ GitLab API ================================ */

export class GitlabApi {
  #config: GitlabConfig;
  #fetch: FetchLike;
  #signal?: AbortSignal;

  constructor(config: GitlabConfig, fetchImpl: FetchLike = fetch, signal?: AbortSignal) {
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
    options: {
      body?: unknown;
      query?: Record<string, unknown>;
      text?: boolean;
      accept?: string;
    } = {},
  ): Promise<any> {
    const fullPath = options.query ? withQuery(path, options.query) : path;
    const url = `${gitlabApiBase(this.#config)}${fullPath}`;
    const timeoutMs = Math.max(1, this.#config.timeoutSeconds * 1000);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      "PRIVATE-TOKEN": this.#config.token,
      Accept: options.accept || "application/json",
      "User-Agent": "whalelife-mcp-gitlab",
    };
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
      if (timeoutSignal.aborted) throw new Error(`GitLab API 请求超时（${this.#config.timeoutSeconds} 秒）`);
      throw new Error(`无法连接 GitLab API：${describeNetworkError(error, timeoutMs, timeoutSignal, this.#signal)}`);
    }
    if (!response.ok) {
      const text = await readResponseText(response, 8192);
      let message = text.trim();
      const parsed = tryParseJson(text);
      if (isRecord(parsed)) {
        const detail = parsed.message ?? parsed.error_description ?? parsed.error;
        if (typeof detail === "string" && detail) message = detail;
        else if (detail !== undefined && detail !== null) message = JSON.stringify(detail);
        if (typeof parsed.error === "string" && typeof detail === "string" && parsed.error !== detail) {
          message = `${parsed.error}: ${detail}`;
        }
      }
      throw new Error(`GitLab API ${response.status}：${message || "请求失败"}`);
    }
    if (response.status === 204) return null;
    if (options.text) return await response.text();
    const raw = await response.text();
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`GitLab API 返回了非法 JSON（HTTP ${response.status}）`);
    }
  }
}

/* ================================ 响应裁剪 ================================ */

function compactUser(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    username: raw.username,
    name: raw.name,
    ...(raw.email !== undefined ? { email: raw.email } : {}),
    avatar_url: raw.avatar_url,
    web_url: raw.web_url,
    ...(raw.is_admin !== undefined ? { is_admin: raw.is_admin } : {}),
  };
}

function compactProject(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    name: raw.name,
    path: raw.path,
    path_with_namespace: raw.path_with_namespace,
    name_with_namespace: raw.name_with_namespace,
    description: raw.description ?? null,
    default_branch: raw.default_branch ?? null,
    web_url: raw.web_url,
    http_url_to_repo: raw.http_url_to_repo,
    ssh_url_to_repo: raw.ssh_url_to_repo,
    visibility: raw.visibility,
    archived: raw.archived,
    empty_repo: raw.empty_repo,
    star_count: raw.star_count,
    forks_count: raw.forks_count,
    open_issues_count: raw.open_issues_count,
    created_at: raw.created_at,
    last_activity_at: raw.last_activity_at,
  };
}

function compactIssue(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    iid: raw.iid,
    project_id: raw.project_id,
    title: raw.title,
    state: raw.state,
    description: raw.description ?? null,
    labels: Array.isArray(raw.labels) ? raw.labels : [],
    author: raw.author?.username ?? null,
    assignees: Array.isArray(raw.assignees) ? raw.assignees.map((u: any) => u?.username).filter(Boolean) : [],
    milestone: raw.milestone?.title ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    closed_at: raw.closed_at ?? null,
    due_date: raw.due_date ?? null,
    web_url: raw.web_url,
    user_notes_count: raw.user_notes_count,
    upvotes: raw.upvotes,
    downvotes: raw.downvotes,
    confidential: raw.confidential,
  };
}

function compactNote(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    author: raw.author?.username ?? null,
    body: raw.body ?? "",
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    system: raw.system === true,
    noteable_type: raw.noteable_type,
    noteable_iid: raw.noteable_iid,
  };
}

function compactMergeRequest(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    iid: raw.iid,
    project_id: raw.project_id,
    title: raw.title,
    state: raw.state,
    description: raw.description ?? null,
    draft: raw.draft === true || raw.work_in_progress === true,
    source_branch: raw.source_branch,
    target_branch: raw.target_branch,
    author: raw.author?.username ?? null,
    assignees: Array.isArray(raw.assignees) ? raw.assignees.map((u: any) => u?.username).filter(Boolean) : [],
    reviewers: Array.isArray(raw.reviewers) ? raw.reviewers.map((u: any) => u?.username).filter(Boolean) : [],
    labels: Array.isArray(raw.labels) ? raw.labels : [],
    milestone: raw.milestone?.title ?? null,
    merge_status: raw.merge_status,
    detailed_merge_status: raw.detailed_merge_status,
    has_conflicts: raw.has_conflicts,
    blocking_discussions_resolved: raw.blocking_discussions_resolved,
    sha: raw.sha,
    merge_commit_sha: raw.merge_commit_sha ?? null,
    squash_commit_sha: raw.squash_commit_sha ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    merged_at: raw.merged_at ?? null,
    closed_at: raw.closed_at ?? null,
    web_url: raw.web_url,
    user_notes_count: raw.user_notes_count,
    upvotes: raw.upvotes,
    downvotes: raw.downvotes,
    changes_count: raw.changes_count,
  };
}

function compactChange(change: any): any {
  if (!isRecord(change)) return change;
  const diff = typeof change.diff === "string" && change.diff.length > 8000
    ? `${change.diff.slice(0, 8000)}\n…（diff 已截断）`
    : change.diff;
  return {
    old_path: change.old_path,
    new_path: change.new_path,
    new_file: change.new_file,
    deleted_file: change.deleted_file,
    renamed_file: change.renamed_file,
    ...(diff !== undefined ? { diff } : {}),
  };
}

function compactMergeRequestChanges(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    iid: raw.iid,
    title: raw.title,
    state: raw.state,
    changes_count: raw.changes_count ?? (Array.isArray(raw.changes) ? raw.changes.length : undefined),
    changes: Array.isArray(raw.changes) ? raw.changes.map(compactChange) : [],
  };
}

function compactPipeline(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    iid: raw.iid,
    project_id: raw.project_id,
    status: raw.status,
    ref: raw.ref,
    sha: raw.sha,
    source: raw.source,
    web_url: raw.web_url,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    started_at: raw.started_at ?? null,
    finished_at: raw.finished_at ?? null,
    duration: raw.duration ?? null,
    queued_duration: raw.queued_duration ?? null,
    user: raw.user?.username ?? null,
  };
}

function compactJob(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    name: raw.name,
    stage: raw.stage,
    status: raw.status,
    ref: raw.ref,
    web_url: raw.web_url,
    created_at: raw.created_at,
    started_at: raw.started_at ?? null,
    finished_at: raw.finished_at ?? null,
    duration: raw.duration ?? null,
    queued_duration: raw.queued_duration ?? null,
    runner: raw.runner?.description ?? null,
    tag_list: raw.tag_list,
    failure_reason: raw.failure_reason ?? null,
  };
}

function compactBranch(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  const commit = isRecord(raw.commit) ? raw.commit : {};
  return {
    name: raw.name,
    merged: raw.merged,
    protected: raw.protected,
    default: raw.default,
    can_push: raw.can_push,
    web_url: raw.web_url,
    commit: {
      id: commit.id,
      short_id: commit.short_id,
      title: commit.title,
      created_at: commit.created_at,
      author_name: commit.author_name,
    },
  };
}

function compactCommit(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return {
    id: raw.id,
    short_id: raw.short_id,
    title: raw.title,
    message: raw.message,
    author_name: raw.author_name,
    author_email: raw.author_email,
    authored_date: raw.authored_date,
    committer_name: raw.committer_name,
    committer_email: raw.committer_email,
    committed_date: raw.committed_date,
    web_url: raw.web_url,
    parent_ids: raw.parent_ids,
  };
}

function compactCommitDetail(raw: any, diffs?: any[]): Record<string, any> | null {
  const base = compactCommit(raw) ?? {};
  return {
    ...base,
    stats: raw?.stats ?? null,
    status: raw?.status,
    last_pipeline: isRecord(raw?.last_pipeline)
      ? {
          id: raw.last_pipeline.id,
          status: raw.last_pipeline.status,
          ref: raw.last_pipeline.ref,
          sha: raw.last_pipeline.sha,
          web_url: raw.last_pipeline.web_url,
        }
      : null,
    ...(diffs ? { diffs: diffs.map(compactChange) } : {}),
  };
}

function compactTreeEntry(raw: any): Record<string, any> | null {
  if (!isRecord(raw)) return null;
  return { id: raw.id, name: raw.name, type: raw.type, path: raw.path, mode: raw.mode };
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

function compactFile(raw: any): Record<string, any> {
  const data = isRecord(raw) ? raw : {};
  const base: Record<string, any> = {
    file_name: data.file_name,
    file_path: data.file_path,
    size: data.size,
    ref: data.ref,
    blob_id: data.blob_id,
    commit_id: data.commit_id,
    last_commit_id: data.last_commit_id,
    content_sha256: data.content_sha256,
  };
  const size = Number(data.size ?? 0);
  if (size > 1_000_000) return { ...base, note: `文件过大（${size} 字节），未内联内容` };
  const rawContent = typeof data.content === "string" ? data.content : undefined;
  if (rawContent === undefined) return { ...base, note: "GitLab 未返回文件内容" };
  if (data.encoding && data.encoding !== "base64") {
    return { ...base, encoding: "utf-8", content: rawContent };
  }
  const bytes = Buffer.from(rawContent.replace(/\s+/g, ""), "base64");
  if (looksBinary(bytes)) return { ...base, encoding: "binary", note: "二进制文件，未内联内容" };
  return { ...base, encoding: "utf-8", content: bytes.toString("utf8") };
}

/* ================================ 项目范围解析 ================================ */

async function projectBase(args: any, context: ToolContext): Promise<string> {
  const raw = reqString(args, "project");
  const id = normalizeProjectId(raw);
  if (!id) throw new Error("project 不能为空（可填数字 ID 或 group/project 路径）");
  if (projectAllowed(context.config, id)) {
    return `/projects/${encodeSegment(id)}`;
  }
  if (!policyRestricted(context.config)) {
    return `/projects/${encodeSegment(id)}`;
  }
  // 传入数字 ID 但白名单写的是路径时，查一次项目元数据用完整路径复核。
  const allowByPath = context.config.allowedProjects.some((item) => !/^\d+$/.test(item.trim()));
  if (/^\d+$/.test(id) && allowByPath) {
    const meta = await context.api.request("GET", `/projects/${encodeSegment(id)}`);
    const fullPath = typeof meta?.path_with_namespace === "string" ? meta.path_with_namespace : "";
    if (fullPath && projectAllowed(context.config, fullPath)) return `/projects/${encodeSegment(id)}`;
    throw new Error(`项目 ${id}（${fullPath || "未知路径"}）不在允许范围内（请检查 allowedProjects / blockedProjects）`);
  }
  throw new Error(`项目 ${id} 不在允许范围内（请检查 allowedProjects / blockedProjects）`);
}

function deriveProjectPath(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 100);
  return slug || "project";
}

async function lookupNamespacePath(
  path: string,
  context: ToolContext,
): Promise<{ id: number; fullPath: string }> {
  try {
    const namespace = await context.api.request("GET", `/namespaces/${encodeSegment(path)}`);
    const id = Number(namespace?.id);
    if (isRecord(namespace) && Number.isSafeInteger(id) && id > 0) {
      return {
        id,
        fullPath: typeof namespace.full_path === "string" && namespace.full_path ? namespace.full_path : path,
      };
    }
  } catch (error) {
    if (!/GitLab API 404/.test(errorMessage(error))) throw error;
  }
  // 兼容部分版本 /namespaces/:path 不可用的情况：用搜索列表做完整路径精确匹配。
  const items = await context.api.request("GET", "/namespaces", {
    query: { search: path, per_page: 100 },
  });
  if (Array.isArray(items)) {
    const match = items.find(
      (item) => isRecord(item) && typeof item.full_path === "string" && item.full_path.toLowerCase() === path.toLowerCase(),
    );
    const id = Number(match?.id);
    if (match && Number.isSafeInteger(id) && id > 0) {
      return { id, fullPath: match.full_path };
    }
  }
  throw new Error(`找不到命名空间：${path}`);
}

async function resolveCreateNamespace(
  args: any,
  context: ToolContext,
): Promise<{ apiValue?: number; namespacePath: string }> {
  const raw = optIdentifier(args, "namespaceId") ?? optIdentifier(args, "namespace");
  if (!raw) {
    const user = await context.api.request("GET", "/user");
    const username = typeof user?.username === "string" ? user.username : "";
    return { namespacePath: username };
  }
  const cleaned = raw.replace(/^\/+|\/+$/g, "");
  if (/^\d+$/.test(cleaned)) {
    const id = Number(cleaned);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`无效的命名空间 ID：${cleaned}`);
    if (policyRestricted(context.config)) {
      try {
        const namespace = await context.api.request("GET", `/namespaces/${id}`);
        const fullPath = typeof namespace?.full_path === "string" && namespace.full_path ? namespace.full_path : String(id);
        return { apiValue: id, namespacePath: fullPath };
      } catch (error) {
        if (!/GitLab API 404/.test(errorMessage(error))) throw error;
      }
    }
    return { apiValue: id, namespacePath: String(id) };
  }
  // GitLab POST /projects 的 namespace_id 只接受数字 ID，路径必须先解析成 ID。
  const resolved = await lookupNamespacePath(cleaned, context);
  return { apiValue: resolved.id, namespacePath: resolved.fullPath };
}

/* ================================ 工具定义 ================================ */

type ToolContext = {
  config: GitlabConfig;
  api: GitlabApi;
  fetch: FetchLike;
  signal?: AbortSignal;
};

export type GitlabToolSpec = {
  name: string;
  title: string;
  description: string;
  kind: BuiltinToolKind;
  inputSchema: Record<string, any>;
  handler(args: any, context: ToolContext): Promise<any>;
};

const PROJECT = { type: "string", description: "项目 ID（数字）或完整路径（如 group/project）" };
const PER_PAGE = { type: "integer", minimum: 1, maximum: 100, description: "每页数量（默认 20，最多 100）" };
const PAGE = { type: "integer", minimum: 1, description: "页码（默认 1）" };

const GITLAB_TOOLS: GitlabToolSpec[] = [
  {
    name: "get_me",
    title: "获取当前 GitLab 用户",
    description: "返回当前令牌对应的 GitLab 用户信息。",
    kind: "read",
    inputSchema: { type: "object", properties: {} },
    handler: async (_args, { api }) => compactUser(await api.request("GET", "/user")),
  },
  {
    name: "search_projects",
    title: "搜索项目",
    description: "搜索当前令牌可见的 GitLab 项目（可按名称/路径关键字过滤）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "项目名称或路径关键字（可选）" },
        membership: { type: "boolean", description: "是否只返回当前用户加入的项目" },
        perPage: PER_PAGE,
        page: PAGE,
      },
    },
    handler: async (args, { api, config }) => {
      const data = await api.request("GET", "/projects", {
        query: {
          search: optString(args, "search"),
          simple: true,
          membership: optBool(args, "membership") === true ? true : undefined,
          order_by: "last_activity_at",
          sort: "desc",
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      const list = Array.isArray(data) ? data : [];
      const filtered = policyRestricted(config)
        ? list.filter((item: any) => typeof item?.path_with_namespace === "string" && projectAllowed(config, item.path_with_namespace))
        : list;
      return filtered.map(compactProject);
    },
  },
  {
    name: "get_project",
    title: "获取项目信息",
    description: "读取单个 GitLab 项目的基本信息（默认分支、可见性、统计等）。",
    kind: "read",
    inputSchema: { type: "object", properties: { project: PROJECT }, required: ["project"] },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      return compactProject(await context.api.request("GET", base));
    },
  },
  {
    name: "list_issues",
    title: "列出项目 Issues",
    description: "列出项目的 Issue，可按状态（opened/closed/all）、标签、关键字过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        state: { type: "string", enum: ["opened", "closed", "all"], description: "状态，默认 opened" },
        labels: { type: "string", description: "逗号分隔的标签名" },
        search: { type: "string", description: "标题/描述关键字" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["project"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("GET", `${base}/issues`, {
        query: {
          state: normalizeState(optString(args, "state"), "opened"),
          labels: optString(args, "labels"),
          search: optString(args, "search"),
          order_by: "updated_at",
          sort: "desc",
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      return (Array.isArray(data) ? data : []).map(compactIssue);
    },
  },
  {
    name: "get_issue",
    title: "获取 Issue 详情",
    description: "读取单个 Issue 的详情；include_notes=true 时附带最新评论。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        issueIid: { type: "integer", minimum: 1, description: "项目内 Issue 编号（iid）" },
        include_notes: { type: "boolean", description: "是否附带评论（最多 50 条）" },
      },
      required: ["project", "issueIid"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "issueIid");
      const issue = compactIssue(await context.api.request("GET", `${base}/issues/${iid}`));
      if (optBool(args, "include_notes") === true) {
        const notes = await context.api.request("GET", `${base}/issues/${iid}/notes`, {
          query: { sort: "asc", order_by: "created_at", per_page: 50, page: 1 },
        });
        return { issue, notes: (Array.isArray(notes) ? notes : []).map(compactNote) };
      }
      return { issue };
    },
  },
  {
    name: "list_merge_requests",
    title: "列出 Merge Requests",
    description: "列出项目的 Merge Request，可按状态（opened/closed/locked/merged/all）、来源/目标分支、关键字过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        state: { type: "string", enum: ["opened", "closed", "locked", "merged", "all"], description: "状态，默认 opened" },
        search: { type: "string", description: "标题/描述关键字" },
        source_branch: { type: "string", description: "来源分支名（可选）" },
        target_branch: { type: "string", description: "目标分支名（可选）" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["project"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("GET", `${base}/merge_requests`, {
        query: {
          state: normalizeState(optString(args, "state"), "opened"),
          search: optString(args, "search"),
          source_branch: optString(args, "source_branch"),
          target_branch: optString(args, "target_branch"),
          order_by: "updated_at",
          sort: "desc",
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      return (Array.isArray(data) ? data : []).map(compactMergeRequest);
    },
  },
  {
    name: "get_merge_request",
    title: "获取 Merge Request 详情",
    description: "读取单个 Merge Request 的详情（分支、合并状态、冲突、标签等）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, mergeRequestIid: { type: "integer", minimum: 1, description: "项目内 MR 编号（iid）" } },
      required: ["project", "mergeRequestIid"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "mergeRequestIid");
      return compactMergeRequest(await context.api.request("GET", `${base}/merge_requests/${iid}`));
    },
  },
  {
    name: "list_merge_request_changes",
    title: "查看 Merge Request 改动",
    description: "返回 Merge Request 的改动文件列表与每个文件的 diff（大 diff 单文件截断到 8000 字符）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, mergeRequestIid: { type: "integer", minimum: 1, description: "项目内 MR 编号（iid）" } },
      required: ["project", "mergeRequestIid"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "mergeRequestIid");
      return compactMergeRequestChanges(await context.api.request("GET", `${base}/merge_requests/${iid}/changes`));
    },
  },
  {
    name: "list_pipelines",
    title: "列出流水线",
    description: "列出项目的 CI/CD 流水线，可按状态和分支/标签过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        status: { type: "string", description: "状态过滤，如 running/success/failed/pending/canceled（可选）" },
        ref: { type: "string", description: "分支或标签名（可选）" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["project"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("GET", `${base}/pipelines`, {
        query: {
          status: optString(args, "status"),
          ref: optString(args, "ref"),
          order_by: "id",
          sort: "desc",
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      return (Array.isArray(data) ? data : []).map(compactPipeline);
    },
  },
  {
    name: "get_pipeline",
    title: "获取流水线详情",
    description: "读取单个流水线的详情；include_jobs=true 时附带最近 50 个作业。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        pipelineId: { type: "integer", minimum: 1, description: "流水线 ID" },
        include_jobs: { type: "boolean", description: "是否附带作业列表" },
      },
      required: ["project", "pipelineId"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const id = reqInt(args, "pipelineId");
      const pipeline = compactPipeline(await context.api.request("GET", `${base}/pipelines/${id}`)) ?? {};
      if (optBool(args, "include_jobs") === true) {
        const jobs = await context.api.request("GET", `${base}/pipelines/${id}/jobs`, { query: { per_page: 50, page: 1 } });
        return { ...pipeline, jobs: (Array.isArray(jobs) ? jobs : []).map(compactJob) };
      }
      return pipeline;
    },
  },
  {
    name: "get_job_log",
    title: "读取作业日志",
    description: "读取单个 CI 作业的控制台日志（trace 文本）。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, jobId: { type: "integer", minimum: 1, description: "作业 ID" } },
      required: ["project", "jobId"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const id = reqInt(args, "jobId");
      const log = await context.api.request("GET", `${base}/jobs/${id}/trace`, { text: true, accept: "text/plain" });
      return typeof log === "string" && log.trim() ? log : "(日志为空)";
    },
  },
  {
    name: "list_branches",
    title: "列出分支",
    description: "列出项目分支，可用 search 按分支名关键字过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        search: { type: "string", description: "分支名关键字（可选）" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["project"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("GET", `${base}/repository/branches`, {
        query: {
          search: optString(args, "search"),
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      return (Array.isArray(data) ? data : []).map(compactBranch);
    },
  },
  {
    name: "list_commits",
    title: "列出提交",
    description: "列出项目提交记录，可按分支/标签（ref_name）和文件路径过滤。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        ref_name: { type: "string", description: "分支、标签或提交 SHA（可选）" },
        path: { type: "string", description: "只列该文件/目录的提交（可选）" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["project"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("GET", `${base}/repository/commits`, {
        query: {
          ref_name: optString(args, "ref_name"),
          path: optString(args, "path"),
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      return (Array.isArray(data) ? data : []).map(compactCommit);
    },
  },
  {
    name: "get_commit",
    title: "获取提交详情",
    description: "读取单个提交的详情与统计；include_diff=true 时附带文件 diff。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        sha: { type: "string", description: "提交 SHA" },
        include_diff: { type: "boolean", description: "是否附带改动文件 diff" },
      },
      required: ["project", "sha"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const sha = reqString(args, "sha");
      const commit = await context.api.request("GET", `${base}/repository/commits/${encodeSegment(sha)}`);
      let diffs: any[] | undefined;
      if (optBool(args, "include_diff") === true) {
        const data = await context.api.request("GET", `${base}/repository/commits/${encodeSegment(sha)}/diff`, {
          query: { per_page: 100, page: 1 },
        });
        diffs = Array.isArray(data) ? data : [];
      }
      return compactCommitDetail(commit, diffs);
    },
  },
  {
    name: "list_repository_tree",
    title: "列出仓库目录树",
    description: "列出项目仓库某个目录下的文件与子目录。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        path: { type: "string", description: "目录路径（可选，默认根目录）" },
        ref: { type: "string", description: "分支、标签或提交 SHA（可选，默认默认分支）" },
        recursive: { type: "boolean", description: "是否递归列出子目录" },
        perPage: PER_PAGE,
        page: PAGE,
      },
      required: ["project"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("GET", `${base}/repository/tree`, {
        query: {
          path: optString(args, "path"),
          ref: optString(args, "ref"),
          recursive: optBool(args, "recursive") === true ? true : undefined,
          per_page: perPageArg(args),
          page: pageArg(args),
        },
      });
      return (Array.isArray(data) ? data : []).map(compactTreeEntry);
    },
  },
  {
    name: "get_file_contents",
    title: "读取文件内容",
    description: "读取仓库中文件的内容（UTF-8 文本内联，base64 自动解码）；不传 ref 时自动使用项目默认分支。",
    kind: "read",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        filePath: { type: "string", description: "仓库内文件路径，例如 src/index.ts" },
        ref: { type: "string", description: "分支、标签或提交 SHA（可选；省略时用项目默认分支）" },
      },
      required: ["project", "filePath"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const filePath = encodeFilePath(reqString(args, "filePath"));
      let ref = optString(args, "ref");
      if (!ref) {
        const meta = await context.api.request("GET", base);
        ref = typeof meta?.default_branch === "string" && meta.default_branch ? meta.default_branch : "main";
      }
      const data = await context.api.request("GET", `${base}/repository/files/${filePath}`, {
        query: { ref },
      });
      return compactFile(data);
    },
  },
  {
    name: "create_project",
    title: "新建项目",
    description: "在指定群组/命名空间（或当前用户命名空间）下新建 GitLab 项目；可见性默认 private。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "项目名称" },
        path: { type: "string", description: "项目路径 slug（URL 中的名称，可选；默认由 name 生成）" },
        namespaceId: { type: "string", description: "群组/命名空间数字 ID 或完整路径（如 whalelife_dudu）；传路径会自动解析为数字 ID；省略则在当前用户名下创建" },
        description: { type: "string", description: "项目描述（可选）" },
        visibility: { type: "string", enum: ["private", "internal", "public"], description: "可见性，默认 private" },
        initializeWithReadme: { type: "boolean", description: "是否初始化 README（默认否，便于直接推送已有仓库）" },
      },
      required: ["name"],
    },
    handler: async (args, context) => {
      const name = reqString(args, "name");
      const path = optString(args, "path") ?? deriveProjectPath(name);
      if (!/^[A-Za-z0-9._-]+$/.test(path)) throw new Error("path 只能包含字母、数字、点、下划线和短横线");
      const visibility = (optString(args, "visibility") ?? "private").toLowerCase();
      if (!["private", "internal", "public"].includes(visibility)) {
        throw new Error("visibility 只能是 private / internal / public");
      }
      const namespace = await resolveCreateNamespace(args, context);
      const target = namespace.namespacePath ? `${namespace.namespacePath}/${path}` : path;
      if (policyRestricted(context.config) && !projectAllowed(context.config, target)) {
        throw new Error(`目标项目 ${target} 不在允许范围内（请检查 allowedProjects / blockedProjects）`);
      }
      const body = defined({
        name,
        path,
        ...(namespace.apiValue !== undefined ? { namespace_id: namespace.apiValue } : {}),
        description: optText(args, "description"),
        visibility,
        initialize_with_readme: optBool(args, "initializeWithReadme") === true ? true : undefined,
      });
      return compactProject(await context.api.request("POST", "/projects", { body }));
    },
  },
  {
    name: "create_issue",
    title: "新建 Issue",
    description: "在项目中新建一个 Issue。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        title: { type: "string", description: "Issue 标题" },
        description: { type: "string", description: "Issue 正文（Markdown）" },
        labels: { type: "array", items: { type: "string" }, description: "标签名列表" },
        assignee_ids: { type: "array", items: { type: "integer" }, description: "指派用户 ID 列表" },
        milestone_id: { type: "integer", description: "里程碑 ID（可选）" },
        due_date: { type: "string", description: "截止日期 YYYY-MM-DD（可选）" },
      },
      required: ["project", "title"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const labels = optList(args, "labels");
      const assignees = optList(args, "assignee_ids");
      const body = defined({
        title: reqString(args, "title"),
        description: optText(args, "description"),
        labels: labels ? labels.join(",") : undefined,
        assignee_ids: assignees ? assignees.join(",") : undefined,
        milestone_id: optInt(args, "milestone_id"),
        due_date: optString(args, "due_date"),
      });
      return compactIssue(await context.api.request("POST", `${base}/issues`, { body }));
    },
  },
  {
    name: "update_issue",
    title: "更新 Issue",
    description: "修改 Issue 的标题、正文、标签、指派、截止日期，或用 state_event 关闭/重开。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        issueIid: { type: "integer", minimum: 1, description: "项目内 Issue 编号（iid）" },
        title: { type: "string", description: "新标题" },
        description: { type: "string", description: "新正文" },
        state_event: { type: "string", enum: ["close", "reopen"], description: "关闭或重开 Issue" },
        labels: { type: "array", items: { type: "string" }, description: "标签名列表（整体替换）" },
        assignee_ids: { type: "array", items: { type: "integer" }, description: "指派用户 ID 列表（整体替换）" },
        milestone_id: { type: "integer", description: "里程碑 ID" },
        due_date: { type: "string", description: "截止日期 YYYY-MM-DD" },
      },
      required: ["project", "issueIid"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "issueIid");
      const labels = optList(args, "labels");
      const assignees = optList(args, "assignee_ids");
      const body = defined({
        title: optString(args, "title"),
        description: optText(args, "description"),
        state_event: optString(args, "state_event"),
        labels: labels ? labels.join(",") : undefined,
        assignee_ids: assignees ? assignees.join(",") : undefined,
        milestone_id: optInt(args, "milestone_id"),
        due_date: optString(args, "due_date"),
      });
      if (Object.keys(body).length === 0) throw new Error("没有要更新的字段");
      return compactIssue(await context.api.request("PUT", `${base}/issues/${iid}`, { body }));
    },
  },
  {
    name: "create_issue_note",
    title: "评论 Issue",
    description: "在 Issue 下发表评论。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, issueIid: { type: "integer", minimum: 1, description: "项目内 Issue 编号（iid）" }, body: { type: "string", description: "评论正文（Markdown）" } },
      required: ["project", "issueIid", "body"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "issueIid");
      return compactNote(
        await context.api.request("POST", `${base}/issues/${iid}/notes`, { body: { body: reqText(args, "body") } }),
      );
    },
  },
  {
    name: "create_merge_request",
    title: "新建 Merge Request",
    description: "从 source_branch 向 target_branch 新建 Merge Request；draft=true 时自动加 Draft: 前缀。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        source_branch: { type: "string", description: "来源分支名" },
        target_branch: { type: "string", description: "目标分支名" },
        title: { type: "string", description: "MR 标题" },
        description: { type: "string", description: "MR 描述（Markdown）" },
        remove_source_branch: { type: "boolean", description: "合并后删除来源分支" },
        squash: { type: "boolean", description: "合并时压缩提交" },
        draft: { type: "boolean", description: "是否为草稿 MR" },
      },
      required: ["project", "source_branch", "target_branch", "title"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      let title = reqString(args, "title");
      if (optBool(args, "draft") === true && !/^(\[draft\]|draft:|wip:)/i.test(title)) title = `Draft: ${title}`;
      const body = defined({
        source_branch: reqString(args, "source_branch"),
        target_branch: reqString(args, "target_branch"),
        title,
        description: optText(args, "description"),
        remove_source_branch: optBool(args, "remove_source_branch"),
        squash: optBool(args, "squash"),
      });
      return compactMergeRequest(await context.api.request("POST", `${base}/merge_requests`, { body }));
    },
  },
  {
    name: "update_merge_request",
    title: "更新 Merge Request",
    description: "修改 MR 的标题、描述、目标分支、标签、指派/评审人，或用 state_event 关闭/重开。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        mergeRequestIid: { type: "integer", minimum: 1, description: "项目内 MR 编号（iid）" },
        title: { type: "string", description: "新标题" },
        description: { type: "string", description: "新描述" },
        state_event: { type: "string", enum: ["close", "reopen"], description: "关闭或重开 MR" },
        target_branch: { type: "string", description: "新目标分支" },
        labels: { type: "array", items: { type: "string" }, description: "标签名列表（整体替换）" },
        assignee_ids: { type: "array", items: { type: "integer" }, description: "指派用户 ID 列表（整体替换）" },
        reviewer_ids: { type: "array", items: { type: "integer" }, description: "评审人用户 ID 列表（整体替换）" },
      },
      required: ["project", "mergeRequestIid"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "mergeRequestIid");
      const labels = optList(args, "labels");
      const assignees = optList(args, "assignee_ids");
      const reviewers = optList(args, "reviewer_ids");
      const body = defined({
        title: optString(args, "title"),
        description: optText(args, "description"),
        state_event: optString(args, "state_event"),
        target_branch: optString(args, "target_branch"),
        labels: labels ? labels.join(",") : undefined,
        assignee_ids: assignees ? assignees.join(",") : undefined,
        reviewer_ids: reviewers ? reviewers.join(",") : undefined,
      });
      if (Object.keys(body).length === 0) throw new Error("没有要更新的字段");
      return compactMergeRequest(await context.api.request("PUT", `${base}/merge_requests/${iid}`, { body }));
    },
  },
  {
    name: "merge_merge_request",
    title: "合并 Merge Request",
    description: "合并一个 Merge Request（可设置流水线成功后自动合并、squash、合并后删除来源分支）。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        mergeRequestIid: { type: "integer", minimum: 1, description: "项目内 MR 编号（iid）" },
        merge_when_pipeline_succeeds: { type: "boolean", description: "流水线成功后自动合并" },
        squash: { type: "boolean", description: "压缩提交合并" },
        should_remove_source_branch: { type: "boolean", description: "合并后删除来源分支" },
        message: { type: "string", description: "合并提交说明（可选）" },
        sha: { type: "string", description: "要求 head 提交等于该 SHA 才合并（可选）" },
      },
      required: ["project", "mergeRequestIid"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "mergeRequestIid");
      const body = defined({
        merge_when_pipeline_succeeds: optBool(args, "merge_when_pipeline_succeeds"),
        squash: optBool(args, "squash"),
        should_remove_source_branch: optBool(args, "should_remove_source_branch"),
        message: optText(args, "message"),
        sha: optString(args, "sha"),
      });
      const data = await context.api.request("PUT", `${base}/merge_requests/${iid}/merge`, { body });
      return compactMergeRequest(data);
    },
  },
  {
    name: "create_merge_request_note",
    title: "评论 Merge Request",
    description: "在 Merge Request 下发表评论。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, mergeRequestIid: { type: "integer", minimum: 1, description: "项目内 MR 编号（iid）" }, body: { type: "string", description: "评论正文（Markdown）" } },
      required: ["project", "mergeRequestIid", "body"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const iid = reqInt(args, "mergeRequestIid");
      return compactNote(
        await context.api.request("POST", `${base}/merge_requests/${iid}/notes`, { body: { body: reqText(args, "body") } }),
      );
    },
  },
  {
    name: "run_pipeline",
    title: "触发流水线",
    description: "在项目的指定分支或标签上触发一条新的流水线，可附变量。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        ref: { type: "string", description: "分支或标签名" },
        variables: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "流水线变量键值对（可选）",
        },
      },
      required: ["project", "ref"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      let variables: Array<{ key: string; value: string }> | undefined;
      const rawVars = args?.variables;
      if (rawVars !== undefined && rawVars !== null) {
        if (!isRecord(rawVars)) throw new Error("参数 variables 必须是键值对象");
        variables = Object.entries(rawVars).map(([key, value]) => ({ key, value: String(value) }));
      }
      const body = defined({ ref: reqString(args, "ref"), variables });
      return compactPipeline(await context.api.request("POST", `${base}/pipeline`, { body }));
    },
  },
  {
    name: "create_branch",
    title: "创建分支",
    description: "从已有分支、标签或提交 ref 创建新分支。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        branch: { type: "string", description: "新分支名" },
        ref: { type: "string", description: "起点：分支名、标签名或提交 SHA" },
      },
      required: ["project", "branch", "ref"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const data = await context.api.request("POST", `${base}/repository/branches`, {
        body: { branch: reqString(args, "branch"), ref: reqString(args, "ref") },
      });
      return compactBranch(data);
    },
  },
  {
    name: "create_or_update_file",
    title: "创建或更新文件",
    description: "在指定分支创建或更新一个文本文件（自动判断 POST 新建 / PUT 更新）。",
    kind: "write",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        filePath: { type: "string", description: "仓库内文件路径" },
        branch: { type: "string", description: "目标分支名" },
        content: { type: "string", description: "文件文本内容（UTF-8）" },
        commitMessage: { type: "string", description: "提交说明" },
        startBranch: { type: "string", description: "目标分支不存在时，从该分支创建（可选）" },
      },
      required: ["project", "filePath", "branch", "content", "commitMessage"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const filePath = encodeFilePath(reqString(args, "filePath"));
      const branch = reqString(args, "branch");
      const content = reqText(args, "content", true);
      const commitMessage = reqString(args, "commitMessage");
      let exists = false;
      try {
        await context.api.request("GET", `${base}/repository/files/${filePath}`, { query: { ref: branch } });
        exists = true;
      } catch (error) {
        if (!/GitLab API 404/.test(errorMessage(error))) throw error;
      }
      if (exists) {
        await context.api.request("PUT", `${base}/repository/files/${filePath}`, {
          body: { branch, content, commit_message: commitMessage },
        });
        return { file_path: reqString(args, "filePath").replace(/^\/+/, ""), branch, action: "updated" };
      }
      const body = defined({
        branch,
        content,
        commit_message: commitMessage,
        start_branch: optString(args, "startBranch"),
      });
      await context.api.request("POST", `${base}/repository/files/${filePath}`, { body });
      return { file_path: reqString(args, "filePath").replace(/^\/+/, ""), branch, action: "created" };
    },
  },
  {
    name: "delete_branch",
    title: "删除分支",
    description: "删除项目中的一个分支（破坏性操作）。",
    kind: "destructive",
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, branch: { type: "string", description: "要删除的分支名" } },
      required: ["project", "branch"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const branch = reqString(args, "branch");
      await context.api.request("DELETE", `${base}/repository/branches/${encodeSegment(branch)}`);
      return { deleted: true, branch };
    },
  },
  {
    name: "delete_file",
    title: "删除文件",
    description: "删除指定分支上的一个文件（破坏性操作）。",
    kind: "destructive",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        filePath: { type: "string", description: "仓库内文件路径" },
        branch: { type: "string", description: "目标分支名" },
        commitMessage: { type: "string", description: "提交说明" },
      },
      required: ["project", "filePath", "branch", "commitMessage"],
    },
    handler: async (args, context) => {
      const base = await projectBase(args, context);
      const encoded = encodeFilePath(reqString(args, "filePath"));
      const branch = reqString(args, "branch");
      const commitMessage = reqString(args, "commitMessage");
      await context.api.request("DELETE", `${base}/repository/files/${encoded}`, {
        query: { branch, commit_message: commitMessage },
      });
      return { deleted: true, filePath: reqString(args, "filePath").replace(/^\/+/, ""), branch };
    },
  },
];

export function gitlabToolSpecs(): GitlabToolSpec[] {
  return GITLAB_TOOLS;
}

export class GitlabServer implements BuiltinMcpServer {
  readonly info = {
    id: "gitlab",
    name: "GitLab",
    description: "内置 GitLab MCP 服务器（REST API v4）：项目、Issue、MR、分支、提交、文件、流水线与作业日志。",
    version: "0.1.0",
  };
  #getConfig: () => GitlabConfig;
  #getSecretError?: () => string | undefined;
  #fetch: FetchLike;

  constructor(options: { getConfig: () => GitlabConfig; fetch?: FetchLike; getSecretError?: () => string | undefined }) {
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
          detail: "已保存的 GitLab 令牌无法解密，请重新填写并保存",
          error: secretError,
        };
      }
      return { enabled: true, configured: false, detail: "尚未填写 GitLab 令牌；填写并保存后才会向 WhaleLife 暴露工具" };
    }
    return {
      enabled: true,
      configured: true,
      detail: `${config.permissionMode} · ${gitlabApiBase(config)} · 超时 ${config.timeoutSeconds}s`,
    };
  }

  describe(config: GitlabConfig = this.#getConfig()): BuiltinToolInfo[] {
    return gitlabToolSpecs().map((spec) => {
      let reason: string | undefined;
      if (!config.enabled) reason = "子插件已停用";
      else if (!config.token) reason = this.#getSecretError?.() ? "令牌无法解密，请重新填写" : "尚未配置令牌";
      else if (!gitlabModeAllows(config.permissionMode, spec.kind)) reason = `权限模式 ${config.permissionMode} 不允许`;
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
    const definitions: McpToolDefinition[] = [];
    for (const spec of gitlabToolSpecs()) {
      if (!gitlabModeAllows(config.permissionMode, spec.kind)) continue;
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
      if (!config.enabled) return mcpError("GitLab 内置 MCP 服务器已停用");
      if (!config.token) {
        return mcpError(
          this.#getSecretError?.()
            ? "已保存的 GitLab 令牌无法解密，请先在 GitLab 子插件页重新填写并保存"
            : "尚未配置 GitLab 令牌，请先在 GitLab 子插件页填写并保存",
        );
      }
      const spec = gitlabToolSpecs().find((item) => item.name === name);
      if (!spec) return mcpError(`未知的 GitLab MCP 工具：${name}`);
      if (!gitlabModeAllows(config.permissionMode, spec.kind)) {
        return mcpError(`当前权限模式 ${config.permissionMode} 不允许调用 ${name}（${spec.kind}）`);
      }
      if (!isToolListed(config.allowedTools, config.blockedTools, name)) {
        return mcpError(`工具 ${name} 已被 allowedTools / blockedTools 过滤`);
      }
      const api = new GitlabApi(config, this.#fetch, options?.signal);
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
    if (!config.token) return { ok: false, error: "请先填写并保存 GitLab 令牌" };
    try {
      const api = new GitlabApi(config, this.#fetch, signal);
      const user = await api.request("GET", "/user");
      const username = typeof user?.username === "string" ? user.username : "未知用户";
      return {
        ok: true,
        detail: `已认证为 ${username}${user?.name ? `（${user.name}）` : ""} · ${gitlabApiBase(config)}`,
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }
}
