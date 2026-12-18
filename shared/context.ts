/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 只声明插件用到的宿主公开契约（结构化类型），不引用主干内部模块，
 * 方便独立 TypeScript 检查和单元测试替身。
 */
export type Logger = {
  debug?(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
};

export type PageHandler = (
  req: any,
  res: any,
  context: { signal: AbortSignal },
) => unknown | Promise<unknown>;

export type PageEntry = { title: string; settings?: boolean; navigation?: boolean };

export type ToolSessionLike = {
  id?: string;
  permission?: "off" | "ask" | "full";
  signal?: AbortSignal;
  [key: string]: unknown;
};

export type ToolDefinitionLike = {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  danger?: "safe" | "ask" | "full";
  run(args: any, session: ToolSessionLike): unknown | Promise<unknown>;
};

export type ToolsService = {
  register(tool: ToolDefinitionLike): () => void;
  list?(): unknown[];
  call?(...args: any[]): Promise<unknown>;
};

export type ConfigService = {
  read<T = Record<string, unknown>>(file?: string): Promise<T>;
  save<T>(file: string, value: T): Promise<void>;
};

export type WebService = {
  page(path: string, handler: PageHandler, entry?: PageEntry): () => void;
  api(path: string, handler: PageHandler): () => void;
};

export type PluginContext = {
  apiVersion: string;
  logger: Logger;
  signal: AbortSignal;
  config: ConfigService;
  web: WebService;
  tools: ToolsService;
  provide(name: string, value: unknown): void;
  get<T = any>(name: string, strict?: boolean): T | undefined;
  effect<T>(fn: () => T): T;
  on?(event: string, handler: (payload: any) => unknown | Promise<unknown>): () => void;
  emit?(event: string, payload: unknown): void;
};
