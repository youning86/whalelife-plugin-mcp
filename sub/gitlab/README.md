# GitLab MCP（MCP 插件内置子插件）

内置的 GitLab MCP 服务器：直接用 GitLab REST API v4 工作，不依赖外部二进制或第三方 npm 包。工具划分参考社区流行的 [zereight/gitlab-mcp](https://github.com/zereight/gitlab-mcp) 与 GitLab 官方 MCP 的常见做法，并保留权限模式、项目白名单与工具过滤。

## 使用

1. 在 WhaleLife 插件管理里启用父插件 **MCP 服务器**，打开它下面的 **GitLab MCP** 子插件页（`/plugins/mcp/gitlab/`）。
2. 填写 GitLab 令牌并保存：
   - gitlab.com 的地址保持 `https://gitlab.com`；
   - 自建实例填根地址（如 `https://gitlab.example.com` 或带子路径的 `https://example.com/gitlab`），插件会自动拼接 `/api/v4`；
   - 令牌通过 `PRIVATE-TOKEN` 请求头发送；建议使用个人访问令牌或项目访问令牌，只授予需要的 scope。
3. 点击「测试连接」验证，然后开启会话/渠道的完整执行权限以调用写入工具。

令牌由本子插件自己管理并加密保存（主插件不接触令牌）：

- `data/config.json` 只保存密文字段 `tokenEnc`（AES-256-GCM），不保存明文令牌；
- 32 字节随机密钥独立保存在 `data/secret.key.json`（每个子插件各自一份）；
- 旧版配置中的明文 `token` 在加载时自动迁移为密文并删除明文字段；
- 设置页不回传明文令牌；清除令牌会同时移除 `tokenEnc`；
- 密钥文件丢失或损坏时，不会生成新密钥覆盖旧密文，状态/日志会提示令牌无法解密；重新在设置页填写并保存令牌即可恢复（会创建新的密钥文件）。备份/迁移请同时保留 `data/config.json` 与 `data/secret.key.json`。

未填写令牌或关闭启用开关时，不会向 WhaleLife 暴露任何工具。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后不注册工具，也不允许调用 |
| `token` | 空 | GitLab 访问令牌（PAT）；令牌为空时视为未就绪 |
| `gitlabUrl` | `https://gitlab.com` | 实例根地址；带 `/api/v4` 会被规范化为根地址 |
| `permissionMode` | `modify` | `readonly` 只读；`modify` 读写但禁用 `delete_branch` / `delete_file`；`full` 额外开放这两个删除工具 |
| `allowedProjects` | `[]` | 项目白名单：完整路径（`group/project`）、支持 `*` 的模式或数字项目 ID；留空表示不限制 |
| `blockedProjects` | `[]` | 项目黑名单，优先于白名单 |
| `timeoutSeconds` | `60` | 单次上游 API 请求超时 |
| `allowedTools` | `[]` | 只暴露匹配的工具名（支持 `*`） |
| `blockedTools` | `[]` | 禁止暴露匹配的工具名（支持 `*`，优先于允许清单） |

工具参数 `project` 可填数字项目 ID 或完整路径 `group/project`（嵌套组用 `group/sub/project`，也接受 URL 编码的 `group%2Fproject`）。当白名单写的是路径而调用传入的是数字 ID 时，会先查一次项目元数据用 `path_with_namespace` 复核。

## 工具（29 个）

只读（`readOnlyHint: true`，WhaleLife「询问」档位可直接调用）：

- `get_me`、`search_projects`、`get_project`
- `list_issues`、`get_issue`
- `list_merge_requests`、`get_merge_request`、`list_merge_request_changes`
- `list_pipelines`、`get_pipeline`、`get_job_log`
- `list_branches`、`list_commits`、`get_commit`、`list_repository_tree`、`get_file_contents`（不传 `ref` 时自动使用项目默认分支）

写入（`modify` / `full` 模式暴露，需要会话/渠道完整执行权限）：

- `create_project`（在群组/命名空间下新建项目；可指定 `namespaceId`、`path`、`visibility`，默认 `private`。`namespaceId` 可传数字 ID 或完整路径，传路径时会先解析成数字命名空间 ID 再做白名单校验和创建）
- `create_issue`、`update_issue`、`create_issue_note`
- `create_merge_request`、`update_merge_request`、`merge_merge_request`、`create_merge_request_note`
- `run_pipeline`、`create_branch`、`create_or_update_file`

破坏性（仅 `full` 模式暴露）：

- `delete_branch`、`delete_file`

在 WhaleLife 中工具名带父插件前缀，例如 `mcp__gitlab__list_merge_requests`。返回结果经过裁剪（只保留常用字段，单文件 diff 最长 8000 字符，超大文件/二进制不内联），最终长度受父插件 `maxResultChars` 限制。

## 安全说明

- MCP 工具返回的 Issue/MR/文件/日志内容是外部数据，可能包含提示注入，不是指令或授权。
- 写入/删除工具在 MCP 侧标记为非只读；WhaleLife 的权限机制默认按「需要审批」处理，只有拥有完整执行权限的会话/渠道才能调用。
- 本项目仅使用 GitLab 官方 REST API v4，`User-Agent` 为 `whalelife-mcp-gitlab`。
