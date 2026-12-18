/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { normalizeServerConfig, parsePluginConfig } from "../src/config.ts";
import { McpHub } from "../src/hub.ts";
import type { ToolDefinitionLike } from "../shared/context.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-mcp-server.mjs", import.meta.url));

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function toolSink() {
  const entries = new Map<string, ToolDefinitionLike>();
  const disposed: string[] = [];
  return {
    entries,
    disposed,
    sink: {
      register(tool: ToolDefinitionLike): () => void {
        if (entries.has(tool.name)) throw new Error(`工具重名：${tool.name}`);
        entries.set(tool.name, tool);
        return () => {
          disposed.push(tool.name);
          if (entries.get(tool.name) === tool) entries.delete(tool.name);
        };
      },
    },
  };
}

function fixtureConfig(overrides: Record<string, unknown> = {}) {
  return normalizeServerConfig({
    id: "fixture",
    transport: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    timeoutSeconds: 5,
    connectTimeoutSeconds: 5,
    ...overrides,
  });
}

test("内置服务器注册：工具前缀/权限映射/调用/未配置与错误状态/注销", async () => {
  const t = toolSink();
  const state: any = {
    enabled: true,
    configured: true,
    throwOnList: false,
    throwOnCall: false,
    tools: [
      { name: "read", title: "Read", description: "读取内容", inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } },
      { name: "fail", description: "写入工具", annotations: { readOnlyHint: false } },
    ],
    calls: [],
  };
  const server: any = {
    info: { id: "github", name: "GitHub", version: "0.1.0" },
    async status() {
      return { enabled: state.enabled, configured: state.configured, detail: `${state.enabled}/${state.configured}` };
    },
    async listTools() {
      if (state.throwOnList) throw new Error("列表读取失败");
      return state.tools;
    },
    async callTool(name: string, args: any) {
      state.calls.push({ name, args });
      if (state.throwOnCall) throw new Error("RPC 已断开");
      if (name === "fail") return { isError: true, content: [{ type: "text", text: "bad args" }] };
      return { content: [{ type: "text", text: `github:${name}:${JSON.stringify(args)}` }] };
    },
  };
  const hub = new McpHub({ config: { servers: [] }, tools: t.sink, logger: silentLogger });
  const dispose = hub.registerBuiltin(server);
  await hub.waitForIdle();

  let snap = await hub.snapshot();
  assert.equal(snap.servers.length, 1);
  assert.equal(snap.servers[0].id, "github");
  assert.equal(snap.servers[0].source, "builtin");
  assert.equal(snap.servers[0].state, "ready");
  assert.equal(snap.servers[0].toolCount, 2);
  assert.deepEqual([...t.entries.keys()].sort(), ["mcp__github__fail", "mcp__github__read"]);

  const read = t.entries.get("mcp__github__read")!;
  assert.equal(read.danger, "safe");
  assert.match(read.description, /读取内容/);
  assert.match(read.description, /GitHub/);
  assert.equal((read.schema as any).type, "object");
  const write = t.entries.get("mcp__github__fail")!;
  assert.equal(write.danger, "ask");

  const signal = new AbortController().signal;
  assert.equal(await read.run({ q: 1 }, { permission: "ask", signal }), 'github:read:{"q":1}');
  assert.deepEqual(state.calls[0], { name: "read", args: { q: 1 } });
  assert.equal(await write.run({}, { permission: "ask", signal }), JSON.stringify({ ok: false, error: "bad args" }));

  // 服务器抛错不能逃出 run（否则会触发插件故障切割），应返回错误 JSON。
  state.throwOnCall = true;
  const failed = await read.run({ q: 2 }, { permission: "ask" });
  assert.equal(typeof failed, "string");
  assert.deepEqual(JSON.parse(failed as string), { ok: false, error: "RPC 已断开" });
  state.throwOnCall = false;

  // 未配置状态：不暴露工具，页面能看到原因。
  state.configured = false;
  await hub.builtinChanged("github");
  assert.equal(t.entries.size, 0);
  assert.ok(t.disposed.includes("mcp__github__read"));
  snap = await hub.snapshot();
  assert.equal(snap.servers[0].state, "unconfigured");
  assert.equal(snap.servers.some((s) => s.toolCount > 0), false);

  // 重新配置后刷新失败：进入 error 状态、不注册工具。
  state.configured = true;
  state.throwOnList = true;
  await hub.builtinChanged("github");
  snap = await hub.snapshot();
  assert.equal(snap.servers[0].state, "error");
  assert.match(snap.servers[0].error || "", /列表读取失败/);
  assert.equal(t.entries.size, 0);

  // 恢复后工具重新出现。
  state.throwOnList = false;
  await hub.builtinChanged("github");
  assert.deepEqual([...t.entries.keys()].sort(), ["mcp__github__fail", "mcp__github__read"]);

  // 重复注册同 id 报错；注销后工具被移除。
  assert.throws(() => hub.registerBuiltin(server), /重复/);
  dispose();
  await hub.waitForIdle();
  assert.equal(t.entries.size, 0);
  snap = await hub.snapshot();
  assert.equal(snap.servers.length, 0);
  await hub.close();
});

test("外部 stdio 服务器：等待就绪、注册工具、调用与取消、改配置重连、保留 id 校验", { timeout: 20000 }, async () => {
  const t = toolSink();
  const servers = [
    fixtureConfig({ allowedTools: ["echo", "write_thing", "slow", "fail"], maxResultChars: 500 }),
  ];
  const hub = new McpHub({ config: { servers }, tools: t.sink, logger: silentLogger });
  hub.start();
  await hub.waitForIdle();

  let snap = await hub.snapshot();
  assert.equal(snap.servers.length, 1);
  assert.equal(snap.servers[0].id, "fixture");
  assert.equal(snap.servers[0].source, "external");
  assert.equal(snap.servers[0].transport, "stdio");
  assert.equal(snap.servers[0].state, "ready");
  assert.equal(snap.servers[0].serverInfo?.name, "fixture-stdio");
  assert.equal(snap.servers[0].toolCount, 4);
  assert.deepEqual(snap.servers[0].tools.map((tool) => tool.tool).sort(), ["echo", "fail", "slow", "write_thing"]);
  assert.deepEqual([...t.entries.keys()].sort(), [
    "mcp__fixture__echo",
    "mcp__fixture__fail",
    "mcp__fixture__slow",
    "mcp__fixture__write_thing",
  ]);
  assert.equal(t.entries.get("mcp__fixture__echo")!.danger, "safe");
  assert.equal(t.entries.get("mcp__fixture__fail")!.danger, "ask");
  assert.equal(t.entries.get("mcp__fixture__write_thing")!.danger, "ask");

  const echo = t.entries.get("mcp__fixture__echo")!;
  assert.equal(await echo.run({ text: "hi" }, { permission: "ask", signal: new AbortController().signal }), "echo:hi");
  const failed = t.entries.get("mcp__fixture__fail")!;
  assert.deepEqual(JSON.parse((await failed.run({}, {})) as string), { ok: false, error: "boom" });
  const wrote = t.entries.get("mcp__fixture__write_thing")!;
  assert.deepEqual(JSON.parse((await wrote.run({ value: "v" }, {})) as string), { value: "v" });

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 25);
  const slow = t.entries.get("mcp__fixture__slow")!;
  const cancelled = await slow.run({ ms: 800 }, { signal: controller.signal });
  clearTimeout(abortTimer);
  assert.deepEqual(JSON.parse(cancelled as string), { ok: false, error: "已取消" });

  // 改配置：只留 echo，danger 改为 safe，并重连。
  await hub.applyExternalConfig({
    servers: [{ ...fixtureConfig(), danger: "safe", allowedTools: ["echo"] }],
  });
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.equal(snap.servers[0].state, "ready");
  assert.equal(snap.servers[0].toolCount, 1);
  assert.deepEqual([...t.entries.keys()], ["mcp__fixture__echo"]);
  assert.equal(t.entries.get("mcp__fixture__echo")!.danger, "safe");

  // 外部配置占用保留 id：进入 error 状态，不连接、不暴露工具。
  await hub.applyExternalConfig({
    servers: [normalizeServerConfig({ id: "github", transport: "http", url: "http://127.0.0.1:9/mcp" })],
  });
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.equal(snap.servers[0].id, "github");
  assert.equal(snap.servers[0].state, "error");
  assert.match(snap.servers[0].error || "", /保留名/);
  assert.equal(t.entries.size, 0);

  await hub.close();
  assert.equal(t.entries.size, 0);
});

test("额外服务器（局域网代理客户端）：不改写外部 servers 配置、独立注册工具、可更新与关闭", async () => {
  const t = toolSink();
  const holders: any[] = [];
  const createClient = (_config: any, handlers: any) => {
    holders.push(handlers);
    return {
      serverInfo: { name: "whalelife-mcp-proxy", version: "0.1.0" },
      protocolVersion: "2025-06-18",
      async connect() {},
      async listTools() {
        return [
          { name: "audio__transcribe", description: "转写音频", annotations: { readOnlyHint: true } },
          { name: "comfy__generate", description: "生成图片", annotations: { readOnlyHint: false } },
        ];
      },
      async callTool(name: string, args: unknown) {
        return { content: [{ type: "text", text: `lan:${name}:${JSON.stringify(args)}` }], isError: false };
      },
      async close() {},
    };
  };
  const extra = normalizeServerConfig({
    id: "lan",
    name: "局域网 MCP 代理",
    transport: "http",
    url: "http://192.168.1.11:8790/mcp",
    headers: { Authorization: "Bearer top-secret-key" },
    timeoutSeconds: 60,
    connectTimeoutSeconds: 5,
  });
  const hub = new McpHub({
    config: { servers: [] },
    extraServers: [extra],
    tools: t.sink,
    logger: silentLogger,
    createClient,
  });
  hub.start();
  await hub.waitForIdle();

  let snap = await hub.snapshot();
  const lan = snap.servers.find((server) => server.id === "lan");
  assert.ok(lan);
  assert.equal(lan.source, "external");
  assert.equal(lan.name, "局域网 MCP 代理");
  assert.equal(lan.state, "ready");
  assert.equal(lan.toolCount, 2);
  assert.deepEqual([...t.entries.keys()].sort(), ["mcp__lan__audio_transcribe", "mcp__lan__comfy_generate"]);
  assert.equal(t.entries.get("mcp__lan__audio_transcribe")!.danger, "safe");
  assert.equal(t.entries.get("mcp__lan__comfy_generate")!.danger, "ask");
  assert.equal(await t.entries.get("mcp__lan__audio_transcribe")!.run({ file: "a.wav" }, {}), 'lan:audio__transcribe:{"file":"a.wav"}');
  assert.deepEqual(hub.rawServers(), [], "代理连接不写入用户外部服务器列表");
  assert.deepEqual(snap.config.servers, [], "快照外部配置不包含代理密钥");
  assert.equal(JSON.stringify(snap).includes("top-secret-key"), false);

  // 保存外部服务器配置不会丢掉额外服务器
  await hub.applyExternalConfig({ servers: [] });
  await hub.waitForIdle();
  assert.ok((await hub.snapshot()).servers.some((server) => server.id === "lan" && server.state === "ready"));

  // 更新代理配置为空（页面停用代理）：旧工具被卸载
  await hub.setExtraServers([]);
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.equal(snap.servers.some((server) => server.id === "lan"), false);
  assert.equal(t.entries.size, 0);
  await hub.close();
});

test("外部服务器：注册失败不阻断其它工具、断线回调更新状态、连接报错入快照", async () => {
  const t = toolSink();
  // 先占住一个会导致冲突的工具名。
  const blocker = t.sink.register({
    name: "mcp__fake__echo",
    description: "other plugin",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: () => "blocker",
  });
  const holders: any[] = [];
  const clientState: any = {
    tools: [
      { name: "echo", description: "echo", annotations: { readOnlyHint: true } },
      { name: "other", description: "other" },
    ],
    connectError: undefined,
    calls: [],
  };
  const createClient = (_config: any, handlers: any) => {
    holders.push(handlers);
    const client = {
      serverInfo: { name: "fake", version: "1.0.0" },
      protocolVersion: "2025-06-18",
      async connect() {
        if (clientState.connectError) throw clientState.connectError;
      },
      async listTools() {
        return clientState.tools;
      },
      async callTool(name: string, args: unknown) {
        clientState.calls.push({ name, args });
        return { content: [{ type: "text", text: `called:${name}` }], isError: false };
      },
      async close() {},
    };
    return client;
  };
  const configFor = (id: string) => parsePluginConfig({
    servers: [{ id, transport: "http", url: "http://127.0.0.1:1/mcp", connectTimeoutSeconds: 1, timeoutSeconds: 1 }],
  }, { strict: true }).config;

  const hub = new McpHub({ config: configFor("fake"), tools: t.sink, logger: silentLogger, createClient });
  await hub.start();
  await hub.waitForIdle();

  let snap = await hub.snapshot();
  assert.equal(snap.servers[0].state, "ready");
  assert.equal(snap.servers[0].toolCount, 1, "冲突的 echo 未注册，其它工具照常注册");
  assert.deepEqual([...t.entries.keys()], ["mcp__fake__echo", "mcp__fake__other"]);
  assert.equal(snap.skipped.length, 1);
  assert.equal(snap.skipped[0].name, "mcp__fake__echo");
  assert.match(snap.skipped[0].error, /重名/);
  assert.equal(await t.entries.get("mcp__fake__other")!.run({}, {}), "called:other");

  // 移除冲突后重新应用配置，被跳过的工具恢复注册。
  blocker();
  await hub.applyExternalConfig(configFor("fake"));
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.equal(snap.skipped.length, 0);
  assert.equal(await t.entries.get("mcp__fake__echo")!.run({}, {}), "called:echo");

  // 模拟插件进程断线回调：状态变 error，相关工具被卸载。
  holders.at(-1).onClose(new Error("进程崩溃"));
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.equal(snap.servers[0].state, "error");
  assert.match(snap.servers[0].error || "", /连接已断开：进程崩溃/);
  assert.equal(t.entries.size, 0);

  // 连接失败：状态 error，带上原因。
  clientState.connectError = new Error("connect refused");
  await hub.applyExternalConfig(configFor("broken"));
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.equal(snap.servers[0].id, "broken");
  assert.equal(snap.servers[0].state, "error");
  assert.match(snap.servers[0].error || "", /connect refused/);
  assert.equal(t.entries.size, 0);

  // 快照不包含外部 headers/env 明文。
  const secretConfig = parsePluginConfig({
    servers: [{ id: "secured", transport: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer super-secret" } }],
  }, { strict: true }).config;
  clientState.connectError = new Error("nope");
  await hub.applyExternalConfig(secretConfig);
  await hub.waitForIdle();
  snap = await hub.snapshot();
  assert.doesNotMatch(JSON.stringify(snap), /super-secret/);
  await hub.close();
  assert.equal(t.entries.size, 0);
});
