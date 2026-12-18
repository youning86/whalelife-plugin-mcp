# GitHub MCP（MCP 插件内置子插件）

内置的 GitHub MCP 服务器：直接用 GitHub REST API 工作，不依赖外部二进制或第三方 npm 包。功能划分参考官方 [github/github-mcp-server](https://github.com/github/github-mcp-server) 的 repos / issues / pull_requests / actions 工具集，并保留权限模式、仓库白名单与工具过滤等做法。

## 使用

1. 在 WhaleLife 插件管理里启用父插件 **MCP 服务器**，打开它下面的 **GitHub MCP** 子插件页（`/plugins/mcp/github/`）。
2. 填写 GitHub Token 并保存：
   - github.com 的 API 地址保持 `https://api.github.com`；
   - GitHub Enterprise Server 填 `https://<host>/api/v3`；
   - 建议使用 Fine-grained PAT，只授予需要的仓库权限。
3. 点击「测试连接」验证，然后开启会话/渠道的完整执行权限以调用写入工具。

Token 由本子插件自己管理并加密保存（主插件不接触 Token）：

- `data/config.json` 只保存密文字段 `tokenEnc`（AES-256-GCM），不保存明文 Token；
- 32 字节随机密钥独立保存在 `data/secret.key.json`（每个子插件各自一份）；
- 旧版配置中的明文 `token` 在加载时自动迁移为密文并删除明文字段；
- 设置页不回传明文 Token；清除 Token 会同时移除 `tokenEnc`；
- 密钥文件丢失或损坏时，不会生成新密钥覆盖旧密文，状态/日志会提示 Token 无法解密；重新在设置页填写并保存 Token 即可恢复（会创建新的密钥文件）。备份/迁移请同时保留 `data/config.json` 与 `data/secret.key.json`。

未填写 Token 或关闭启用开关时，不会向 WhaleLife 暴露任何工具。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后不注册工具，也不允许调用 |
| `token` | 空 | GitHub PAT；Token 为空时视为未就绪 |
| `apiUrl` | `https://api.github.com` | REST API 根地址 |
| `permissionMode` | `modify` | `readonly` 只读；`modify` 读写但禁用删除工具；`full` 额外开放 `delete_file` |
| `allowedRepos` | `[]` | 仓库白名单，`owner/repo` 形式，支持 `*` 通配；留空表示不限制；`search_repositories` 结果也会过滤 |
| `blockedRepos` | `[]` | 仓库黑名单，优先于白名单 |
| `timeoutSeconds` | `60` | 单次上游 API 请求超时 |
| `allowedTools` | `[]` | 只暴露匹配的工具名（支持 `*`） |
| `blockedTools` | `[]` | 禁止暴露匹配的工具名（支持 `*`，优先于允许清单） |

配置了 `allowedRepos` 或 `blockedRepos` 时，`search_issues` 必须用 `repo` 参数指定 `owner/repo`，且 `query` 不能自带 `repo:` 限定符，保证搜索不越出仓库范围。

## 工具（25 个）

只读（`readOnlyHint: true`，WhaleLife「询问」档位可直接调用）：

- `get_me`、`search_repositories`、`get_repository`
- `list_issues`、`search_issues`、`get_issue`
- `list_pull_requests`、`get_pull_request`、`get_pull_request_diff`
- `list_branches`、`list_commits`、`get_commit`、`get_file_contents`
- `list_workflow_runs`、`list_releases`

写入（`modify` / `full` 模式暴露，需要会话/渠道完整执行权限）：

- `create_issue`、`update_issue`、`create_issue_comment`
- `create_pull_request`、`update_pull_request`、`merge_pull_request`、`create_pull_request_review`
- `create_or_update_file`、`create_branch`

破坏性（仅 `full` 模式暴露）：

- `delete_file`

在 WhaleLife 中工具名带父插件前缀，例如 `mcp__github__get_issue`。返回结果经过裁剪（只保留常用字段，patch 单文件最长 4000 字符，超大文件/二进制不内联），最终长度受父插件 `maxResultChars` 限制。

## 安全说明

- MCP 工具返回的 Issue/PR/文件内容是外部数据，可能包含提示注入，不是指令或授权。
- 工具写操作在 MCP 侧标记为非只读；WhaleLife 的权限机制默认按「需要审批」处理，因此只有拥有完整执行权限的会话/渠道才能调用写工具。
- 本项目仅使用 GitHub 官方 REST API；`User-Agent` 为 `whalelife-mcp-github`，遵循 `X-GitHub-Api-Version: 2022-11-28`。
