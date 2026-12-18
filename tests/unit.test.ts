/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildToolName,
  isReservedServerId,
  isToolAllowed,
  maskServersForDisplay,
  mergeMaskedSecrets,
  normalizeInputSchema,
  parsePluginConfig,
  RESERVED_SERVER_IDS,
  toolDanger,
} from "../src/config.ts";
import { formatMcpResult, truncateText } from "../src/format.ts";
import { isToolListed, matchesPattern, mcpAnnotations, parseLineList } from "../shared/http.ts";

test("parsePluginConfig 同时兼容 servers 数组与 mcpServers 对象，并归一化默认值", () => {
  const fromArray = parsePluginConfig({
    servers: [
      { id: "filesystem", transport: "stdio", command: "npx", args: ["-y", "pkg"], env: { A: 1 }, timeoutSeconds: 0, maxResultChars: 10 },
      { id: "docs", type: "streamable-http", url: "http://127.0.0.1:3001/mcp", headers: { Authorization: "Bearer x" } },
      { id: "legacy", type: "http-sse", url: "https://example.com/sse" },
    ],
  }, { strict: true });
  assert.deepEqual(fromArray.errors, []);
  assert.equal(fromArray.config.servers.length, 3);
  const files = fromArray.config.servers[0];
  assert.equal(files.transport, "stdio");
  assert.deepEqual(files.args, ["-y", "pkg"]);
  assert.deepEqual(files.env, { A: "1" });
  assert.equal(files.timeoutSeconds, 60, "非正 timeout 回退默认值");
  assert.equal(files.maxResultChars, 500, "maxResultChars 下限 500");
  assert.equal(files.danger, "auto");
  assert.equal(files.enabled, true);
  const docs = fromArray.config.servers[1];
  assert.equal(docs.transport, "http");
  assert.equal(docs.headers.Authorization, "Bearer x");
  assert.equal(docs.timeoutSeconds, 60);
  assert.equal(docs.connectTimeoutSeconds, 15);
  assert.equal(fromArray.config.servers[2].transport, "sse");

  const fromObject = parsePluginConfig({
    mcpServers: {
      git: { command: "git-mcp", cwd: "/tmp/work", args: ["--stdio"] },
    },
  }, { strict: true });
  assert.equal(fromObject.config.servers[0].id, "git");
  assert.equal(fromObject.config.servers[0].transport, "stdio");
  assert.equal(fromObject.config.servers[0].cwd, "/tmp/work");
});

test("parsePluginConfig 收集非法条目；strict 时抛出；拒绝数组根配置与重复 id", () => {
  const loose = parsePluginConfig({
    servers: [
      { id: "ok", command: "node" },
      { id: "bad id", command: "node" },
      { id: "nourl", transport: "http" },
      { id: "badproto", transport: "http", url: "ftp://example.com" },
      { id: "ok", command: "node" },
    ],
  });
  assert.equal(loose.config.servers.length, 1);
  assert.equal(loose.errors.length, 4);
  assert.match(loose.errors.join("\n"), /只能包含字母/);
  assert.match(loose.errors.join("\n"), /缺少 url/);
  assert.match(loose.errors.join("\n"), /只支持 http\/https/);
  assert.match(loose.errors.join("\n"), /重复/);
  assert.throws(() => parsePluginConfig({ servers: [{ transport: "stdio" }] }, { strict: true }), /缺少 id/);
  const arrayRoot = parsePluginConfig([1, 2]);
  assert.match(arrayRoot.errors.join("\n"), /必须是 JSON 对象/);
  assert.throws(() => parsePluginConfig([1, 2], { strict: true }), /必须是 JSON 对象/);
  assert.match(parsePluginConfig({ servers: "nope" }).errors.join("\n"), /servers 必须是数组/);
});

test("内置服务器保留 id 检查", () => {
  assert.deepEqual([...RESERVED_SERVER_IDS], ["github", "gitlab", "lan"]);
  assert.equal(isReservedServerId("github"), true);
  assert.equal(isReservedServerId(" GitHub "), true);
  assert.equal(isReservedServerId("lan"), true);
  assert.equal(isReservedServerId("github-remote"), false);
});

test("工具名生成：清洗字符、稳定、<=64 字符、冲突追加序号", () => {
  const used = new Set<string>();
  const a = buildToolName("my server", "list issues!", used);
  assert.equal(a, "mcp__my_server__list_issues");
  const b = buildToolName("my server", "list issues!", used);
  assert.equal(b, "mcp__my_server__list_issues_2");
  const longA = buildToolName("server", "a".repeat(100), used);
  assert.ok(longA.length <= 64);
  assert.match(longA, /_[0-9a-f]{8}$/);
  const used2 = new Set<string>();
  const long1 = buildToolName("server", "b".repeat(100), used2);
  const long2 = buildToolName("server", "b".repeat(100), used2);
  assert.notEqual(long1, long2);
  assert.ok(long2.length <= 64);
  const used3 = new Set<string>();
  assert.equal(buildToolName("srv", "c".repeat(100), used3), buildToolName("srv", "c".repeat(100), new Set()));
});

test("工具过滤与危险级别映射", () => {
  assert.equal(isToolAllowed({ allowedTools: [], blockedTools: [] }, "anything"), true);
  assert.equal(isToolAllowed({ allowedTools: ["get_*"], blockedTools: [] }, "get_issue"), true);
  assert.equal(isToolAllowed({ allowedTools: ["get_*"], blockedTools: [] }, "create_issue"), false);
  assert.equal(isToolAllowed({ allowedTools: ["get_*"], blockedTools: ["get_secret*"] }, "get_secret"), false);
  assert.equal(matchesPattern("group/*", "group/sub/proj"), true);
  assert.equal(matchesPattern("group/*", "other/proj"), false);
  assert.equal(isToolListed(["list_*", "get_*"], ["get_secret"], "list_issues"), true);
  assert.equal(isToolListed(["list_*"], [], "get_issue"), false);

  assert.equal(toolDanger("auto", { readOnlyHint: true }), "safe");
  assert.equal(toolDanger("auto", { readOnlyHint: false }), "ask");
  assert.equal(toolDanger("auto", {}), "ask");
  assert.equal(toolDanger("auto", undefined), "ask");
  assert.equal(toolDanger("safe", { readOnlyHint: false }), "safe");
  assert.equal(toolDanger("ask", { readOnlyHint: true }), "ask");
  assert.equal(toolDanger("full", {}), "full");
  assert.equal(mcpAnnotations("read", "t").readOnlyHint, true);
  assert.equal(mcpAnnotations("write", "t").readOnlyHint, false);
  assert.equal(mcpAnnotations("destructive", "t").destructiveHint, true);
});

test("inputSchema 规范化不修改原对象", () => {
  const input = { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  const out = normalizeInputSchema(input);
  assert.equal(out.$schema, undefined);
  assert.equal(out.type, "object");
  assert.deepEqual(out.required, ["a"]);
  assert.equal(input.$schema, "http://json-schema.org/draft-07/schema#");
  assert.deepEqual(normalizeInputSchema(null), { type: "object", properties: {} });
  assert.deepEqual(normalizeInputSchema({ properties: { x: { type: "number" } } }), {
    type: "object",
    properties: { x: { type: "number" } },
  });
});

test("配置脱敏与保存合并：• 值保留原密钥，改动的值生效", () => {
  const servers = parsePluginConfig({
    servers: [
      { id: "docs", transport: "http", url: "http://127.0.0.1/mcp", headers: { Authorization: "Bearer secret", "X-Trace": "on" } },
      { id: "fs", transport: "stdio", command: "node", env: { API_KEY: "k-123" } },
    ],
  }, { strict: true }).config.servers;
  const masked = maskServersForDisplay(servers);
  const text = JSON.stringify(masked);
  assert.doesNotMatch(text, /secret|k-123/);
  assert.equal(masked[0].headers.Authorization, "••••••");
  assert.equal(masked[1].env.API_KEY, "••••••");
  const merged = mergeMaskedSecrets({
    servers: [
      { id: "docs", transport: "http", url: "http://127.0.0.1/mcp2", headers: { Authorization: "••••••", "X-Trace": "changed" } },
      { id: "fs", transport: "stdio", command: "node", env: { API_KEY: "••••••", NEW: "1" } },
    ],
  }, servers);
  const parsedConfig = parsePluginConfig(merged, { strict: true }).config.servers;
  assert.equal(parsedConfig[0].url, "http://127.0.0.1/mcp2");
  assert.equal(parsedConfig[0].headers.Authorization, "Bearer secret");
  assert.equal(parsedConfig[0].headers["X-Trace"], "changed");
  assert.equal(parsedConfig[1].env.API_KEY, "k-123");
  assert.equal(parsedConfig[1].env.NEW, "1");
});

test("formatMcpResult：文本/图片/资源/结构化内容与截断", () => {
  assert.equal(formatMcpResult({ content: [{ type: "text", text: "hello" }, { type: "text", text: "world" }] }), "hello\nworld");
  const img = formatMcpResult({
    content: [
      { type: "text", text: "看看图" },
      { type: "image", mimeType: "image/png", data: Buffer.from("fake-image-bytes").toString("base64") },
      { type: "audio", mimeType: "audio/wav", data: Buffer.alloc(10).toString("base64") },
    ],
  });
  assert.match(img, /看看图/);
  assert.match(img, /\[图片，image\/png，约 16 字节，二进制内容已省略\]/);
  assert.match(img, /\[音频，audio\/wav，约 10 字节/);
  assert.doesNotMatch(img, new RegExp(Buffer.from("fake-image-bytes").toString("base64")));

  const res = formatMcpResult({
    content: [
      { type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "resource body" } },
      { type: "resource", resource: { uri: "file:///b.bin", mimeType: "application/octet-stream", blob: Buffer.alloc(20).toString("base64") } },
      { type: "resource_link", name: "Docs", uri: "https://example.com/docs", description: "说明" },
    ],
  });
  assert.match(res, /\[资源 file:\/\/\/a\.txt（text\/plain）\]\nresource body/);
  assert.match(res, /\[资源 file:\/\/\/b\.bin（application\/octet-stream）：内嵌二进制约 20 字节，内容已省略\]/);
  assert.match(res, /\[资源链接\] Docs https:\/\/example\.com\/docs（说明）/);

  assert.equal(formatMcpResult({ content: [], structuredContent: { a: 1, b: [2] } }), JSON.stringify({ a: 1, b: [2] }, null, 2));
  assert.equal(formatMcpResult(null), "(无返回内容)");
  assert.equal(formatMcpResult({ content: [] }), "(无返回内容)");
  assert.equal(formatMcpResult({ content: [{ type: "text", text: "ok" }], isError: true }), "ok");

  const long = "A".repeat(1000) + "MIDDLE" + "Z".repeat(1000);
  const cut = formatMcpResult({ content: [{ type: "text", text: long }] }, 400);
  assert.match(cut, /已截断/);
  assert.ok(cut.length < 600);
  assert.ok(cut.startsWith("A".repeat(100)));
  assert.ok(cut.endsWith("Z".repeat(100)));
  assert.equal(truncateText("short", 400), "short");
});

test("parseLineList 支持换行/逗号并去重", () => {
  assert.deepEqual(parseLineList("a\n b , a，c"), ["a", "b", "c"]);
  assert.deepEqual(parseLineList(["x", " x ", "", 3]), ["x"]);
  assert.deepEqual(parseLineList(undefined), []);
});
