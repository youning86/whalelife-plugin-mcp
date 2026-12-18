/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { HttpTransport, McpClient } from "../src/client.ts";
import { normalizeServerConfig } from "../src/config.ts";
import {
  buildLanProxyServerConfig,
  buildLanProxyUrl,
  normalizeLanProxyConfig,
  publicLanProxyConfig,
  validateLanProxyInput,
} from "../src/lan-proxy.ts";
import {
  loadOpenCodeLocalServers,
  mergeProxyUpstreams,
  parseCliFlags,
  splitCommandLine,
  startProxyServer,
} from "../proxy/server.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-mcp-server.mjs", import.meta.url));

test("局域网代理连接配置：IP/域名/端口/密钥校验、URL 构造与密钥保留", () => {
  const defaults = normalizeLanProxyConfig({});
  assert.deepEqual(defaults, { enabled: false, host: "", port: 8790, key: "" });
  assert.deepEqual(normalizeLanProxyConfig({ enabled: true, host: " 192.168.1.12 ", port: "9000", key: " k " }), {
    enabled: true,
    host: "192.168.1.12",
    port: 9000,
    key: "k",
  });
  assert.deepEqual(publicLanProxyConfig(defaults), { enabled: false, host: "", port: 8790, hasKey: false });
  const pub = publicLanProxyConfig({ enabled: true, host: "mcp.lan", port: 8790, key: "secret" });
  assert.equal(JSON.stringify(pub).includes("secret"), false);
  assert.equal(pub.hasKey, true);

  assert.equal(buildLanProxyUrl({ host: "192.168.1.11", port: 8790 }), "http://192.168.1.11:8790/mcp");
  assert.equal(buildLanProxyUrl({ host: "mcp.example.lan", port: 8790 }), "http://mcp.example.lan:8790/mcp");
  assert.equal(buildLanProxyUrl({ host: "https://mcp.example.com", port: 9443 }), "https://mcp.example.com:9443/mcp");
  assert.equal(buildLanProxyUrl({ host: "https://example.com/prefix/", port: 9443 }), "https://example.com:9443/prefix/mcp");
  assert.equal(buildLanProxyUrl({ host: "https://example.com/prefix/mcp", port: 9443 }), "https://example.com:9443/prefix/mcp");
  assert.equal(buildLanProxyUrl({ host: "fe80::1", port: 8790 }), "http://[fe80::1]:8790/mcp");
  assert.throws(() => buildLanProxyUrl({ host: "", port: 8790 }), /请填写/);
  assert.throws(() => buildLanProxyUrl({ host: "ftp://example.com", port: 8790 }), /只支持 http\/https/);
  assert.throws(() => buildLanProxyUrl({ host: "http://", port: 8790 }), /不是合法地址/);

  const current = normalizeLanProxyConfig({ enabled: false, host: "old.lan", port: 8790, key: "keep-me" });
  const enabled = validateLanProxyInput(current, { enabled: true, host: "192.168.1.11", port: "8790", key: "" });
  assert.deepEqual(enabled, { enabled: true, host: "192.168.1.11", port: 8790, key: "keep-me" });
  const replaced = validateLanProxyInput(current, { enabled: true, host: "192.168.1.11", port: 8791, key: "new" });
  assert.equal(replaced.key, "new");
  assert.throws(() => validateLanProxyInput(current, { enabled: true, host: "", port: 8790, key: "" }), /IP\/域名/);
  assert.throws(() => validateLanProxyInput(current, { enabled: true, host: "192.168.1.11", port: 70000, key: "" }), /端口/);
  assert.throws(() => validateLanProxyInput(current, { enabled: true, host: "192.168.1.11", port: 8790, key: "", clearKey: true }), /访问密钥/);
  const cleared = validateLanProxyInput(current, { enabled: false, host: "192.168.1.11", port: 8790, key: "", clearKey: true });
  assert.equal(cleared.enabled, false);
  assert.equal(cleared.key, "");

  const extra = buildLanProxyServerConfig(enabled);
  assert.equal(extra.id, "lan");
  assert.equal(extra.transport, "http");
  assert.equal(extra.url, "http://192.168.1.11:8790/mcp");
  assert.deepEqual(extra.headers, { Authorization: "Bearer keep-me" });
  assert.equal(extra.timeoutSeconds, 300);
  assert.equal(extra.connectTimeoutSeconds, 15);
});

test("splitCommandLine 与 parseCliFlags 解析命令行", () => {
  assert.deepEqual(splitCommandLine("uvx dlb-mcp"), ["uvx", "dlb-mcp"]);
  assert.deepEqual(
    splitCommandLine('"C:\\Program Files\\nodejs\\node.exe" "D:\\my tools\\server.mjs" --flag'),
    ["C:\\Program Files\\nodejs\\node.exe", "D:\\my tools\\server.mjs", "--flag"],
  );
  assert.deepEqual(splitCommandLine(""), []);
  assert.deepEqual(parseCliFlags(["--host", "0.0.0.0", "--port=8790", "--key", "k", "--include", "a,b", "--no-opencode"]), {
    host: "0.0.0.0",
    port: 8790,
    key: "k",
    include: ["a", "b"],
    noOpencode: true,
  });
  assert.throws(() => parseCliFlags(["--port", "99999"]), /无效端口/);
  assert.throws(() => parseCliFlags(["--unknown", "x"]), /未知参数/);
});

test("loadOpenCodeLocalServers 读取本地 stdio 配置并跳过 remote/disabled", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-proxy-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, "opencode.json");
  await writeFile(file, JSON.stringify({
    mcp: {
      servers: {
        local1: { type: "local", command: "C:\\tools\\node.exe", args: [], environment: { A: "1" } },
        strcmd: { type: "local", command: '"C:\\Program Files\\node.exe" server.js --stdio', environment: { B: "2" } },
        arrcmd: { type: "local", command: ["node", "arr-server.js"], environment: {} },
        remote: { type: "remote", url: "https://example.com/mcp" },
        disabled: { type: "local", command: "node disabled.js", enabled: false },
        "no-cmd": { type: "local" },
      },
    },
  }));
  const all = loadOpenCodeLocalServers(file);
  assert.deepEqual(all.map((server) => server.id).sort(), ["arrcmd", "local1", "strcmd"]);
  const strcmd = all.find((server) => server.id === "strcmd")!;
  assert.equal(strcmd.command, "C:\\Program Files\\node.exe");
  assert.deepEqual(strcmd.args, ["server.js", "--stdio"]);
  assert.deepEqual(strcmd.env, { B: "2" });
  assert.equal(strcmd.transport, "stdio");
  assert.equal(strcmd.timeoutSeconds, 300);
  const arrcmd = all.find((server) => server.id === "arrcmd")!;
  assert.equal(arrcmd.command, "node");
  assert.deepEqual(arrcmd.args, ["arr-server.js"]);

  const filtered = loadOpenCodeLocalServers(file, { include: ["local*", "arrcmd"], exclude: ["arr*"] });
  assert.deepEqual(filtered.map((server) => server.id), ["local1"]);

  const merged = mergeProxyUpstreams(all, [normalizeServerConfig({
    id: "extra",
    transport: "stdio",
    command: process.execPath,
    args: [FIXTURE],
  })], ["local1", "extra"]);
  assert.deepEqual(merged.map((server) => server.id).sort(), ["extra", "local1"]);
  await assert.rejects(async () => loadOpenCodeLocalServers(join(dir, "missing.json")), /不存在/);
});

test("MCP 代理：鉴权、初始化、聚合工具列表、调用、错误转发与服务状态", { timeout: 15000 }, async (t) => {
  const handle = await startProxyServer({
    host: "127.0.0.1",
    port: 0,
    key: "proxy-secret",
    servers: [normalizeServerConfig({
      id: "fixture",
      name: "Fixture 服务",
      transport: "stdio",
      command: process.execPath,
      args: [FIXTURE],
      timeoutSeconds: 5,
      connectTimeoutSeconds: 5,
    })],
  });
  t.after(async () => {
    await handle.close();
  });
  const base = `http://127.0.0.1:${handle.port}`;

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const unauth = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(unauth.status, 401);
  const unauthServices = await fetch(`${base}/api/services`);
  assert.equal(unauthServices.status, 401);

  const transport = new HttpTransport({
    url: `${base}/mcp`,
    headers: { Authorization: "Bearer proxy-secret" },
  });
  const client = new McpClient(transport, { defaultTimeoutMs: 8000 });
  await client.connect({ timeoutMs: 8000 });
  assert.equal(client.serverInfo?.name, "whalelife-mcp-proxy");
  assert.match(client.instructions || "", /proxy_list_services/);

  const tools = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["proxy_call_tool", "proxy_list_services", "proxy_list_tools"]);
  assert.equal(tools.find((tool) => tool.name === "proxy_list_services")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "proxy_list_tools")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "proxy_call_tool")?.annotations?.readOnlyHint, false);

  const servicesTool = await client.callTool("proxy_list_services", {});
  assert.equal(servicesTool.isError, false);
  const servicesData = JSON.parse(servicesTool.content?.[0]?.text || "{}");
  assert.equal(servicesData.services.length, 1);
  assert.equal(servicesData.services[0].id, "fixture");
  assert.equal(servicesData.services[0].state, "ready");
  assert.equal(servicesData.services[0].toolCount, 6);
  assert.ok(servicesData.services[0].tools.includes("echo"));

  const listed = await client.callTool("proxy_list_tools", { service: "fixture" });
  assert.equal(listed.isError, false);
  const listedData = JSON.parse(listed.content?.[0]?.text || "{}");
  assert.equal(listedData.total, 6);
  assert.equal(listedData.returned, 6);
  assert.ok(listedData.tools.some((tool: any) => tool.name === "echo" && tool.inputSchema?.type === "object"));
  const filtered = await client.callTool("proxy_list_tools", { service: "fixture", query: "echo", limit: 2 });
  const filteredData = JSON.parse(filtered.content?.[0]?.text || "{}");
  assert.equal(filteredData.matched, 1);
  assert.equal(filteredData.tools[0].name, "echo");
  const limited = await client.callTool("proxy_list_tools", { service: "fixture", limit: 2 });
  const limitedData = JSON.parse(limited.content?.[0]?.text || "{}");
  assert.equal(limitedData.returned, 2);
  assert.match(limitedData.hint, /截断/);

  const called = await client.callTool("proxy_call_tool", { service: "fixture", tool: "echo", arguments: { text: "hi" } });
  assert.equal(called.isError, false);
  assert.equal(called.content?.[0]?.text, "echo:hi");

  const failed = await client.callTool("proxy_call_tool", { service: "fixture", tool: "fail" });
  assert.equal(failed.isError, true);
  const missingTool = await client.callTool("proxy_call_tool", { service: "fixture", tool: "missing" });
  assert.equal(missingTool.isError, true);
  assert.match(missingTool.content?.[0]?.text || "", /没有名为 missing 的工具/);
  const missingService = await client.callTool("proxy_call_tool", { tool: "echo" });
  assert.equal(missingService.isError, true);
  assert.match(missingService.content?.[0]?.text || "", /缺少参数 service/);

  const servicesRes = await fetch(`${base}/api/services`, { headers: { Authorization: "Bearer proxy-secret" } });
  assert.equal(servicesRes.status, 200);
  const services = await servicesRes.json();
  assert.equal(services.ok, true);
  assert.equal(services.services.length, 1);
  assert.equal(services.services[0].id, "fixture");
  assert.equal(services.services[0].state, "ready");
  assert.equal(services.services[0].toolCount, 6);

  await client.close();
});

test("MCP 代理：单个上游启动失败不影响其它服务，状态中给出错误", { timeout: 15000 }, async (t) => {
  const handle = await startProxyServer({
    host: "127.0.0.1",
    port: 0,
    key: "proxy-secret-2",
    servers: [
      normalizeServerConfig({ id: "broken", transport: "stdio", command: "definitely-missing-mcp-command-xyz", args: [], connectTimeoutSeconds: 1 }),
      normalizeServerConfig({
        id: "fixture",
        transport: "stdio",
        command: process.execPath,
        args: [FIXTURE],
        timeoutSeconds: 5,
        connectTimeoutSeconds: 5,
      }),
    ],
    mode: "all",
  });
  t.after(async () => {
    await handle.close();
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const transport = new HttpTransport({ url: `${base}/mcp`, headers: { Authorization: "Bearer proxy-secret-2" } });
  const client = new McpClient(transport, { defaultTimeoutMs: 8000 });
  await client.connect({ timeoutMs: 8000 });
  const tools = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "fixture__echo"));
  assert.equal(tools.some((tool) => tool.name.startsWith("broken__")), false);

  const servicesRes = await fetch(`${base}/api/services`, { headers: { Authorization: "Bearer proxy-secret-2" } });
  const services = await servicesRes.json();
  const broken = services.services.find((service: any) => service.id === "broken");
  assert.equal(broken.state, "error");
  assert.equal(broken.toolCount, 0);
  assert.ok(broken.error);
  const ok = services.services.find((service: any) => service.id === "fixture");
  assert.equal(ok.state, "ready");
  await client.close();
});
