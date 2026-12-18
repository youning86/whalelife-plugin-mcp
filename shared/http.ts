/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 设置页与内置 MCP 服务器共用的小工具：JSON 回复、读取请求体、HTML 转义、错误描述、工具清单过滤、MCP 结果封装。 */
import type { McpAnnotations, McpCallResult } from "./contract.ts";

export function jsonReply(res: any, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export async function readBody(req: any, limit = 256 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || "未知错误";
  if (typeof error === "string") return error || "未知错误";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** 把换行/逗号分隔的文本转成去重数组。 */
export function parseLineList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
  }
  if (typeof value !== "string") return [];
  const out: string[] = [];
  for (const piece of value.split(/[\r\n,，]+/)) {
    const trimmed = piece.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** 简单 glob 匹配：`*` 匹配任意字符，其余按字面量忽略大小写。 */
export function matchesPattern(pattern: string, value: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  try {
    return new RegExp(`^${escaped}$`, "i").test(value);
  } catch {
    return trimmed.toLowerCase() === value.toLowerCase();
  }
}

/** 安全读取响应正文的前 N 个字符（错误信息用）。 */
export async function readResponseText(res: Response, limit = 4096): Promise<string> {
  try {
    const text = await res.text();
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  } catch {
    return "";
  }
}

/** 解析一个字符串响应体为 JSON；失败返回 null。 */
export function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 把网络层错误转成可读消息。 */
export function describeNetworkError(error: unknown, timeoutMs: number, timeoutSignal?: AbortSignal, externalSignal?: AbortSignal): string {
  if (externalSignal?.aborted) return "已取消";
  if (timeoutSignal?.aborted) return `请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`;
  const message = errorMessage(error);
  const cause = (error as any)?.cause?.code || (error as any)?.code;
  return cause ? `${message}（${cause}）` : message;
}

/** 工具允许/禁止清单过滤：禁止优先于允许；空允许清单表示不限制。 */
export function isToolListed(allowedTools: string[], blockedTools: string[], name: string): boolean {
  if (allowedTools.length > 0 && !allowedTools.some((pattern) => matchesPattern(pattern, name))) return false;
  if (blockedTools.some((pattern) => matchesPattern(pattern, name))) return false;
  return true;
}

export type BuiltinToolKind = "read" | "write" | "destructive";

export function mcpAnnotations(kind: BuiltinToolKind, title?: string): McpAnnotations {
  const base = {
    ...(title ? { title } : {}),
    openWorldHint: true,
  };
  if (kind === "read") {
    return { ...base, readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  }
  if (kind === "destructive") {
    return { ...base, readOnlyHint: false, destructiveHint: true, idempotentHint: true };
  }
  return { ...base, readOnlyHint: false, destructiveHint: false, idempotentHint: false };
}

export function mcpSuccess(data: unknown): McpCallResult {
  const text = typeof data === "string"
    ? data
    : data === undefined
      ? "(无返回内容)"
      : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text: text || "(无返回内容)" }],
    ...(data !== null && typeof data === "object" && typeof data !== "string" ? { structuredContent: data } : {}),
    isError: false,
  };
}

export function mcpError(message: string): McpCallResult {
  return {
    content: [{ type: "text", text: message || "内置 MCP 工具执行失败" }],
    isError: true,
  };
}
