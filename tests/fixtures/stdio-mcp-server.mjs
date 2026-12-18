// 测试用最小 stdio MCP 服务器：换行分隔 JSON-RPC 2.0。
import { createInterface } from "node:readline";

// 故意先打一行非 JSON 到 stdout，验证客户端会忽略而不是崩溃。
process.stdout.write("fixture non-json boot line\n");
process.stderr.write("fixture stderr ready\n");

const TOOLS = [
  {
    name: "echo",
    title: "Echo",
    description: "Echo text back",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add",
    title: "Add",
    description: "Add two numbers",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fail",
    description: "Always returns an MCP tool error",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Responds after a delay",
    inputSchema: { type: "object", properties: { ms: { type: "number" }, text: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "exit",
    description: "Exits the server process",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "write_thing",
    description: "Pretend write operation",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const pending = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function handleCall(msg) {
  const id = msg.id;
  const params = msg.params || {};
  const name = params.name;
  const args = params.arguments || {};
  if (name === "echo") return reply(id, { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] });
  if (name === "add") return reply(id, { content: [{ type: "text", text: String(Number(args.a || 0) + Number(args.b || 0)) }] });
  if (name === "fail") return reply(id, { isError: true, content: [{ type: "text", text: "boom" }] });
  if (name === "write_thing") {
    return reply(id, { content: [{ type: "text", text: JSON.stringify(args) }], structuredContent: { ok: true, args } });
  }
  if (name === "exit") {
    process.exit(1);
  }
  if (name === "slow") {
    const ms = Math.max(1, Number(args.ms ?? 300));
    const timer = setTimeout(() => {
      pending.delete(id);
      reply(id, { content: [{ type: "text", text: `slow:${args.text ?? ""}` }] });
    }, ms);
    pending.set(id, timer);
    return;
  }
  return reply(id, { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] });
}

function handle(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return;
  if (message.method === undefined) return; // 客户端对我们请求的响应（本 fixture 不发请求）
  if (message.method === "notifications/initialized") return;
  if (message.method === "notifications/cancelled") {
    const target = message.params?.requestId;
    const timer = pending.get(target);
    if (timer) {
      clearTimeout(timer);
      pending.delete(target);
    }
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params?.protocolVersion || "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "fixture-stdio", version: "0.1.0" },
    });
  }
  if (message.method === "ping") return reply(message.id, {});
  if (message.method === "tools/list") {
    const cursor = message.params?.cursor;
    if (!cursor) return reply(message.id, { tools: TOOLS.slice(0, 2), nextCursor: "page-2" });
    if (cursor === "page-2") return reply(message.id, { tools: TOOLS.slice(2) });
    return reply(message.id, { tools: [] });
  }
  if (message.method === "tools/call") return handleCall(message);
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed));
  } catch (error) {
    process.stderr.write(`fixture parse error: ${error?.message ?? error}\n`);
  }
});
