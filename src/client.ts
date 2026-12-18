/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 不依赖第三方包的 MCP 客户端：
 * - stdio：换行分隔 JSON-RPC 2.0，可执行本地子进程（支持 stderr 诊断与进程树清理）
 * - Streamable HTTP：POST JSON-RPC，兼容 application/json 与 text/event-stream 响应，
 *   支持 Mcp-Session-Id / MCP-Protocol-Version，会话失效自动重连一次
 * - SSE（旧版 HTTP+SSE）：GET 拿 endpoint 事件，POST 到 endpoint，响应从 SSE 流读取
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { McpCallResult, McpToolDefinition } from "../shared/contract.ts";
import { errorMessage, readResponseText } from "../shared/http.ts";
import type { McpServerConfig } from "./config.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "whalelife-plugin-mcp", version: "0.1.0" };
const MAX_TOOL_PAGES = 50;
const MAX_TOOLS = 1000;

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function serverRequestResponse(message: any): Record<string, unknown> | undefined {
  if (!isRecord(message) || typeof message.method !== "string" || message.id === undefined) return undefined;
  if (message.method === "ping") return { jsonrpc: "2.0", id: message.id, result: {} };
  if (message.method === "roots/list") return { jsonrpc: "2.0", id: message.id, result: { roots: [] } };
  return {
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: `客户端未实现 ${message.method}` },
  };
}

function rpcError(error: unknown): Error {
  if (isRecord(error)) {
    const code = typeof error.code === "number" || typeof error.code === "string" ? error.code : undefined;
    const message = typeof error.message === "string" && error.message ? error.message : "未知 JSON-RPC 错误";
    return new Error(`MCP 错误${code !== undefined ? `（${code}）` : ""}：${message}`);
  }
  return new Error(`MCP 错误：${errorMessage(error)}`);
}

function settleMessage(message: any): any {
  if (!isRecord(message)) throw new Error("MCP 返回了无效的 JSON-RPC 响应");
  if (message.error !== undefined) throw rpcError(message.error);
  return message.result;
}

/** 增量 SSE 解析器：按行缓冲，事件以空行结束；data 多行用 \n 连接。 */
export class SseParser {
  #buffer = "";
  #event = "";
  #data: string[] = [];

  push(chunk: string): Array<{ event: string; data: string }> {
    this.#buffer += chunk;
    const events: Array<{ event: string; data: string }> = [];
    for (;;) {
      // 末尾孤立的 \r 留给下一块（可能是 \r\n 的前半）。
      const match = /\r\n|\n|\r(?!$)/.exec(this.#buffer);
      if (!match) break;
      const line = this.#buffer.slice(0, match.index);
      this.#buffer = this.#buffer.slice(match.index + match[0].length);
      if (line === "") {
        if (this.#data.length > 0 || this.#event !== "") {
          events.push({ event: this.#event || "message", data: this.#data.join("\n") });
        }
        this.#event = "";
        this.#data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon >= 0 ? line.slice(0, colon) : line;
      let value = colon >= 0 ? line.slice(colon + 1) : "";
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") this.#event = value;
      else if (field === "data") this.#data.push(value);
      // id / retry 等字段客户端不使用。
    }
    return events;
  }
}

function mergeHeaders(base: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = new Map<string, string>();
  for (const [key, value] of Object.entries(base || {})) {
    out[key] = value;
    keys.set(key.toLowerCase(), key);
  }
  for (const [key, value] of Object.entries(extra)) {
    const existing = keys.get(key.toLowerCase());
    if (existing && existing !== key) delete out[existing];
    out[key] = value;
    keys.set(key.toLowerCase(), key);
  }
  return out;
}

function normalizeTool(raw: any): McpToolDefinition | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) return null;
  const tool: McpToolDefinition = { name: raw.name };
  if (typeof raw.title === "string" && raw.title.trim()) tool.title = raw.title;
  if (typeof raw.description === "string" && raw.description.trim()) tool.description = raw.description;
  if (isRecord(raw.inputSchema)) tool.inputSchema = raw.inputSchema;
  if (isRecord(raw.annotations)) tool.annotations = raw.annotations;
  return tool;
}

/* ================================ 传输层接口 ================================ */

export type RequestOptions = { timeoutMs: number; signal?: AbortSignal };

export interface McpTransport {
  start(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  request(method: string, params: Record<string, unknown> | undefined, options: RequestOptions): Promise<any>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  setProtocolVersion?(version: string): void;
  resetSession?(): void;
  close(): Promise<void>;
}

function timeoutError(method: string, timeoutMs: number): Error {
  return new Error(`MCP 请求 ${method} 超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`);
}

/* ================================== stdio ================================== */

type Launch = { command: string; args: string[]; windowsVerbatimArguments: boolean };

function cmdQuoteArg(arg: string): string {
  if (arg === "") return '""';
  if (/[\s"&|<>^()%!]/.test(arg)) return `"${arg.replace(/"/g, '\\"')}"`;
  return arg;
}

function findWindowsExecutable(name: string, envPath: string | undefined): string {
  if (/[\\/]/.test(name) || isAbsolute(name)) {
    if (existsSync(name) && statSync(name).isFile()) return name;
    const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").map((x) => x.trim()).filter(Boolean);
    for (const ext of exts) {
      if (existsSync(name + ext) && statSync(name + ext).isFile()) return name + ext;
    }
    return name;
  }
  const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").map((x) => x.trim()).filter(Boolean);
  const dirs = (envPath || process.env.PATH || "").split(delimiter).filter(Boolean);
  const hasExt = /\.[A-Za-z0-9]+$/.test(name);
  const names = hasExt ? [name] : exts.map((ext) => name + ext);
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = join(dir, candidate);
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        /* 继续找 */
      }
    }
  }
  return name;
}

/**
 * Windows 上 `npx` 等命令实际是 `.cmd` 包装脚本，Node 20+ 不能直接 spawn 而不经 shell。
 * 这里只在解析到 .cmd/.bat 时经 cmd.exe 执行（并对参数做引号转义）；.exe 仍直接 spawn。
 */
export function resolveSpawn(command: string, args: string[], env: Record<string, string | undefined> = {}): Launch {
  if (process.platform !== "win32") return { command, args, windowsVerbatimArguments: false };
  let resolved = command;
  if (!/[\\/]/.test(command) && !/\.[A-Za-z0-9]+$/.test(command)) {
    // 无扩展名的命令（如 npx）先查 PATH，找到 npx.cmd 才能走包装脚本。
    resolved = findWindowsExecutable(command, env.PATH || process.env.PATH);
  } else if (/[\\/]/.test(command) && !existsSync(command)) {
    resolved = findWindowsExecutable(command, env.PATH || process.env.PATH);
  }
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const line = `"${resolved}"${args.length ? " " + args.map(cmdQuoteArg).join(" ") : ""}`;
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: resolved, args, windowsVerbatimArguments: false };
}

function killProcessTree(pid: number | undefined, child: ChildProcessWithoutNullStreams, signal: "SIGTERM" | "SIGKILL"): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      try { child.kill(); } catch { /* 已退出 */ }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* 已退出 */ }
  }
}

type StdioPending = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
  cleanup: () => void;
};

export class StdioTransport implements McpTransport {
  #command: string;
  #args: string[];
  #env: Record<string, string>;
  #cwd: string;
  #onLog?: (line: string) => void;
  #onClose?: (error: Error) => void;
  #proc?: ChildProcessWithoutNullStreams;
  #pending = new Map<number, StdioPending>();
  #nextId = 1;
  #stdoutBuffer = "";
  #stderrTail: string[] = [];
  #closed = false;
  #closing = false;
  #fatalHandled = false;
  #spawnReject?: (error: Error) => void;
  #spawned = false;

  constructor(options: {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    onLog?: (line: string) => void;
    onClose?: (error: Error) => void;
  }) {
    this.#command = options.command;
    this.#args = options.args ?? [];
    this.#env = options.env ?? {};
    this.#cwd = options.cwd ?? "";
    this.#onLog = options.onLog;
    this.#onClose = options.onClose;
  }

  get stderrTail(): string[] {
    return [...this.#stderrTail];
  }

  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.#proc || this.#closed) throw new Error("MCP 服务进程已关闭");
    if (signal?.aborted) throw new Error("已取消");
    const env = { ...process.env, ...this.#env };
    const launch = resolveSpawn(this.#command, this.#args, env);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: this.#cwd || undefined,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        detached: process.platform !== "win32",
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new Error(`无法启动 MCP 服务进程（${this.#command}）：${errorMessage(error)}`);
    }
    this.#proc = child;

    const spawnPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`启动 MCP 服务进程超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`));
        this.#forceClose();
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      const onSpawn = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#spawned = true;
        this.#spawnReject = undefined;
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("已取消"));
        this.#forceClose();
      };
      const onFail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };
      this.#spawnReject = onFail;
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("spawn", onSpawn);
      // 若事件已经错过（理论上不会），靠子进程 pid 兜底。
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        // spawn 事件仍会触发；此处不提前 resolve，确保进程真正启动。
      }
    });

    child.stdout.on("data", (chunk: Buffer) => this.#onStdout(chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => this.#onStderr(chunk.toString("utf8")));
    child.stdin.on("error", () => { /* 关闭时的 EPIPE 由 exit 统一处理 */ });
    child.on("error", (error) => {
      this.#fail(new Error(`MCP 服务进程错误（${this.#command}）：${errorMessage(error)}`));
    });
    child.on("exit", (code, sig) => {
      const tail = this.#stderrTail.length ? `：${this.#stderrTail.slice(-3).join(" | ")}` : "";
      this.#fail(new Error(`MCP 服务进程已退出（${sig ?? code ?? "未知原因"}）${tail}`));
    });
    await spawnPromise;
  }

  #onStderr(chunk: string): void {
    for (const raw of chunk.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      this.#stderrTail.push(line.slice(0, 500));
      if (this.#stderrTail.length > 8) this.#stderrTail.shift();
      try { this.#onLog?.(line.slice(0, 2000)); } catch { /* 日志失败不影响协议 */ }
    }
  }

  #onStdout(chunk: string): void {
    this.#stdoutBuffer += chunk;
    if (this.#stdoutBuffer.length > 16 * 1024 * 1024) {
      this.#stdoutBuffer = this.#stdoutBuffer.slice(-1024 * 1024);
      this.#onLog?.("stdout 缓冲过大，已丢弃较早内容");
    }
    for (;;) {
      const at = this.#stdoutBuffer.indexOf("\n");
      if (at < 0) break;
      const line = this.#stdoutBuffer.slice(0, at).replace(/\r$/, "");
      this.#stdoutBuffer = this.#stdoutBuffer.slice(at + 1);
      this.#handleLine(line);
    }
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 有些服务器会把非协议内容打到 stdout；当作诊断日志忽略。
      this.#onLog?.(`stdout（非 JSON）：${trimmed.slice(0, 200)}`);
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) this.#handleMessage(message);
  }

  #handleMessage(message: any): void {
    if (!isRecord(message)) return;
    if (message.method !== undefined && message.id !== undefined) {
      const response = serverRequestResponse(message);
      if (response) {
        try { this.#write(response); } catch { /* 已关闭 */ }
      }
      return;
    }
    if (message.method !== undefined) return; // 通知
    if (message.id === undefined) return;
    const pending = this.#pending.get(Number(message.id));
    if (!pending) return;
    pending.cleanup();
    if (message.error !== undefined) pending.reject(rpcError(message.error));
    else pending.resolve(message.result);
  }

  #write(message: unknown): void {
    const child = this.#proc;
    if (!child || this.#closed || child.stdin.destroyed) throw new Error("MCP 服务进程未就绪");
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #sendCancelled(requestId: number, reason: string): void {
    try {
      if (!this.#closed) this.#write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason } });
    } catch {
      /* 忽略 */
    }
  }

  #rejectAll(error: Error): void {
    for (const pending of [...this.#pending.values()]) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #fail(error: Error): void {
    this.#spawnReject?.(error);
    this.#spawnReject = undefined;
    this.#rejectAll(error);
    if (this.#fatalHandled) return;
    this.#fatalHandled = true;
    this.#closed = true;
    if (!this.#closing && this.#spawned) {
      try { this.#onClose?.(error); } catch { /* 忽略 */ }
    }
  }

  #forceClose(): void {
    this.#closing = true;
    this.#closed = true;
    this.#rejectAll(new Error("MCP 连接已关闭"));
    const child = this.#proc;
    if (child) {
      try { child.stdin.end(); } catch { /* 忽略 */ }
      killProcessTree(child.pid, child, "SIGKILL");
    }
    this.#proc = undefined;
  }

  request(method: string, params: Record<string, unknown> | undefined, options: RequestOptions): Promise<any> {
    if (this.#closed || !this.#proc) return Promise.reject(new Error("MCP 服务进程未就绪或已关闭"));
    if (options.signal?.aborted) return Promise.reject(new Error("已取消"));
    const id = this.#nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      let cleaned = false;
      const onAbort = () => {
        if (cleaned) return;
        cleanup();
        this.#pending.delete(id);
        this.#sendCancelled(id, "cancelled");
        reject(new Error("已取消"));
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (cleaned) return;
        cleanup();
        this.#pending.delete(id);
        this.#sendCancelled(id, "timeout");
        reject(timeoutError(method, options.timeoutMs));
      }, Math.max(1, options.timeoutMs));
      timer.unref?.();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const pending: StdioPending = {
        resolve: (value) => resolve(value),
        reject: (error) => reject(error),
        timer,
        method,
        cleanup,
      };
      this.#pending.set(id, pending);
      try {
        this.#write(payload);
      } catch (error) {
        cleanup();
        this.#pending.delete(id);
        reject(new Error(errorMessage(error)));
      }
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.#closed || !this.#proc) throw new Error("MCP 服务进程未就绪或已关闭");
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this.#write(payload);
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    this.#closed = true;
    const child = this.#proc;
    const spawnError = new Error("MCP 连接已关闭");
    this.#spawnReject?.(spawnError);
    this.#spawnReject = undefined;
    this.#rejectAll(spawnError);
    this.#pending.clear();
    if (!child) {
      this.#proc = undefined;
      return;
    }
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
    });
    try { child.stdin.end(); } catch { /* 忽略 */ }
    killProcessTree(child.pid, child, "SIGTERM");
    await Promise.race([exited, new Promise<void>((resolve) => { const t = setTimeout(resolve, 800); t.unref?.(); })]);
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(child.pid, child, "SIGKILL");
      await Promise.race([exited, new Promise<void>((resolve) => { const t = setTimeout(resolve, 600); t.unref?.(); })]);
    }
    this.#proc = undefined;
  }
}

/* ============================ Streamable HTTP ============================ */

export class HttpTransport implements McpTransport {
  #url: string;
  #baseHeaders: Record<string, string>;
  #onLog?: (line: string) => void;
  #onClose?: (error: Error) => void;
  #life = new AbortController();
  #nextId = 1;
  #sessionId?: string;
  #protocolVersion?: string;
  #closed = false;

  constructor(options: {
    url: string;
    headers?: Record<string, string>;
    onLog?: (line: string) => void;
    onClose?: (error: Error) => void;
  }) {
    this.#url = options.url;
    this.#baseHeaders = options.headers ?? {};
    this.#onLog = options.onLog;
    this.#onClose = options.onClose;
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("MCP 连接已关闭");
  }

  setProtocolVersion(version: string): void {
    this.#protocolVersion = version;
  }

  resetSession(): void {
    this.#sessionId = undefined;
    this.#protocolVersion = undefined;
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.#protocolVersion) headers["MCP-Protocol-Version"] = this.#protocolVersion;
    if (this.#sessionId) headers["Mcp-Session-Id"] = this.#sessionId;
    return mergeHeaders(mergeHeaders(this.#baseHeaders, headers), {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extra,
    });
  }

  #captureSession(res: Response): void {
    const session = res.headers.get("mcp-session-id");
    if (session && session.trim()) this.#sessionId = session.trim();
  }

  async #postRaw(payload: unknown, signal: AbortSignal): Promise<Response> {
    return await fetch(this.#url, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify(payload),
      signal,
      redirect: "error",
    });
  }

  #sendCancelled(id: number, reason: string): void {
    if (this.#closed) return;
    const body = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } };
    void fetch(this.#url, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    }).then((res) => res.body?.cancel().catch(() => undefined)).catch(() => undefined);
  }

  #replyServerRequest(message: any): void {
    const response = serverRequestResponse(message);
    if (!response || this.#closed) return;
    void fetch(this.#url, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify(response),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    }).then((res) => res.body?.cancel().catch(() => undefined)).catch((error) => {
      this.#onLog?.(`回应服务器请求失败：${errorMessage(error)}`);
    });
  }

  async request(method: string, params: Record<string, unknown> | undefined, options: RequestOptions): Promise<any> {
    if (this.#closed) throw new Error("MCP 连接已关闭");
    if (options.signal?.aborted) throw new Error("已取消");
    const id = this.#nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    const timeout = AbortSignal.timeout(Math.max(1, options.timeoutMs));
    const reqSignal = AbortSignal.any([timeout, this.#life.signal, ...(options.signal ? [options.signal] : [])]);
    let response: Response;
    try {
      response = await this.#postRaw(payload, reqSignal);
    } catch (error) {
      throw this.#classifyError(error, id, method, options, timeout.aborted);
    }
    const hadSession = Boolean(this.#sessionId);
    this.#captureSession(response);
    if (!response.ok) {
      const text = await readResponseText(response, 4096);
      if (response.status === 404 && hadSession) {
        this.resetSession();
        const expired = new Error("MCP 会话已失效（HTTP 404）");
        (expired as any).code = "SESSION_EXPIRED";
        throw expired;
      }
      let detail = text.trim();
      const parsed = (() => {
        try { return JSON.parse(text); } catch { return null; }
      })();
      if (isRecord(parsed)) {
        if (typeof parsed.error?.message === "string") detail = parsed.error.message;
        else if (typeof parsed.message === "string") detail = parsed.message;
      }
      throw new Error(`MCP 服务返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }
    try {
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/event-stream") && response.body) {
        return await this.#readSseResponse(response, id, method);
      }
      const text = await response.text();
      if (!text.trim()) throw new Error(`MCP 服务没有返回 ${method} 的响应（HTTP ${response.status}）`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("MCP 服务返回了非法 JSON");
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      let fallback: any;
      for (const message of messages) {
        if (!isRecord(message)) continue;
        if (message.method !== undefined && message.id !== undefined) {
          this.#replyServerRequest(message);
          continue;
        }
        if (message.method !== undefined) continue;
        if (message.id === id) return settleMessage(message);
        if (message.id === undefined && (message.result !== undefined || message.error !== undefined)) fallback = message;
      }
      if (fallback) return settleMessage(fallback);
      throw new Error(`MCP 服务未返回 ${method} 的匹配响应`);
    } catch (error) {
      if ((error as any)?.code === "SESSION_EXPIRED") throw error;
      if (error instanceof Error && error.message.startsWith("MCP ")) throw error;
      throw this.#classifyError(error, id, method, options, timeout.aborted);
    }
  }

  async #readSseResponse(response: Response, id: number, method: string): Promise<any> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let matched: any;
    let failed: unknown;
    try {
      outer: for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const events = parser.push(decoder.decode(value, { stream: true }));
        for (const event of events) {
          if (event.event !== "message" && event.event !== "") continue;
          const data = event.data.trim();
          if (!data || data === "[DONE]") continue;
          let parsed: unknown;
          try { parsed = JSON.parse(data); } catch { continue; }
          const messages = Array.isArray(parsed) ? parsed : [parsed];
          for (const message of messages) {
            if (!isRecord(message)) continue;
            if (message.method !== undefined && message.id !== undefined) {
              this.#replyServerRequest(message);
              continue;
            }
            if (message.method !== undefined) continue;
            if (message.id === id) {
              matched = message;
              break outer;
            }
          }
        }
      }
    } catch (error) {
      failed = error;
    } finally {
      try { await reader.cancel(); } catch { /* 忽略 */ }
      try { reader.releaseLock(); } catch { /* 忽略 */ }
    }
    if (failed) throw failed;
    if (!matched) throw new Error(`MCP 服务未通过 SSE 返回 ${method} 的响应`);
    return settleMessage(matched);
  }

  #classifyError(error: unknown, id: number, method: string, options: RequestOptions, timedOut: boolean): Error {
    if (this.#life.signal.aborted || this.#closed) return new Error("MCP 连接已关闭");
    if (options.signal?.aborted) {
      this.#sendCancelled(id, "cancelled");
      return new Error("已取消");
    }
    if (timedOut) {
      this.#sendCancelled(id, "timeout");
      return timeoutError(method, options.timeoutMs);
    }
    const message = errorMessage(error);
    if (message.startsWith("MCP ")) return new Error(message);
    const cause = (error as any)?.cause?.code || (error as any)?.code;
    return new Error(`无法连接 MCP 服务：${message}${cause ? `（${cause}）` : ""}`);
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.#closed) throw new Error("MCP 连接已关闭");
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    const signal = AbortSignal.any([AbortSignal.timeout(15_000), this.#life.signal]);
    let response: Response;
    try {
      response = await this.#postRaw(payload, signal);
    } catch (error) {
      if (this.#life.signal.aborted) throw new Error("MCP 连接已关闭");
      throw new Error(`无法连接 MCP 服务：${errorMessage(error)}`);
    }
    this.#captureSession(response);
    if (!response.ok) {
      const text = await readResponseText(response, 2048);
      throw new Error(`MCP 服务返回 HTTP ${response.status}${text.trim() ? `：${text.trim()}` : ""}`);
    }
    try { await response.body?.cancel(); } catch { /* 忽略 */ }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#life.abort(new Error("MCP 连接已关闭"));
    void this.#onClose;
  }
}

/* ============================ 旧版 HTTP + SSE ============================ */

type SsePending = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  method: string;
};

export class SseTransport implements McpTransport {
  #url: string;
  #baseHeaders: Record<string, string>;
  #onLog?: (line: string) => void;
  #onClose?: (error: Error) => void;
  #life = new AbortController();
  #endpoint?: string;
  #pending = new Map<number, SsePending>();
  #nextId = 1;
  #protocolVersion?: string;
  #closing = false;
  #closed = false;
  #failed = false;
  #resolveEndpoint?: (value: string) => void;
  #rejectEndpoint?: (error: Error) => void;
  #endpointSettled = false;

  constructor(options: {
    url: string;
    headers?: Record<string, string>;
    onLog?: (line: string) => void;
    onClose?: (error: Error) => void;
  }) {
    this.#url = options.url;
    this.#baseHeaders = options.headers ?? {};
    this.#onLog = options.onLog;
    this.#onClose = options.onClose;
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.#protocolVersion) headers["MCP-Protocol-Version"] = this.#protocolVersion;
    return mergeHeaders(this.#baseHeaders, headers);
  }

  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.#closed || this.#closing) throw new Error("MCP 连接已关闭");
    if (signal?.aborted) throw new Error("已取消");
    const endpointPromise = new Promise<string>((resolve, reject) => {
      this.#resolveEndpoint = resolve;
      this.#rejectEndpoint = reject;
    });
    const connectAbort = new AbortController();
    void this.#pump(connectAbort.signal);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const endpoint = await Promise.race([
        endpointPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            connectAbort.abort();
            reject(new Error(`连接 MCP SSE 服务超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`));
          }, Math.max(1, timeoutMs));
          timer.unref?.();
          onAbort = () => {
            connectAbort.abort();
            reject(new Error("已取消"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      this.#endpoint = endpoint;
    } catch (error) {
      connectAbort.abort();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  setProtocolVersion(version: string): void {
    this.#protocolVersion = version;
  }

  async #pump(connectAbortSignal: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([this.#life.signal, connectAbortSignal]);
    try {
      const response = await fetch(this.#url, {
        method: "GET",
        headers: this.#headers({ Accept: "text/event-stream", "Cache-Control": "no-cache" }),
        signal,
        redirect: "error",
      });
      if (!response.ok) {
        const text = await readResponseText(response, 2048);
        throw new Error(`MCP SSE 服务返回 HTTP ${response.status}${text.trim() ? `：${text.trim()}` : ""}`);
      }
      if (!response.body) throw new Error("MCP SSE 服务没有响应体");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const events = parser.push(decoder.decode(value, { stream: true }));
          for (const event of events) this.#dispatchEvent(event.event, event.data);
        }
      } finally {
        try { await reader.cancel(); } catch { /* 忽略 */ }
        try { reader.releaseLock(); } catch { /* 忽略 */ }
      }
      throw new Error("MCP SSE 连接已断开");
    } catch (error) {
      if (this.#closing || this.#life.signal.aborted) {
        this.#fail(new Error("MCP 连接已关闭"), false);
        return;
      }
      if (connectAbortSignal.aborted && !this.#endpointSettled) {
        this.#fail(new Error("MCP SSE 连接已取消"), false);
        return;
      }
      const message = errorMessage(error);
      const wrapped = message.startsWith("MCP ") ? new Error(message) : new Error(`无法连接 MCP SSE 服务：${message}`);
      this.#fail(wrapped, true);
    }
  }

  #dispatchEvent(eventName: string, data: string): void {
    if (eventName === "endpoint") {
      const raw = data.trim();
      if (!raw) return;
      let endpoint: string;
      try {
        endpoint = new URL(raw, this.#url).toString();
      } catch {
        this.#fail(new Error(`MCP SSE 返回了无效的 endpoint：${raw.slice(0, 200)}`), true);
        return;
      }
      this.#endpoint = endpoint;
      if (!this.#endpointSettled) {
        this.#endpointSettled = true;
        this.#resolveEndpoint?.(endpoint);
      }
      return;
    }
    if (eventName !== "message" && eventName !== "") return;
    const trimmed = data.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.#onLog?.(`SSE message 不是合法 JSON：${trimmed.slice(0, 120)}`);
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      if (!isRecord(message)) continue;
      if (message.method !== undefined && message.id !== undefined) {
        this.#replyServerRequest(message);
        continue;
      }
      if (message.method !== undefined) continue;
      if (message.id === undefined) continue;
      const pending = this.#pending.get(Number(message.id));
      if (!pending) continue;
      pending.cleanup();
      if (message.error !== undefined) pending.reject(rpcError(message.error));
      else pending.resolve(message.result);
    }
  }

  #fail(error: Error, notify: boolean): void {
    if (notify && !this.#endpointSettled) {
      this.#endpointSettled = true;
      this.#rejectEndpoint?.(error);
    }
    for (const pending of [...this.#pending.values()]) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
    if (notify && !this.#failed && !this.#closing) {
      this.#failed = true;
      this.#closed = true;
      try { this.#onClose?.(error); } catch { /* 忽略 */ }
    }
  }

  async #postJson(payload: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    if (this.#closed) throw new Error("MCP 连接已关闭");
    if (!this.#endpoint) throw new Error("MCP SSE 端点尚未建立");
    const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
    const combined = AbortSignal.any([timeout, this.#life.signal, ...(signal ? [signal] : [])]);
    let response: Response;
    try {
      response = await fetch(this.#endpoint, {
        method: "POST",
        headers: this.#headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" }),
        body: JSON.stringify(payload),
        signal: combined,
        redirect: "error",
      });
    } catch (error) {
      if (this.#life.signal.aborted || this.#closed) throw new Error("MCP 连接已关闭");
      if (signal?.aborted) throw new Error("已取消");
      if (timeout.aborted) throw new Error(`提交 MCP 请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`);
      throw new Error(`无法连接 MCP SSE 服务：${errorMessage(error)}`);
    }
    if (!response.ok) {
      const text = await readResponseText(response, 2048);
      throw new Error(`MCP SSE 服务返回 HTTP ${response.status}${text.trim() ? `：${text.trim()}` : ""}`);
    }
    return response;
  }

  #consumePostBody(response: Response): void {
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      void response.text().then((text) => {
        if (!text.trim()) return;
        try {
          const parsed = JSON.parse(text);
          for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
            if (isRecord(message) && message.id !== undefined && message.method === undefined) {
              const pending = this.#pending.get(Number(message.id));
              if (pending) {
                pending.cleanup();
                if (message.error !== undefined) pending.reject(rpcError(message.error));
                else pending.resolve(message.result);
              }
            }
          }
        } catch { /* 忽略非 JSON 回执 */ }
      }).catch(() => undefined);
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
  }

  #sendCancelled(requestId: number, reason: string): void {
    if (this.#closed || this.#closing || !this.#endpoint) return;
    void this.#postJson(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason } },
      3000,
    ).then((res) => { void res.body?.cancel().catch(() => undefined); }).catch(() => undefined);
  }

  #replyServerRequest(message: any): void {
    const response = serverRequestResponse(message);
    if (!response || this.#closed) return;
    void this.#postJson(response, 5000)
      .then((res) => { void res.body?.cancel().catch(() => undefined); })
      .catch((error) => this.#onLog?.(`回应服务器请求失败：${errorMessage(error)}`));
  }

  request(method: string, params: Record<string, unknown> | undefined, options: RequestOptions): Promise<any> {
    if (this.#closed || !this.#endpoint) return Promise.reject(new Error("MCP SSE 连接未建立或已关闭"));
    if (options.signal?.aborted) return Promise.reject(new Error("已取消"));
    const id = this.#nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      let cleaned = false;
      const onAbort = () => {
        if (cleaned) return;
        cleanup();
        this.#pending.delete(id);
        this.#sendCancelled(id, "cancelled");
        reject(new Error("已取消"));
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (cleaned) return;
        cleanup();
        this.#pending.delete(id);
        this.#sendCancelled(id, "timeout");
        reject(timeoutError(method, options.timeoutMs));
      }, Math.max(1, options.timeoutMs));
      timer.unref?.();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => resolve(value),
        reject: (error) => reject(error),
        cleanup,
        method,
      });
      this.#postJson(payload, Math.min(Math.max(1000, options.timeoutMs), 15_000), options.signal)
        .then((res) => this.#consumePostBody(res))
        .catch((error) => {
          if (!this.#pending.has(id)) return;
          cleanup();
          this.#pending.delete(id);
          reject(error instanceof Error ? error : new Error(errorMessage(error)));
        });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    const response = await this.#postJson(payload, 15_000);
    try { await response.body?.cancel(); } catch { /* 忽略 */ }
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    this.#closed = true;
    this.#life.abort(new Error("MCP 连接已关闭"));
    this.#fail(new Error("MCP 连接已关闭"), false);
    this.#endpoint = undefined;
  }
}

/* ================================ 客户端 ================================ */

export type McpClientOptions = {
  clientInfo?: { name: string; version: string };
  defaultTimeoutMs?: number;
};

export type CallOptions = { timeoutMs?: number; signal?: AbortSignal };

export class McpClient {
  readonly transport: McpTransport;
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  instructions?: string;
  #clientInfo: { name: string; version: string };
  #defaultTimeoutMs: number;
  #connected = false;
  #handshakePromise?: Promise<void>;
  #closed = false;

  constructor(transport: McpTransport, options: McpClientOptions = {}) {
    this.transport = transport;
    this.#clientInfo = options.clientInfo ?? CLIENT_INFO;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  get connected(): boolean {
    return this.#connected;
  }

  connect(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("MCP 连接已关闭"));
    if (this.#connected) return Promise.resolve();
    if (this.#handshakePromise) return this.#handshakePromise;
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
    this.#handshakePromise = this.#handshake(timeoutMs, options.signal).catch((error) => {
      this.#handshakePromise = undefined;
      throw error;
    });
    return this.#handshakePromise;
  }

  async #handshake(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    await this.transport.start(timeoutMs, signal);
    const result = await this.transport.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: this.#clientInfo,
      },
      { timeoutMs, signal },
    );
    if (!isRecord(result)) throw new Error("MCP initialize 返回了无效结果");
    const version = typeof result.protocolVersion === "string" && result.protocolVersion ? result.protocolVersion : MCP_PROTOCOL_VERSION;
    this.protocolVersion = version;
    this.transport.setProtocolVersion?.(version);
    if (isRecord(result.serverInfo)) {
      this.serverInfo = {
        ...(typeof result.serverInfo.name === "string" ? { name: result.serverInfo.name } : {}),
        ...(typeof result.serverInfo.version === "string" ? { version: result.serverInfo.version } : {}),
      };
    }
    if (typeof result.instructions === "string") this.instructions = result.instructions;
    await this.transport.notify("notifications/initialized");
    this.#connected = true;
  }

  #ensureConnected(): void {
    if (this.#closed) throw new Error("MCP 连接已关闭");
    if (!this.#connected) throw new Error("MCP 尚未连接");
  }

  async #rpc(method: string, params: Record<string, unknown>, options: CallOptions = {}): Promise<any> {
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
    try {
      return await this.transport.request(method, params, { timeoutMs, signal: options.signal });
    } catch (error) {
      if ((error as any)?.code === "SESSION_EXPIRED" && this.transport.resetSession) {
        this.#connected = false;
        this.#handshakePromise = undefined;
        this.transport.resetSession();
        await this.#handshake(timeoutMs, options.signal).catch((e) => {
          this.#handshakePromise = undefined;
          throw e;
        });
        return await this.transport.request(method, params, { timeoutMs, signal: options.signal });
      }
      throw error;
    }
  }

  async listTools(options: CallOptions = {}): Promise<McpToolDefinition[]> {
    this.#ensureConnected();
    const tools: McpToolDefinition[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await this.#rpc("tools/list", cursor ? { cursor } : {}, options);
      if (!isRecord(result)) throw new Error("MCP tools/list 返回了无效结果");
      const list = Array.isArray(result.tools) ? result.tools : [];
      for (const raw of list) {
        const tool = normalizeTool(raw);
        if (!tool) continue;
        tools.push(tool);
        if (tools.length >= MAX_TOOLS) return tools;
      }
      const next = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return tools;
  }

  async callTool(
    name: string,
    args: unknown,
    options: CallOptions = {},
  ): Promise<McpCallResult> {
    this.#ensureConnected();
    if (typeof name !== "string" || !name) throw new Error("MCP 工具名不能为空");
    const result = await this.#rpc(
      "tools/call",
      { name, arguments: isRecord(args) ? args : {} },
      options,
    );
    if (!isRecord(result)) throw new Error("MCP tools/call 返回了无效结果");
    const normalized: McpCallResult = { ...result };
    if (typeof result.content === "string") normalized.content = [{ type: "text", text: result.content }];
    else if (!Array.isArray(result.content)) normalized.content = [];
    normalized.isError = result.isError === true;
    return normalized;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#connected = false;
    this.#handshakePromise = undefined;
    await this.transport.close();
  }
}

export function createMcpClient(
  config: McpServerConfig,
  handlers: { onLog?: (line: string) => void; onClose?: (error: Error) => void } = {},
): McpClient {
  let transport: McpTransport;
  if (config.transport === "stdio") {
    transport = new StdioTransport({
      command: config.command,
      args: config.args,
      env: config.env,
      cwd: config.cwd,
      onLog: handlers.onLog,
      onClose: handlers.onClose,
    });
  } else if (config.transport === "http") {
    transport = new HttpTransport({
      url: config.url,
      headers: config.headers,
      onLog: handlers.onLog,
      onClose: handlers.onClose,
    });
  } else {
    transport = new SseTransport({
      url: config.url,
      headers: config.headers,
      onLog: handlers.onLog,
      onClose: handlers.onClose,
    });
  }
  return new McpClient(transport, { defaultTimeoutMs: config.timeoutSeconds * 1000 });
}
