/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { McpCallResult, McpContent } from "../shared/contract.ts";

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** 截断过长文本：保留开头（多数 JSON/正文开头最重要）与结尾（日志末尾）。 */
export function truncateText(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
  const keep = Math.max(100, Math.floor(maxChars));
  const head = Math.floor(keep * 0.72);
  const tail = Math.max(0, keep - head);
  const omitted = text.length - head - tail;
  const marker = `\n…（已截断：原文 ${text.length} 字符，省略中间 ${omitted} 字符）…\n`;
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

function base64Size(data: string): number {
  const clean = data.replace(/\s+/g, "");
  if (!clean) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function formatPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (!isRecord(part)) return part === undefined || part === null ? "" : JSON.stringify(part);
  const type = typeof part.type === "string" ? part.type : "";
  if (type === "text") return typeof part.text === "string" ? part.text : "";
  if (type === "image" || type === "audio") {
    const kind = type === "image" ? "图片" : "音频";
    const mime = typeof part.mimeType === "string" && part.mimeType ? `，${part.mimeType}` : "";
    const size = typeof part.data === "string" ? `，约 ${base64Size(part.data)} 字节` : "";
    return `[${kind}${mime}${size}，二进制内容已省略]`;
  }
  if (type === "resource") {
    const res = isRecord(part.resource) ? part.resource : part;
    const uri = typeof res.uri === "string" ? res.uri : "";
    const mime = typeof res.mimeType === "string" && res.mimeType ? `（${res.mimeType}）` : "";
    if (typeof res.text === "string") return `${uri ? `[资源 ${uri}${mime}]\n` : ""}${res.text}`;
    if (typeof res.blob === "string") {
      return `[资源${uri ? ` ${uri}` : ""}${mime}：内嵌二进制约 ${base64Size(res.blob)} 字节，内容已省略]`;
    }
    return `[资源${uri ? ` ${uri}` : ""}${mime}]\n${JSON.stringify(res)}`;
  }
  if (type === "resource_link") {
    const name = typeof part.name === "string" ? part.name : "";
    const uri = typeof part.uri === "string" ? part.uri : "";
    const desc = typeof part.description === "string" && part.description ? `（${part.description}）` : "";
    return `[资源链接] ${name}${name && uri ? " " : ""}${uri}${desc}`.trim();
  }
  return JSON.stringify(part);
}

/**
 * 把 MCP tools/call 的 result 转成给模型看的文本。
 * 图片/音频/二进制资源只给摘要，避免把 base64 塞进上下文；超长内容保留首尾。
 */
export function formatMcpResult(result: McpCallResult | unknown, maxChars = 40_000): string {
  if (result === null || result === undefined) return "(无返回内容)";
  if (typeof result === "string") return truncateText(result, maxChars);
  if (!isRecord(result)) return truncateText(JSON.stringify(result), maxChars);
  const content: McpContent[] = Array.isArray(result.content) ? result.content : [];
  const parts = content.map(formatPart).filter((text) => text.trim() !== "");
  let text = parts.join("\n");
  if (!text && result.structuredContent !== undefined) {
    try {
      text = JSON.stringify(result.structuredContent, null, 2) ?? "";
    } catch {
      text = String(result.structuredContent);
    }
  }
  if (!text) {
    // 某些服务器只在顶层返回结果字段而没有标准 content。
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(result)) {
      if (key !== "content" && key !== "isError" && key !== "structuredContent" && value !== undefined) rest[key] = value;
    }
    text = Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "(无返回内容)";
  }
  return truncateText(text, maxChars);
}
