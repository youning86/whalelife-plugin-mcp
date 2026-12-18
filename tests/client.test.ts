/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  HttpTransport,
  McpClient,
  SseParser,
  SseTransport,
  StdioTransport,
  resolveSpawn,
} from "../src/client.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-mcp-server.mjs", import.meta.url));

test("SseParser 支持跨块、CRLF 与多行 data", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push("event: endpoint\r\ndata: /messages?x=1\r"), []);
  assert.deepEqual(parser.push("\n\r\n"), [{ event: "endpoint", data: "/messages?x=1" }]);
  assert.deepEqual(parser.push("event: message\ndata: line1\ndata: line2\n\n: comment\n\n"), [
    { event: "message", data: "line1\nline2" },
  ]);
  assert.deepEqual(parser.push("data: plain\n\n"), [{ event: "message", data: "plain" }]);
});

test("resolveSpawn 非 Windows 原样返回；Windows 解析 .cmd 包装", () => {
  if (process.platform !== "win32") {
    assert.deepEqual(resolveSpawn("npx", ["-y", "pkg"]), { command: "npx", args: ["-y", "pkg"], windowsVerbatimArguments: false });
    return;
  }
  const cmd = resolveSpawn(process.env.ComSpec || "cmd.exe", ["/c", "exit 0"]);
  assert.match(cmd.command, /cmd\.exe$/i);
  assert.equal(cmd.windowsVerbatimArguments, false);
});

test("stdio 传输：初始化、分页工具列表、调用、错误、超时、取消与关闭", { timeout: 15000 }, async () => {
  const transport = new StdioTransport({ command: process.execPath, args: [FIXTURE] });
  const client = new McpClient(transport, { defaultTimeoutMs: 5000 });
  await client.connect({ timeoutMs: 5000 });
  assert.equal(client.serverInfo?.name, "fixture-stdio");
  assert.equal(client.protocolVersion, "2025-06-18");

  const tools = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["echo", "add", "fail", "slow", "exit", "write_thing"]);
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.ok(tools[0].inputSchema && typeof tools[0].inputSchema === "object");

  const echo = await client.callTool("echo", { text: "你好" });
  assert.equal(echo.isError, false);
  assert.equal(echo.content?.[0]?.text, "echo:你好");

  const sum = await client.callTool("add", { a: 2, b: 3 });
  assert.equal(sum.content?.[0]?.text, "5");

  const failed = await client.callTool("fail", {});
  assert.equal(failed.isError, true);
  assert.equal(failed.content?.[0]?.text, "boom");

  const written = await client.callTool("write_thing", { value: "v" });
  assert.deepEqual(written.structuredContent, { ok: true, args: { value: "v" } });

  await assert.rejects(client.callTool("slow", { ms: 300 }, { timeoutMs: 60 }), /超时/);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    client.callTool("slow", { ms: 500, text: "cancel" }, { signal: controller.signal }),
    /已取消/,
  );
  clearTimeout(timer);

  // 超时/取消后连接仍然可用。
  const again = await client.callTool("echo", { text: "again" });
  assert.equal(again.content?.[0]?.text, "echo:again");

  await client.close();
  await assert.rejects(client.callTool("echo", { text: "closed" }), /关闭|尚未连接/);
});

test("stdio 传输：进程启动失败与进程退出都会报错", { timeout: 10000 }, async () => {
  const missing = new McpClient(
    new StdioTransport({ command: "whalelife-definitely-missing-command-xyz", args: [] }),
    { defaultTimeoutMs: 2000 },
  );
  await assert.rejects(missing.connect({ timeoutMs: 3000 }), /MCP 服务进程错误|无法启动/);
  await missing.close();

  const exiting = new McpClient(new StdioTransport({ command: process.execPath, args: [FIXTURE] }), { defaultTimeoutMs: 3000 });
  await exiting.connect({ timeoutMs: 3000 });
  await assert.rejects(exiting.callTool("exit", {}), /进程已退出|连接已关闭/);
  await exiting.close();
});

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

test("Streamable HTTP：会话头、SSE 响应、服务器 ping、超时取消与会话失效重连", { timeout: 15000 }, async (t) => {
  const state = {
    initCount: 0,
    sessions: new Set<string>(),
    cancelled: [] as any[],
    pingReply: undefined as any,
  };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers.authorization !== "Bearer test-token") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (msg.method === "initialize") {
      state.initCount += 1;
      const session = `sess-${state.initCount}`;
      state.sessions.add(session);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": session });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture-http", version: "0.2.0" },
          instructions: "fixture instructions",
        },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      if (req.headers["mcp-session-id"] !== "sess-1" && req.headers["mcp-session-id"] !== "sess-2") {
        res.writeHead(400);
        res.end();
        return;
      }
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "notifications/cancelled") {
      state.cancelled.push(msg.params);
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method?.startsWith("notifications/")) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === undefined) {
      // 客户端对服务器请求的应答
      state.pingReply = msg;
      res.writeHead(202);
      res.end();
      return;
    }
    const session = String(req.headers["mcp-session-id"] || "");
    const protocol = String(req.headers["mcp-protocol-version"] || "");
    if (!state.sessions.has(session) || !protocol) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "missing session or protocol header" } }));
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "stream", description: "SSE response", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
            { name: "slow", inputSchema: { type: "object", properties: {} } },
            { name: "expire", inputSchema: { type: "object", properties: {} } },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      if (name === "stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: "srv-ping-1", method: "ping" })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "streamed" }], structuredContent: { n: 1 } },
        })}\n\n`);
        res.end();
        return;
      }
      if (name === "slow") {
        const timer = setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "late" }] } }));
        }, 500);
        timer.unref?.();
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (name === "expire") {
        if (session === "sess-1") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "session expired" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `reinitialized:${session}` }] },
        }));
        return;
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }));
  });
  const base = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const transport = new HttpTransport({ url: `${base}/mcp`, headers: { Authorization: "Bearer test-token" } });
  const client = new McpClient(transport, { defaultTimeoutMs: 5000 });
  await client.connect({ timeoutMs: 5000 });
  assert.equal(client.serverInfo?.name, "fixture-http");
  assert.equal(client.serverInfo?.version, "0.2.0");
  assert.equal(client.protocolVersion, "2025-06-18");
  assert.equal(client.instructions, "fixture instructions");
  assert.equal(transport.sessionId, "sess-1");

  const tools = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["stream", "slow", "expire"]);
  assert.equal(tools[0].annotations?.readOnlyHint, true);

  const streamed = await client.callTool("stream", {});
  assert.equal(streamed.content?.[0]?.text, "streamed");
  assert.deepEqual(streamed.structuredContent, { n: 1 });
  await delay(40);
  assert.equal(state.pingReply?.id, "srv-ping-1", "客户端应回应服务器发来的 ping 请求");
  assert.deepEqual(state.pingReply?.result, {});

  await assert.rejects(client.callTool("slow", {}, { timeoutMs: 60 }), /超时/);
  await delay(80);
  assert.ok(state.cancelled.some((item) => item.reason === "timeout"), "超时应发送 notifications/cancelled");

  const expired = await client.callTool("expire", {});
  assert.equal(expired.content?.[0]?.text, "reinitialized:sess-2");
  assert.equal(state.initCount, 2, "会话 404 后应重新 initialize 一次并重试");
  assert.equal(transport.sessionId, "sess-2");
  await client.close();
});

test("旧版 HTTP+SSE：endpoint 发现、POST 请求、SSE 响应、超时取消与关闭", { timeout: 15000 }, async (t) => {
  const streams = new Set<ServerResponse>();
  const state = { cancelled: [] as any[], posts: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.headers.authorization !== "Bearer sse-token") {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("event: endpoint\ndata: /messages?sessionId=sse-1\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (url.searchParams.get("sessionId") !== "sse-1") {
        res.writeHead(401);
        res.end();
        return;
      }
      state.posts += 1;
      res.writeHead(202);
      res.end();
      if (msg.method === "notifications/cancelled") {
        state.cancelled.push(msg.params);
        return;
      }
      if (msg.method === undefined || msg.id === undefined) return;
      const push = (payload: unknown) => {
        const frame = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const stream of streams) stream.write(frame);
      };
      if (msg.method === "initialize") {
        push({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture-sse", version: "0.3.0" },
          },
        });
      } else if (msg.method === "tools/list") {
        push({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
              { name: "slow", inputSchema: { type: "object", properties: {} } },
            ],
          },
        });
      } else if (msg.method === "tools/call") {
        if (msg.params?.name === "slow") {
          const timer = setTimeout(() => push({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "late" }] } }), 500);
          timer.unref?.();
        } else {
          push({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: `sse:${msg.params?.arguments?.text ?? ""}` }] },
          });
        }
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const base = await listen(server);
  t.after(async () => {
    for (const stream of streams) stream.end();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const transport = new SseTransport({ url: `${base}/sse`, headers: { Authorization: "Bearer sse-token" } });
  const client = new McpClient(transport, { defaultTimeoutMs: 5000 });
  await client.connect({ timeoutMs: 5000 });
  assert.equal(client.serverInfo?.name, "fixture-sse");
  assert.equal(client.serverInfo?.version, "0.3.0");

  const tools = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["echo", "slow"]);
  assert.equal(tools[0].annotations?.readOnlyHint, true);

  const echo = await client.callTool("echo", { text: "hi" });
  assert.equal(echo.content?.[0]?.text, "sse:hi");

  await assert.rejects(client.callTool("slow", {}, { timeoutMs: 60 }), /超时/);
  await delay(80);
  assert.ok(state.cancelled.some((item) => item.reason === "timeout"), "SSE 请求超时应发送 cancelled 通知");
  assert.ok(state.posts >= 4);

  await client.close();
  await assert.rejects(client.callTool("echo", { text: "closed" }), /关闭|尚未连接/);
});
