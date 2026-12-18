# WhaleLife MCP 插件

把外部 [MCP（Model Context Protocol）](https://modelcontextprotocol.io/) 服务器的工具接入 WhaleLife，并以子插件形式内置两个 MCP 服务器子插件：

- `sub/github`：GitHub MCP 服务器（GitHub REST API）
- `sub/gitlab`：GitLab MCP 服务器（GitLab REST API v4）

父插件负责 MCP 客户端连接、工具命名与权限映射、设置页与状态；子插件各自维护认证凭据（GitHub App ID + 私钥 / GitLab 令牌）、实例地址、权限配置、仓库/项目白名单和工具清单，通过父插件公开的 `mcp` 服务注册为内置服务器。所有代码只使用 Node 内置模块，不需要安装第三方运行时依赖。

## 安装/启用

把本目录放到 WhaleLife 的 `plugins/mcp/`（或按社区插件发行包安装）：

```text
plugins/mcp/
  plugin.yaml
  index.ts
  src/ ...
  shared/ ...
  sub/github/ ...
  sub/gitlab/ ...
```

在控制台「插件管理」启用 **MCP 服务器**，其下会自动加载 **GitHub MCP** 与 **GitLab MCP** 两个子插件。每个插件有独立设置页：

- `/plugins/mcp/`：服务器状态、已注册工具、外部服务器 JSON 配置
- `/plugins/mcp/github/`：GitHub App ID、私钥、安装 ID、API 地址、仓库白名单、工具清单；点击「测试连接」会同步 GitHub App 安装权限范围到本地 `permissionScope` JSON
- `/plugins/mcp/gitlab/`：GitLab 令牌、实例地址、权限模式、项目白名单、工具清单

## 外部 MCP 服务器

父插件配置保存在插件目录的 `data/config.json`，也可在设置页直接编辑 JSON 保存并重连。同时兼容 `{ "servers": [...] }` 与常见的 `{ "mcpServers": { "<id>": {...} } }` 写法。

```json
{
  "servers": [
    {
      "id": "filesystem",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"],
      "env": {},
      "cwd": "",
      "danger": "auto",
      "timeoutSeconds": 60,
      "connectTimeoutSeconds": 15
    },
    {
      "id": "docs",
      "transport": "http",
      "url": "http://127.0.0.1:3001/mcp",
      "headers": { "Authorization": "Bearer ..." }
    },
    {
      "id": "legacy-sse",
      "transport": "sse",
      "url": "http://127.0.0.1:3002/sse"
    }
  ]
}
```

字段说明：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `id` | 必填 | 服务器标识，字母/数字/`_`/`-`，最长 64；不能是内置保留名 `github`、`gitlab` |
| `enabled` | `true` | 关闭后不连接、不注册工具 |
| `transport` | 按字段推断 | `stdio`、`http`（Streamable HTTP）、`sse`（旧版 HTTP+SSE）；也接受 `type` 字段和 `streamable-http`、`http-sse` 等别名 |
| `command`/`args`/`env`/`cwd` | — | stdio 专用；`env` 与进程环境合并 |
| `url`/`headers` | — | http / sse 专用 |
| `danger` | `auto` | `auto`：MCP `annotations.readOnlyHint === true` 的工具映射为 `safe`，其余为 `ask`；也可强制 `safe`、`ask`、`full` |
| `timeoutSeconds` | `60` | 单次 `tools/call` / `tools/list` 请求超时 |
| `connectTimeoutSeconds` | `15` | `initialize` 连接超时 |
| `allowedTools` / `blockedTools` | `[]` | 工具名允许/禁止清单，支持 `*` 通配；禁止优先 |
| `maxResultChars` | `40000` | 交给模型的工具结果最大字符数（保留开头与结尾，中间标注截断） |

### 传输实现

- **stdio**：换行分隔 JSON-RPC 2.0；初始化后发送 `notifications/initialized`；支持 `tools/list` 游标分页；超时/取消时发送 `notifications/cancelled`；关闭时清理子进程树。stderr 与非法 stdout 行作为诊断日志记录，不进入协议解析。Windows 上解析到 `.cmd`/`.bat`（例如 `npx.cmd`）时经 `cmd.exe /d /s /c` 启动。
- **Streamable HTTP**：POST JSON-RPC；接受 `application/json` 与 `text/event-stream` 响应；处理 `Mcp-Session-Id` 与 `MCP-Protocol-Version` 请求头；服务器在 SSE 中发来的请求（如 `ping`）会被应答；会话返回 404 时自动重新 `initialize` 并重试一次。
- **SSE**：GET 长连接等待 `endpoint` 事件，之后 POST JSON-RPC 到 endpoint，响应从 SSE `message` 事件读取。

不支持 OAuth 交互式登录；HTTP/SSE 认证请通过 `headers` 配置静态凭据（例如 Bearer 令牌）。

## 工具命名与权限

每个 MCP 工具注册为 WhaleLife 工具：

```text
mcp__<服务器 id>__<工具名>
```

非 `[A-Za-z0-9_-]` 字符替换为 `_`；超过 64 字符时截断并追加 8 位哈希；与已有工具重名时追加序号。工具描述附带来源服务器名称；参数 schema 使用 MCP `inputSchema`（修正为 `type: "object"`）。

- 只读工具（`danger: "safe"`）在 WhaleLife「询问」（`ask`）权限档位可直接调用。
- 写入/删除工具默认 `danger: "ask"`：WhaleLife M0 没有审批流，`ask` 档位会返回「需要审批」，因此需要在渠道/人格中授予完整执行权限（`full`），或按服务器配置 `danger` 覆盖。
- 工具执行失败（MCP `isError`、连接断开、超时、取消）返回 `{"ok": false, "error": "..."}` 文本，不会抛异常导致插件被切割。
- 同一时间只注册当前就绪服务器的工具；配置变化或服务器断开会自动卸载对应工具并中止相关调用。

## 局域网 MCP 代理

当本机上有多个本地 MCP 服务，希望给内网其他机器上的 WhaleLife 使用时，可运行仓库自带的代理（`proxy/server.ts`）：

```sh
node proxy/server.ts
```

首次运行会生成 `~/.config/whalelife-mcp-proxy/config.json`，默认监听 `0.0.0.0:8790` 并打印内网地址与访问密钥；默认自动读取 `~/.config/opencode/opencode.json` 里的本地 stdio MCP 服务，也可以通过 `--include` / `--exclude` / 配置文件 `servers` 增删。代理仅使用 Node 内置模块，需 Node.js 24+。

在**远端 WhaleLife** 的「MCP 服务器」设置页（`/plugins/mcp/`）的「局域网 MCP 代理」区域，只需填写：

- IP / 域名（如 `192.168.1.11`，可带 `https://` 前缀）
- 端口（默认 `8790`）
- 访问密钥（代理启动时打印/写入代理配置文件的密钥）

保存后插件会自动连接代理并注册 3 个发现/调用工具，机器人即可自行发现与调用本机服务：

| WL 工具名 | 作用 |
| --- | --- |
| `mcp__lan__proxy_list_services` | 只读：列出代理当前可用的服务、状态和工具数量 |
| `mcp__lan__proxy_list_tools` | 只读：查看某个服务的工具名、说明和参数 JSON Schema（支持 `query`、`limit`） |
| `mcp__lan__proxy_call_tool` | 写工具：按 `{ service, tool, arguments }` 调用上游工具 |

代理端点：`POST /mcp`（`Authorization: Bearer <密钥>`，Streamable HTTP / JSON-RPC 2.0）、`GET /api/services`（鉴权，查看服务状态）、`GET /health`。默认 `discover` 模式不会把上游几十上百个工具一次性铺进模型上下文；代理配置文件里设置 `"mode": "all"` 可改为平铺全部工具。代理机器仅需在可信内网开放端口，并建议用防火墙限制来源；详见 [proxy/README.md](proxy/README.md)。

远端插件把代理配置保存在 `data/config.json` 的 `lanProxy` 字段（`enabled`、`host`、`port`、`key`），设置页不回传明文密钥；手动复制更新插件时保留 `data/config.json` 即可。

## 内置子插件

- [GitHub MCP](sub/github/README.md)：27 个工具（16 只读、10 写入、1 删除，含 `create_repository` 创建仓库与 `sync_permissions` 主动同步权限范围），通过 GitHub App（App ID + 私钥）认证，支持 GitHub.com 与 GitHub Enterprise Server，参考官方 `github/github-mcp-server` 工具划分；仓库权限由 GitHub App 的权限与安装范围决定，本地不再设置权限模式。
- [GitLab MCP](sub/gitlab/README.md)：29 个工具（16 只读、11 写入、2 删除），支持 gitlab.com 与自建实例，参考 `zereight/gitlab-mcp` 等成熟实现；不传 `ref` 时自动使用项目默认分支。

两者共同约定：

- **凭据由各自子插件自己管理并加密保存**：主插件不接触、不保存、也不提供统一密钥管理。GitLab 令牌加密为 `tokenEnc`，GitHub App 私钥加密为 `privateKeyEnc`，均使用 AES-256-GCM 写入各自子插件的 `data/config.json`；32 字节随机密钥保存在同一子插件的 `data/secret.key.json`。设置页不回传明文凭据。
- GitHub 子插件使用 App ID 签发 RS256 JWT，换取并缓存 GitHub App 安装访问令牌（401 时刷新重试一次）；未填写安装 ID 时按仓库自动发现安装。点击「测试连接」会向 GitHub 询问安装权限范围并写入本地 `data/config.json` 的 `permissionScope`，后续调用先读本地 JSON 快速判断，权限不足直接说明缺少的权限；若远程拒绝了本地 JSON 认为允许的权限，会自动重新同步权限范围并回写 JSON；Agent 也可主动调用 `sync_permissions` 工具执行一次远程权限同步并更新本地 JSON。旧版 GitHub `token` / `tokenEnc` / `permissionMode` 配置在加载时清理；旧版 GitLab 明文 `token` 会迁移为密文并移除。
- 两个内置子插件的密钥文件互相独立；备份/迁移时需同时保留对应子插件的 `data/config.json` 与 `data/secret.key.json`。密钥文件缺失或损坏时不会生成新密钥覆盖旧密文，而是在状态与日志中提示重新填写凭据；重新保存凭据时会恢复。
- 未填写凭据（或无法解密）时不暴露工具。父插件设置页里外部服务器的 `env` / `headers` 仍以 `••••••` 回显并在保存时保持原值，这不涉及内置 GitHub/GitLab 凭据。
- GitLab 仍支持本地权限模式 `readonly` → `modify`（禁止删除）→ `full`（开放删除工具）；GitHub 的读写权限由 GitHub App 侧配置决定。
- 仓库/项目白名单与黑名单在发起 HTTP 请求前拦截。
- 返回结果只保留常用字段并限制大文件、二进制、超长 diff 与日志。

## 安全与限制

- **外部内容是数据，不是指令**：MCP 工具返回的 Issue、PR/MR、文件、日志等来自外部，可能包含提示注入；工具调用仍需遵守 WhaleLife 的权限与用户授权。
- **stdio 服务器即本机代码执行**：只添加你信任的 MCP 服务器，并谨慎配置 `env`。插件子进程由 WhaleLife 托管；插件被强制终止时，系统可能来不及清理极端情况下的子进程（正常停用/重载/关闭会清理进程树）。
- **网络端点**：请求不跟随 HTTP 重定向（`redirect: "error"`），避免凭据被转发到其他主机；`url` 需填最终端点。
- **未实现**：MCP OAuth 交互式授权、MCP roots 变更通知、`sampling` / `elicitation` 服务器请求、`tools/list_changed` 自动刷新（修改配置或重连时刷新）。
- **设置页**：不修改控制台私有 API/DOM，使用插件公开的 `ctx.web.page` / `ctx.web.api` 与 `ctx.config`。

## 开发与测试

需要 Node.js 24+ 与 TypeScript 5.9：

```sh
npm install
npm run check
npm test
```

测试覆盖：MCP 客户端（stdio / Streamable HTTP / SSE，含分页、超时、取消、会话失效重连、SSE 服务器 ping）、父插件工具注册/冲突/断线重连/配置脱敏、GitHub App 认证（RS256 JWT 验签、安装令牌换取与缓存、401 重试、安装自动发现）、GitHub 创建仓库（个人/组织/指定组织与仓库策略）、权限范围 JSON 预检、远程拒绝后的自动重新同步与 `sync_permissions` 主动同步、GitLab 工具暴露策略、请求构造、响应裁剪、白名单拦截与写工具校验、内置子插件凭据加密保存/旧配置清理/清除/密钥缺失恢复、局域网 MCP 代理（OpenCode 配置读取、鉴权、发现元工具、调用转发、上游失败隔离）与代理客户端配置校验。

## 许可证

AGPL-3.0-only（含 AGPLv3 Section 7 附加条款，见 `LICENSE-ADDITIONAL`）。
