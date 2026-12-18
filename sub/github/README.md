# GitHub MCP（MCP 插件内置子插件）

内置的 GitHub MCP 服务器：通过 **GitHub App（App ID + 私钥）** 认证，直接用 GitHub REST API 工作，不依赖外部二进制或第三方 npm 包。功能划分参考官方 [github/github-mcp-server](https://github.com/github/github-mcp-server) 的 repos / issues / pull_requests / actions 工具集，并提供仓库白名单与工具过滤等可选限制。

## 使用

1. 在 GitHub 上创建并配置 GitHub App：
   - 在 **Settings → Developer settings → GitHub Apps → New GitHub App** 创建 App；
   - 在 App 的 **Permissions & events** 中按需授予仓库权限（如 Contents、Issues、Pull requests、Actions 等，至少需要 Metadata 读取权限；如需 `create_repository`，授予 **Repository creation: Read & write** 或 **Administration: Read & write**）；
   - 在 **Install App** 中把 App 安装到需要的账号/组织，并选择可访问的仓库；
   - 在 App 设置页的 **About** 区域查看数字 **App ID**；
   - 在 **Private keys** 中生成并下载私钥（`.pem` 文件）。
2. 在 WhaleLife 插件管理里启用父插件 **MCP 服务器**，打开它下面的 **GitHub MCP** 子插件页（`/plugins/mcp/github/`）。
3. 填写并保存：
   - **GitHub App ID**：数字 App ID（不是 Client ID，也不是安装 ID）；
   - **GitHub App 私钥（PEM）**：粘贴下载的完整 PEM 内容（支持 RSA 私钥，可以是 `BEGIN RSA PRIVATE KEY` 或 `BEGIN PRIVATE KEY` 格式，也支持单行 `\n` 转义）；
   - **安装 ID（installationId，可选）**：留空时按仓库自动发现安装；如果 App 有多个安装、又要使用 `search_repositories` 这类非仓库工具，请填写要使用的安装 ID；
   - github.com 的 API 地址保持 `https://api.github.com`；GitHub Enterprise Server 填 `https://<host>/api/v3`。
4. 点击「测试连接」验证 App JWT、安装列表与安装访问令牌换取，同时向 GitHub 询问当前安装的权限范围并同步写入本地 `data/config.json` 的 `permissionScope`。
5. 开启会话/渠道的完整执行权限以调用写入工具。

仓库的读写权限完全由 **GitHub App 在 GitHub 侧配置的权限与安装范围** 决定，本子插件不再提供 `readonly` / `modify` / `full` 本地权限模式。`allowedRepos` / `blockedRepos` 与 `allowedTools` / `blockedTools` 只是可选的额外收窄限制。

## 权限范围与本地 JSON 预检

- 点击「测试连接」时，插件通过 App JWT 调用 `GET /app/installations`（或 `GET /app/installations/{installation_id}`）读取当前安装的账号、仓库选择范围（`all` / `selected`）和已授予权限，返回详情包含形如 `contents=write, issues=read ...` 的权限摘要，并同步落盘到 `data/config.json` 的 `permissionScope` 字段（含 `installationId`、`account`、`accountType`、`repositorySelection`、`permissions`、`checkedAt`，不含任何私钥）。
- 后续调用工具时直接读取本地 `permissionScope.permissions` 做快速预检：
  - 权限范围内：正常调用 GitHub API；
  - 不在范围内：直接返回缺少的权限（如 `需要 Issues Write`）与当前已授予权限，不发起远程请求；
  - 本地 JSON 还没有权限字段（尚未测试连接）：不武断拦截，由 GitHub API 返回真实结果。
- 如果本地 JSON 认为某项权限允许，但 GitHub 以 `403 Resource not accessible by integration` 拒绝，插件判定远程权限发生变动，会**自动重新向 GitHub 同步权限范围**并写回 `data/config.json`，然后再次判断：新权限不足则直接说明缺少哪项权限；新权限仍允许则说明并非权限范围缺失（检查仓库是否在 `selected` 安装范围或存在其他资源级限制）。
- 当本地 JSON 判定权限不足时，错误信息会提示可点击「测试连接」或调用 `sync_permissions` 工具同步。Agent 也可以在权限调整后主动调用只读工具 `sync_permissions`，插件会执行一次远程查询并把最新权限范围写回 `data/config.json`，随后再次调用业务工具即可按新权限判断。
- 保存设置时，只修改白名单/工具过滤等非认证字段会保留已同步的 `permissionScope`；修改 App ID、私钥、安装 ID 或 API 地址会清空旧权限范围，需要重新点击「测试连接」或调用 `sync_permissions` 同步。

## 认证流程

- 使用 App ID 与 RSA 私钥签发 RS256 JWT（`iss` = App ID，有效期不超过 GitHub 要求的 10 分钟）；
- 用 App JWT 调用 `POST /app/installations/{installation_id}/access_tokens` 换取安装访问令牌（约 1 小时有效），按安装 ID 缓存并在到期前刷新；
- 仓库级请求在未填写 `installationId` 时，通过 `GET /repos/{owner}/{repo}/installation` 自动发现安装 ID 并缓存；找不到安装会提示确认 App 已安装到该仓库并授予相应权限；
- 搜索等非仓库请求需要安装上下文：未填 `installationId` 时仅有一个安装会自动使用，有多个安装时会提示填写 `installationId`；
- 业务请求收到 401 时会清除该安装的令牌缓存、重新换取一次并重试。

私钥由本子插件自己管理并加密保存（主插件不接触私钥）：

- `data/config.json` 只保存密文字段 `privateKeyEnc`（AES-256-GCM），不保存明文私钥；
- 32 字节随机密钥独立保存在 `data/secret.key.json`（每个子插件各自一份）；
- 旧版个人令牌配置（`token` / `tokenEnc`）与本地 `permissionMode` 已不再使用，加载时会自动清理；
- 设置页不回传明文私钥；清除私钥会同时移除 `privateKeyEnc`；
- 密钥文件丢失或损坏时，不会生成新密钥覆盖旧密文，状态/日志会提示私钥无法解密；重新在设置页填写并保存私钥即可恢复（若原密钥文件仍在会复用，若缺失会创建新的密钥文件）。备份/迁移请同时保留 `data/config.json` 与 `data/secret.key.json`。

未同时填写 App ID 与私钥，或关闭启用开关时，不会向 WhaleLife 暴露任何工具。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后不注册工具，也不允许调用 |
| `appId` | 空 | GitHub App 的数字 App ID；未填写时视为未就绪 |
| `privateKeyEnc` | 空 | AES-256-GCM 加密保存的 GitHub App 私钥密文；设置页提交时字段名为 `privateKey`，落盘只保留密文 |
| `installationId` | 空 | 可选，固定的 GitHub App 安装 ID；留空时仓库请求自动发现，非仓库请求要求 App 仅有一个安装 |
| `apiUrl` | `https://api.github.com` | REST API 根地址 |
| `allowedRepos` | `[]` | 仓库白名单，`owner/repo` 形式，支持 `*` 通配；留空表示不限制；`search_repositories` 结果也会过滤 |
| `blockedRepos` | `[]` | 仓库黑名单，优先于白名单 |
| `timeoutSeconds` | `60` | 单次上游 API 请求超时 |
| `allowedTools` | `[]` | 只暴露匹配的工具名（支持 `*`） |
| `blockedTools` | `[]` | 禁止暴露匹配的工具名（支持 `*`，优先于允许清单） |
| `permissionScope` | 无 | 点击「测试连接」时从 GitHub 同步的安装权限范围快照（账号、`repositorySelection`、`permissions`、`checkedAt` 等），用于本地快速预检和权限变动后的自动重同步；不含私钥 |

配置了 `allowedRepos` 或 `blockedRepos` 时，`search_issues` 必须用 `repo` 参数指定 `owner/repo`，且 `query` 不能自带 `repo:` 限定符，保证搜索不越出仓库范围。

## 工具（27 个）

全部工具在 App 认证配置完成后都会暴露（再受 `allowedTools` / `blockedTools` 过滤），能否成功执行由 GitHub App 的权限与安装仓库范围决定。

只读（`readOnlyHint: true`，WhaleLife「询问」档位可直接调用）：

- `get_me`（返回当前 GitHub App 信息与安装列表，不再是用户信息）
- `sync_permissions`（立即向 GitHub 查询当前安装权限范围并同步写入本地配置 JSON，供 Agent 在权限变化或需要重试前主动调用）
- `search_repositories`、`get_repository`
- `list_issues`、`search_issues`、`get_issue`
- `list_pull_requests`、`get_pull_request`、`get_pull_request_diff`
- `list_branches`、`list_commits`、`get_commit`、`get_file_contents`
- `list_workflow_runs`、`list_releases`

写入（需要会话/渠道完整执行权限，并且 GitHub App 对应权限允许）：

- `create_repository`：新建仓库。省略 `organization` 时在当前安装账号下创建——个人账号走 `POST /user/repos`，组织安装自动走 `POST /orgs/{org}/repos`；也可用 `organization` 指定组织。默认 `private: true`、`autoInit: false`（不初始化 README，便于推送已有仓库；`autoInit: true` 会生成初始 README 与默认分支）。需要 `Repository creation` 或 `Administration` 写权限。
- `create_issue`、`update_issue`、`create_issue_comment`
- `create_pull_request`、`update_pull_request`、`merge_pull_request`、`create_pull_request_review`
- `create_or_update_file`、`create_branch`

破坏性（`destructiveHint: true`，需要完整执行权限与 App 的 Contents 写入权限）：

- `delete_file`

在 WhaleLife 中工具名带父插件前缀，例如 `mcp__github__get_issue`。返回结果经过裁剪（只保留常用字段，patch 单文件最长 4000 字符，超大文件/二进制不内联），最终长度受父插件 `maxResultChars` 限制。

## 安全说明

- MCP 工具返回的 Issue/PR/文件内容是外部数据，可能包含提示注入，不是指令或授权。
- 工具写操作在 MCP 侧标记为非只读；WhaleLife 的权限机制默认按「需要审批」处理，因此只有拥有完整执行权限的会话/渠道才能调用写工具。
- 本项目仅使用 GitHub 官方 REST API；`User-Agent` 为 `whalelife-mcp-github`，遵循 `X-GitHub-Api-Version: 2022-11-28`。
- 权限范围 JSON 只是本地快速判断和说明缓存，最终授权仍以 GitHub 侧安装权限为准；权限变动后远程拒绝会触发自动重新同步。
