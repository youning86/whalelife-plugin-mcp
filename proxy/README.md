# WhaleLife MCP 局域网代理

把本机的多个 MCP 服务聚合为一个带访问密钥的 HTTP MCP 端点，供内网其他机器上的 WhaleLife MCP 插件连接使用。

## 快速开始（本机）

需要 Node.js 24+（与 WhaleLife 插件一致），不依赖第三方包。在插件仓库目录运行：

```sh
node proxy/server.ts
```

首次运行会在 `~/.config/whalelife-mcp-proxy/config.json` 自动生成配置（默认监听 `0.0.0.0:8790` 和一个随机访问密钥），并打印：

- 内网地址，例如 `http://192.168.1.11:8790/mcp`
- 访问密钥

默认会自动读取 OpenCode 配置 `~/.config/opencode/opencode.json` 里的本地 stdio MCP 服务（跳过 `type: "remote"` 和 `enabled: false` 的条目）。上游服务在第一次发现时并行启动，启动失败的服务只记录错误，不影响其他服务。

也可以显式指定参数：

```sh
node proxy/server.ts --host 0.0.0.0 --port 8790 --key 你的密钥
node proxy/server.ts --include browse,comfy,rea,email
node proxy/server.ts --exclude map-of-trois
node proxy/server.ts --no-opencode --config ./proxy.config.json
```

查看所有参数：`node proxy/server.ts --help`。

## 远端 WhaleLife 插件设置

在**内网其他机器**的 WhaleLife 中打开「MCP 服务器」设置页（`/plugins/mcp/`），在「局域网 MCP 代理」区域填写：

1. 勾选「启用局域网 MCP 代理连接」
2. IP / 域名：代理机器地址，例如 `192.168.1.11`（支持 `https://` 前缀）
3. 端口：默认 `8790`
4. 访问密钥：代理启动时打印/写入配置文件的密钥

保存并连接后，插件会自动发现代理聚合的服务与工具，并注册 3 个发现/调用工具：

- `mcp__lan__proxy_list_services`（只读）：列出可用服务、状态和工具数量
- `mcp__lan__proxy_list_tools`（只读）：查看某个服务的工具名、描述和参数 JSON Schema，可用 `query` 过滤、`limit` 控制数量
- `mcp__lan__proxy_call_tool`（写工具）：调用某个服务的某个工具，参数为 `{ service, tool, arguments }`

机器人先调用 `proxy_list_services` 发现服务，再调用 `proxy_list_tools` 获取工具和参数，最后用 `proxy_call_tool` 调用。代理默认使用 `discover` 模式（避免把上游几十上百个工具全部塞进模型上下文）；如在代理配置/命令行设 `mode: "all"`，则会把所有上游工具平铺暴露给客户端。

配置保存在 MCP 插件 `data/config.json` 的 `lanProxy` 字段（`enabled`、`host`、`port`、`key`）；设置页不回传明文密钥，留空保存会保留原密钥。更新插件时注意保留 `plugins/mcp/data/config.json`。

## 协议与接口

- `POST /mcp`：Streamable HTTP MCP 端点（JSON-RPC 2.0）。需要请求头 `Authorization: Bearer <密钥>`（或 `X-API-Key: <密钥>`）。
- `GET /api/services`：需要鉴权，返回各上游服务的连接状态、错误与工具名列表，便于排查。
- `GET /health`：无需鉴权，只返回代理基本信息。

代理支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`，客户端断开会中止对应上游调用；进程收到 `SIGINT`/`SIGTERM` 时关闭 HTTP 服务和所有上游子进程。

## 配置文件

默认路径 `~/.config/whalelife-mcp-proxy/config.json`，可包含：

```json
{
  "host": "0.0.0.0",
  "port": 8790,
  "key": "随机或自定义访问密钥",
  "mode": "discover",
  "discoverOpenCode": true,
  "opencodeConfig": "C:/Users/you/.config/opencode/opencode.json",
  "include": [],
  "exclude": ["map-of-trois"],
  "servers": []
}
```

`servers` 可选，格式与 MCP 插件外部服务器配置相同（如 `{ "id": "...", "transport": "stdio", "command": "...", "args": [] }`），用于补充或覆盖 OpenCode 之外的本地 MCP 服务。`include`/`exclude` 对服务 id 生效，支持 `*` 通配。

## 安全提示

- 代理必须配置访问密钥；不要把 `0.0.0.0:端口` 暴露到公网，仅在内网使用，必要时用防火墙限制来源网段。
- `proxy_call_tool` 可以调用上游工具的任意能力（浏览器、ComfyUI、逆向分析等），在 WhaleLife 中属于写工具，需要完整执行权限；只连接可信客户端。
- 以同一系统账号运行代理，才能读取本机 OpenCode 配置以及浏览器/ComfyUI 等本地服务的状态。
- 上游服务启动失败常见原因：`uvx` 不在 PATH、本地服务端口被已有进程占用（例如 `map-of-trois` 的 8765）、所需环境变量/软件未安装。可通过 `/api/services` 或代理日志查看具体错误。
