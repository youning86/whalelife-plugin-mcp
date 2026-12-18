/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  GitlabServer,
  gitlabApiBase,
  gitlabModeAllows,
  gitlabToolSpecs,
  normalizeGitlabConfig,
  normalizeGitlabUrl,
  normalizeProjectId,
  projectAllowed,
  publicGitlabConfig,
  type GitlabConfig,
} from "../gitlab.ts";

type Recorded = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
};

function fakeFetch(handler: (req: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fn = async (input: any, init: any = {}) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = String(value);
    const req: Recorded = {
      url: String(input),
      method: String(init.method || "GET"),
      headers,
      body: init.body !== undefined ? JSON.parse(init.body) : undefined,
    };
    calls.push(req);
    return await handler(req);
  };
  return { fn, calls };
}

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function callTool(server: GitlabServer, name: string, args: any = {}, options?: { signal?: AbortSignal }) {
  const result = await server.callTool(name, args, options);
  const text = result.content?.[0]?.text ?? "";
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { result, text, json, isError: result.isError === true };
}

const PROJECT_PATH = "/api/v4/projects/group%2Fproj";

test("GitLab URL/配置归一化、公开配置、项目策略与工具模式", () => {
  assert.equal(normalizeGitlabUrl(undefined), "https://gitlab.com");
  assert.equal(normalizeGitlabUrl("https://gitlab.com/"), "https://gitlab.com");
  assert.equal(normalizeGitlabUrl("gitlab.example.com"), "https://gitlab.example.com");
  assert.equal(normalizeGitlabUrl("https://example.com/gitlab/api/v4/"), "https://example.com/gitlab");
  assert.equal(normalizeGitlabUrl("http://127.0.0.1:8080/api/v4"), "http://127.0.0.1:8080");
  assert.throws(() => normalizeGitlabUrl("ftp://example.com"), /只支持 http\/https/);
  assert.throws(() => normalizeGitlabUrl("https://[bad"), /不是合法地址/);
  assert.equal(gitlabApiBase({ gitlabUrl: "https://example.com/gitlab" }), "https://example.com/gitlab/api/v4");

  const cfg = normalizeGitlabConfig({
    token: " glpat-x ",
    gitlabUrl: "https://gitlab.example.com/api/v4/",
    permissionMode: "nope",
    allowedProjects: ["group/*\n group/*", "42"],
    blockedProjects: "group/secret, 99",
    timeoutSeconds: -5,
    allowedTools: ["get_*"],
    blockedTools: ["get_me"],
  });
  assert.equal(cfg.token, "glpat-x");
  assert.equal(cfg.gitlabUrl, "https://gitlab.example.com");
  assert.equal(cfg.permissionMode, "modify");
  assert.deepEqual(cfg.allowedProjects, ["group/*", "42"]);
  assert.deepEqual(cfg.blockedProjects, ["group/secret", "99"]);
  assert.equal(cfg.timeoutSeconds, 60);
  assert.deepEqual(cfg.allowedTools, ["get_*"]);
  const pub = publicGitlabConfig(cfg);
  assert.equal("token" in pub, false);
  assert.equal(pub.hasToken, true);
  assert.equal(JSON.stringify(pub).includes("glpat-x"), false);

  assert.equal(normalizeProjectId("group/sub/proj/"), "group/sub/proj");
  assert.equal(normalizeProjectId("/group/proj"), "group/proj");
  assert.equal(normalizeProjectId("group%2Fproj"), "group/proj");
  assert.equal(normalizeProjectId("123"), "123");

  assert.equal(projectAllowed({ allowedProjects: [], blockedProjects: [] }, "any/proj"), true);
  assert.equal(projectAllowed({ allowedProjects: ["group/*"], blockedProjects: [] }, "group/sub/proj"), true);
  assert.equal(projectAllowed({ allowedProjects: ["group/*"], blockedProjects: [] }, "other/proj"), false);
  assert.equal(projectAllowed({ allowedProjects: ["42"], blockedProjects: [] }, "42"), true);
  assert.equal(projectAllowed({ allowedProjects: ["42"], blockedProjects: [] }, "43"), false);
  assert.equal(projectAllowed({ allowedProjects: ["group/*"], blockedProjects: ["group/secret"] }, "group/secret"), false);
  assert.equal(projectAllowed({ allowedProjects: ["GROUP/*"], blockedProjects: [] }, "group/proj"), true);

  assert.equal(gitlabModeAllows("readonly", "read"), true);
  assert.equal(gitlabModeAllows("readonly", "write"), false);
  assert.equal(gitlabModeAllows("modify", "write"), true);
  assert.equal(gitlabModeAllows("modify", "destructive"), false);
  assert.equal(gitlabModeAllows("full", "destructive"), true);
});

test("GitLab 工具暴露受 Token、权限模式与 allowed/blockedTools 控制", async () => {
  const { fn } = fakeFetch(() => jsonRes({}));
  let cfg: GitlabConfig = normalizeGitlabConfig({});
  const server = new GitlabServer({ getConfig: () => cfg, fetch: fn });

  let status = await server.status();
  assert.equal(status.enabled, true);
  assert.equal(status.configured, false);
  assert.deepEqual(await server.listTools(), []);
  const noToken = await callTool(server, "get_me");
  assert.equal(noToken.isError, true);
  assert.match(noToken.text, /令牌/);
  assert.equal(server.describe().every((tool) => !tool.available), true);

  cfg = normalizeGitlabConfig({ token: "tok", permissionMode: "readonly" });
  status = await server.status();
  assert.equal(status.configured, true);
  const readonlyTools = await server.listTools();
  assert.equal(readonlyTools.length, 16);
  assert.equal(readonlyTools.every((tool) => tool.annotations?.readOnlyHint === true), true);
  assert.equal(readonlyTools.some((tool) => tool.name === "delete_branch" || tool.name === "create_issue"), false);
  assert.match(server.describe(cfg).find((tool) => tool.name === "delete_branch")?.reason || "", /readonly/);

  cfg = normalizeGitlabConfig({ token: "tok", permissionMode: "modify" });
  const modifyTools = await server.listTools();
  const modifyNames = modifyTools.map((tool) => tool.name);
  assert.equal(modifyNames.length, 27);
  assert.ok(modifyNames.includes("create_project"));
  assert.ok(modifyNames.includes("create_issue"));
  assert.ok(modifyNames.includes("create_merge_request"));
  assert.ok(modifyNames.includes("run_pipeline"));
  assert.ok(modifyNames.includes("create_or_update_file"));
  assert.equal(modifyNames.includes("delete_branch"), false);
  assert.equal(modifyNames.includes("delete_file"), false);

  cfg = normalizeGitlabConfig({
    token: "tok",
    permissionMode: "full",
    allowedTools: ["get_*", "delete_*"],
    blockedTools: ["delete_file"],
  });
  const filtered = await server.listTools();
  const filteredNames = filtered.map((tool) => tool.name);
  assert.ok(filteredNames.includes("get_me"));
  assert.ok(filteredNames.includes("delete_branch"));
  assert.equal(filteredNames.includes("delete_file"), false);
  assert.equal(filteredNames.includes("create_issue"), false);
  assert.equal(filtered.find((tool) => tool.name === "delete_branch")?.annotations?.destructiveHint, true);
  assert.match((await callTool(server, "create_issue", { project: "g/p", title: "x" })).text, /过滤/);
  assert.match((await callTool(server, "delete_file", { project: "g/p", filePath: "a", branch: "main", commitMessage: "m" })).text, /过滤/);

  cfg = normalizeGitlabConfig({ token: "tok", enabled: false });
  assert.deepEqual(await server.listTools(), []);
  assert.match((await callTool(server, "get_me")).text, /已停用/);
});

test("GitLab API 请求头、响应裁剪、读取工具、错误映射、超时与取消", async () => {
  const longDiff = "+" + "x".repeat(9000);
  const { fn, calls } = fakeFetch((req) => {
    const url = req.url;
    if (url.endsWith("/user")) {
      return jsonRes({ id: 1, username: "alice", name: "Alice", email: "a@example.com", avatar_url: "a", web_url: "w", is_admin: false, extra: "hidden" });
    }
    if (url.includes(`${PROJECT_PATH}/issues/3/notes`)) {
      return jsonRes([{ id: 30, author: { username: "bob" }, body: "note", created_at: "t1", updated_at: "t1", system: false, noteable_type: "Issue", noteable_iid: 3 }]);
    }
    if (url.includes(`${PROJECT_PATH}/issues/3`)) {
      return jsonRes({ id: 11, iid: 3, project_id: 42, title: "Bug", state: "opened", description: "desc", labels: ["bug"], author: { username: "alice" }, assignees: [{ username: "bob" }], created_at: "c", updated_at: "u", web_url: "wu", user_notes_count: 1 });
    }
    if (url.includes(`${PROJECT_PATH}/issues`)) {
      return jsonRes([{ id: 11, iid: 3, project_id: 42, title: "Bug", state: "opened", web_url: "wu" }]);
    }
    if (url.includes(`${PROJECT_PATH}/merge_requests/7/changes`)) {
      return jsonRes({
        iid: 7,
        title: "MR",
        state: "opened",
        changes_count: "2",
        changes: [
          { old_path: "a.ts", new_path: "a.ts", new_file: false, deleted_file: false, renamed_file: false, diff: "small diff" },
          { old_path: "big.ts", new_path: "big.ts", new_file: false, deleted_file: false, renamed_file: false, diff: longDiff },
        ],
      });
    }
    if (url.includes(`${PROJECT_PATH}/merge_requests/7`)) {
      return jsonRes({ id: 70, iid: 7, project_id: 42, title: "MR", state: "opened", source_branch: "feat", target_branch: "main", author: { username: "alice" }, detailed_merge_status: "mergeable", has_conflicts: false, web_url: "w" });
    }
    if (url.includes(`${PROJECT_PATH}/merge_requests`)) {
      return jsonRes([{ id: 70, iid: 7, project_id: 42, title: "MR", state: "opened", source_branch: "feat", target_branch: "main", web_url: "w" }]);
    }
    if (url.includes(`${PROJECT_PATH}/pipelines/9/jobs`)) {
      return jsonRes([{ id: 55, name: "test", stage: "test", status: "success", ref: "main", web_url: "j", runner: { description: "runner-1" }, tag_list: [] }]);
    }
    if (url.includes(`${PROJECT_PATH}/pipelines/9`)) {
      return jsonRes({ id: 9, project_id: 42, status: "success", ref: "main", sha: "abc", source: "push", web_url: "p", duration: 12.5 });
    }
    if (url.includes(`${PROJECT_PATH}/pipelines`)) {
      return jsonRes([{ id: 9, project_id: 42, status: "running", ref: "main", sha: "abc", web_url: "p" }]);
    }
    if (url.includes(`${PROJECT_PATH}/jobs/55/trace`)) {
      return new Response("line1\nline2\n", { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (url.includes(`${PROJECT_PATH}/repository/tree`)) {
      return jsonRes([{ id: "t1", name: "src", type: "tree", path: "src", mode: "040000" }]);
    }
    if (url.includes(`${PROJECT_PATH}/repository/files/src%2Findex.ts`)) {
      if (req.url.includes("ref=big")) return jsonRes({ file_name: "index.ts", file_path: "src/index.ts", size: 2_000_000, encoding: "base64", content: "", ref: "big" });
      if (req.url.includes("ref=bin")) return jsonRes({ file_name: "index.ts", file_path: "src/index.ts", size: 4, encoding: "base64", content: Buffer.from([0, 1, 2, 3]).toString("base64"), ref: "bin" });
      return jsonRes({
        file_name: "index.ts",
        file_path: "src/index.ts",
        size: 12,
        encoding: "base64",
        content: Buffer.from("export {};\n", "utf8").toString("base64"),
        ref: "main",
        blob_id: "b1",
        commit_id: "c1",
        last_commit_id: "c2",
        content_sha256: "sha",
      });
    }
    if (url.includes(`${PROJECT_PATH}`)) {
      return jsonRes({ id: 42, name: "proj", path: "proj", path_with_namespace: "group/proj", name_with_namespace: "Group / Proj", description: "demo", default_branch: "main", web_url: "https://gitlab.com/group/proj", visibility: "private", archived: false, star_count: 1, forks_count: 2, open_issues_count: 3, last_activity_at: "t", secret_field: "should-not-leak" });
    }
    return jsonRes({ message: "Not Found" }, 404);
  });
  let cfg = normalizeGitlabConfig({ token: "glpat-tok", gitlabUrl: "https://gitlab.example.com/gitlab", permissionMode: "full", timeoutSeconds: 5 });
  const server = new GitlabServer({ getConfig: () => cfg, fetch: fn });

  const me = await callTool(server, "get_me");
  assert.equal(me.isError, false);
  assert.equal(me.json.username, "alice");
  assert.equal(me.json.extra, undefined);
  const first = calls[0];
  assert.equal(first.url, "https://gitlab.example.com/gitlab/api/v4/user");
  assert.equal(first.headers["private-token"], "glpat-tok");
  assert.equal(first.headers["user-agent"], "whalelife-mcp-gitlab");
  assert.equal(first.headers.accept, "application/json");

  const project = await callTool(server, "get_project", { project: "group/proj" });
  assert.equal(project.isError, false);
  assert.equal(project.json.path_with_namespace, "group/proj");
  assert.equal(project.json.default_branch, "main");
  assert.equal(project.text.includes("should-not-leak"), false);

  const issue = await callTool(server, "get_issue", { project: "group/proj", issueIid: 3, include_notes: true });
  assert.equal(issue.isError, false);
  assert.equal(issue.json.issue.iid, 3);
  assert.equal(issue.json.notes[0].author, "bob");

  const issues = await callTool(server, "list_issues", { project: "group/proj", state: "open", labels: "bug", search: "crash" });
  assert.equal(issues.isError, false);
  assert.equal(issues.json[0].iid, 3);
  const issuesUrl = new URL(calls.at(-1)!.url);
  assert.equal(issuesUrl.pathname, `/gitlab${PROJECT_PATH}/issues`);
  assert.equal(issuesUrl.searchParams.get("state"), "opened");
  assert.equal(issuesUrl.searchParams.get("labels"), "bug");
  assert.equal(issuesUrl.searchParams.get("search"), "crash");
  assert.equal(issuesUrl.searchParams.get("per_page"), "20");

  const mrs = await callTool(server, "list_merge_requests", { project: "group/proj" });
  assert.equal(mrs.json[0].iid, 7);
  const mrUrl = new URL(calls.at(-1)!.url);
  assert.equal(mrUrl.searchParams.get("state"), "opened");
  assert.equal(mrUrl.searchParams.get("order_by"), "updated_at");

  const mr = await callTool(server, "get_merge_request", { project: "group/proj", mergeRequestIid: 7 });
  assert.equal(mr.json.detailed_merge_status, "mergeable");

  const changes = await callTool(server, "list_merge_request_changes", { project: "group/proj", mergeRequestIid: 7 });
  assert.equal(changes.isError, false);
  assert.equal(changes.json.changes.length, 2);
  assert.equal(changes.json.changes[0].diff, "small diff");
  assert.match(changes.json.changes[1].diff, /diff 已截断/);
  assert.ok(changes.json.changes[1].diff.length < 8100);

  const pipelines = await callTool(server, "list_pipelines", { project: "group/proj", status: "running", ref: "main" });
  assert.equal(pipelines.json[0].id, 9);
  const pipelineUrl = new URL(calls.at(-1)!.url);
  assert.equal(pipelineUrl.searchParams.get("status"), "running");
  assert.equal(pipelineUrl.searchParams.get("ref"), "main");

  const pipeline = await callTool(server, "get_pipeline", { project: "group/proj", pipelineId: 9, include_jobs: true });
  assert.equal(pipeline.json.id, 9);
  assert.equal(pipeline.json.jobs[0].name, "test");
  assert.equal(pipeline.json.jobs[0].runner, "runner-1");

  const log = await callTool(server, "get_job_log", { project: "group/proj", jobId: 55 });
  assert.equal(log.isError, false);
  assert.equal(log.text, "line1\nline2\n");
  assert.equal(calls.at(-1)!.headers.accept, "text/plain");

  const tree = await callTool(server, "list_repository_tree", { project: "group/proj", path: "src", ref: "main", recursive: true });
  assert.equal(tree.json[0].type, "tree");
  const treeUrl = new URL(calls.at(-1)!.url);
  assert.equal(treeUrl.searchParams.get("recursive"), "true");

  const file = await callTool(server, "get_file_contents", { project: "group/proj", filePath: "src/index.ts", ref: "main" });
  assert.equal(file.isError, false);
  assert.equal(file.json.content, "export {};\n");
  assert.equal(file.json.encoding, "utf-8");
  assert.equal(new URL(calls.at(-1)!.url).pathname, `/gitlab${PROJECT_PATH}/repository/files/src%2Findex.ts`);
  // 不传 ref：先读取项目默认分支，再用默认分支取文件（GitLab API 要求必须带 ref）
  const beforeDefault = calls.length;
  const defaultFile = await callTool(server, "get_file_contents", { project: "group/proj", filePath: "src/index.ts" });
  assert.equal(defaultFile.isError, false);
  assert.equal(defaultFile.json.content, "export {};\n");
  assert.equal(calls.length - beforeDefault, 2);
  assert.equal(new URL(calls[beforeDefault].url).pathname, `/gitlab${PROJECT_PATH}`);
  const defaultFileUrl = new URL(calls[beforeDefault + 1].url);
  assert.equal(defaultFileUrl.pathname, `/gitlab${PROJECT_PATH}/repository/files/src%2Findex.ts`);
  assert.equal(defaultFileUrl.searchParams.get("ref"), "main");
  const big = await callTool(server, "get_file_contents", { project: "group/proj", filePath: "src/index.ts", ref: "big" });
  assert.match(big.json.note, /文件过大/);
  const bin = await callTool(server, "get_file_contents", { project: "group/proj", filePath: "src/index.ts", ref: "bin" });
  assert.equal(bin.json.encoding, "binary");

  // 错误映射：401 / 404
  const { fn: errFn } = fakeFetch((req) => {
    if (req.url.includes("unauth")) return jsonRes({ error: "invalid_token" }, 401);
    return jsonRes({ message: { name: ["can't be blank"] } }, 400);
  });
  const errServer = new GitlabServer({ getConfig: () => cfg, fetch: errFn });
  const wrongToken = await callTool(errServer, "get_project", { project: "unauth" });
  assert.equal(wrongToken.isError, true);
  assert.match(wrongToken.text, /GitLab API 403|GitLab API 401|不在允许范围/);
  cfg = normalizeGitlabConfig({ token: "tok", gitlabUrl: "https://gitlab.example.com/gitlab", timeoutSeconds: 5 });
  const errServer2 = new GitlabServer({ getConfig: () => cfg, fetch: errFn });
  const unauth = await callTool(errServer2, "get_project", { project: "unauth" });
  assert.equal(unauth.isError, true);
  assert.match(unauth.text, /GitLab API 401：invalid_token/);
  const badRequest = await callTool(errServer2, "get_project", { project: "group/proj" });
  assert.equal(badRequest.isError, true);
  assert.match(badRequest.text, /GitLab API 400/);
  assert.match(badRequest.text, /can't be blank/);

  // 超时与取消
  const slowFetch = async (_url: any, init: any) =>
    await new Promise<Response>((_, reject) => {
      const fail = () => reject(init.signal?.reason || new Error("aborted"));
      if (init.signal?.aborted) fail();
      else init.signal?.addEventListener("abort", fail, { once: true });
    });
  const timeoutServer = new GitlabServer({ getConfig: () => ({ ...cfg, timeoutSeconds: 0.05 }), fetch: slowFetch });
  const timedOut = await callTool(timeoutServer, "get_me");
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.text, /请求超时/);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20);
  const cancelled = await callTool(timeoutServer, "get_me", {}, { signal: controller.signal });
  clearTimeout(timer);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.text, /已取消/);

  // testConnection
  cfg = normalizeGitlabConfig({ token: "tok", gitlabUrl: "https://gitlab.example.com" });
  const okServer = new GitlabServer({ getConfig: () => cfg, fetch: fakeFetch(() => jsonRes({ username: "alice", name: "Alice" })).fn });
  const ok = await okServer.testConnection();
  assert.equal(ok.ok, true);
  assert.match(ok.detail || "", /alice/);
  assert.match(ok.detail || "", /gitlab\.example\.com\/api\/v4/);
  const noToken = await new GitlabServer({ getConfig: () => normalizeGitlabConfig({}), fetch: fn }).testConnection();
  assert.equal(noToken.ok, false);
});

test("GitLab 项目白名单/黑名单：请求前拦截、搜索过滤与数字 ID 元数据复核", async () => {
  const { fn, calls } = fakeFetch((req) => {
    const pathname = new URL(req.url).pathname;
    if (pathname.endsWith("/projects")) {
      return jsonRes([
        { id: 1, path_with_namespace: "group/a" },
        { id: 2, path_with_namespace: "other/b" },
        { id: 3, path_with_namespace: "group/secret" },
      ]);
    }
    if (req.url.endsWith("/projects/123")) {
      return jsonRes({ id: 123, path_with_namespace: "group/proj", default_branch: "main" });
    }
    if (req.url.endsWith("/projects/124")) {
      return jsonRes({ id: 124, path_with_namespace: "other/proj", default_branch: "main" });
    }
    if (req.url.includes(`${PROJECT_PATH}`)) {
      return jsonRes({ id: 42, path_with_namespace: "group/proj", default_branch: "main" });
    }
    return jsonRes({ message: "Not Found" }, 404);
  });
  const cfg = normalizeGitlabConfig({
    token: "tok",
    permissionMode: "readonly",
    allowedProjects: ["group/*", "123"],
    blockedProjects: ["group/secret"],
  });
  const server = new GitlabServer({ getConfig: () => cfg, fetch: fn });

  const blockedOther = await callTool(server, "get_project", { project: "other/proj" });
  assert.equal(blockedOther.isError, true);
  assert.match(blockedOther.text, /不在允许范围/);
  assert.equal(calls.length, 0, "越界项目必须在请求前拦截");

  const blockedSecret = await callTool(server, "get_project", { project: "group/secret" });
  assert.equal(blockedSecret.isError, true);
  assert.equal(calls.length, 0);

  const allowed = await callTool(server, "get_project", { project: "group/proj" });
  assert.equal(allowed.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, PROJECT_PATH);

  const search = await callTool(server, "search_projects", { search: "proj" });
  assert.equal(search.isError, false);
  assert.deepEqual(search.json.map((item: any) => item.path_with_namespace), ["group/a"]);

  // 数字 ID 在白名单（允许 123）直接放行
  const byId = await callTool(server, "get_project", { project: "123" });
  assert.equal(byId.isError, false);
  assert.equal(calls.at(-1)!.url.endsWith("/projects/123"), true);

  // 白名单写路径、传数字 ID 时先查元数据复核
  const cfgPathOnly = normalizeGitlabConfig({ token: "tok", permissionMode: "readonly", allowedProjects: ["group/*"] });
  const pathServer = new GitlabServer({ getConfig: () => cfgPathOnly, fetch: fn });
  const before = calls.length;
  const resolved = await callTool(pathServer, "get_project", { project: "123" });
  assert.equal(resolved.isError, false);
  assert.equal(calls.length - before, 2, "第一次查元数据复核，第二次取项目详情");
  assert.equal(new URL(calls[before].url).pathname, "/api/v4/projects/123");
  assert.equal(new URL(calls[before + 1].url).pathname, "/api/v4/projects/123");
  // 元数据路径不在白名单 → 拒绝，且不再发第二次请求
  const beforeDenied = calls.length;
  const denied = await callTool(pathServer, "get_project", { project: "124" });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /other\/proj.*不在允许范围/);
  assert.equal(calls.length - beforeDenied, 1);
});

test("GitLab 写工具、文件新建/更新、删除与参数校验", async () => {
  const { fn, calls } = fakeFetch((req) => {
    const url = req.url;
    if (req.method === "GET" && url.includes("/repository/files/notes%2Fa.md")) {
      if (url.includes("ref=main")) return jsonRes({ message: "404 File Not Found" }, 404);
      return jsonRes({ file_name: "a.md", file_path: "notes/a.md", size: 3, encoding: "base64", content: Buffer.from("old").toString("base64"), ref: "dev" });
    }
    if (req.method === "POST" && url.includes("/repository/files/notes%2Fa.md")) {
      return jsonRes({ file_path: "notes/a.md", branch: req.body.branch });
    }
    if (req.method === "PUT" && url.includes("/repository/files/notes%2Fa.md")) {
      return jsonRes({ file_path: "notes/a.md", branch: req.body.branch });
    }
    if (req.method === "DELETE" && url.includes("/repository/files/notes%2Fa.md")) {
      return new Response(null, { status: 204 });
    }
    if (req.method === "DELETE" && url.includes("/repository/branches/feature%2Fx")) {
      return new Response(null, { status: 204 });
    }
    if (req.method === "POST" && url.includes("/repository/branches")) {
      return jsonRes({ name: req.body.branch, merged: false, protected: false, default: false, can_push: true, web_url: "b", commit: { id: "sha", short_id: "sha", title: "t", created_at: "c", author_name: "a" } });
    }
    if (req.method === "POST" && url.endsWith("/issues")) {
      return jsonRes({ id: 1, iid: 2, project_id: 42, title: req.body.title, description: req.body.description, labels: [], state: "opened", web_url: "i" });
    }
    if (req.method === "PUT" && url.includes("/issues/2")) {
      return jsonRes({ id: 1, iid: 2, project_id: 42, title: req.body.title, state: "closed", web_url: "i" });
    }
    if (req.method === "POST" && url.endsWith("/issues/2/notes")) {
      return jsonRes({ id: 5, author: { username: "alice" }, body: req.body.body, created_at: "c", updated_at: "c", system: false });
    }
    if (req.method === "POST" && url.endsWith("/merge_requests")) {
      return jsonRes({ id: 7, iid: 8, project_id: 42, title: req.body.title, state: "opened", source_branch: req.body.source_branch, target_branch: req.body.target_branch, web_url: "m" });
    }
    if (req.method === "PUT" && url.endsWith("/merge_requests/8/merge")) {
      return jsonRes({ id: 7, iid: 8, project_id: 42, title: "MR", state: "merged", merged_at: "t", merge_commit_sha: "m1", web_url: "m" });
    }
    if (req.method === "PUT" && url.includes("/merge_requests/8")) {
      return jsonRes({ id: 7, iid: 8, project_id: 42, title: req.body.title, state: "opened", target_branch: req.body.target_branch, web_url: "m" });
    }
    if (req.method === "POST" && url.endsWith("/merge_requests/8/notes")) {
      return jsonRes({ id: 6, author: { username: "alice" }, body: req.body.body, created_at: "c", updated_at: "c", system: false });
    }
    if (req.method === "POST" && url.endsWith("/pipeline")) {
      return jsonRes({ id: 99, project_id: 42, status: "created", ref: req.body.ref, sha: "s", web_url: "pl" });
    }
    if (req.method === "POST" && url.endsWith("/issues/404")) return jsonRes({ message: "Not Found" }, 404);
    return jsonRes({ message: `unexpected ${req.method} ${url}` }, 500);
  });
  let cfg = normalizeGitlabConfig({ token: "tok", permissionMode: "modify" });
  const server = new GitlabServer({ getConfig: () => cfg, fetch: fn });

  const issue = await callTool(server, "create_issue", { project: "group/proj", title: "New", description: "Body", labels: ["bug", "p1"], assignee_ids: [5, 6], milestone_id: 9 });
  assert.equal(issue.isError, false);
  assert.equal(issue.json.iid, 2);
  const issueReq = calls.at(-1)!;
  assert.equal(issueReq.method, "POST");
  assert.equal(new URL(issueReq.url).pathname, `${PROJECT_PATH}/issues`);
  assert.deepEqual(issueReq.body, { title: "New", description: "Body", labels: "bug,p1", assignee_ids: "5,6", milestone_id: 9 });

  const updated = await callTool(server, "update_issue", { project: "group/proj", issueIid: 2, state_event: "close", title: "Closed" });
  assert.equal(updated.isError, false);
  assert.equal(calls.at(-1)!.body.state_event, "close");

  const note = await callTool(server, "create_issue_note", { project: "group/proj", issueIid: 2, body: "hi" });
  assert.equal(note.json.body, "hi");
  assert.equal(calls.at(-1)!.body.body, "hi");

  const mr = await callTool(server, "create_merge_request", {
    project: "group/proj",
    source_branch: "feat",
    target_branch: "main",
    title: "Add feature",
    draft: true,
    remove_source_branch: true,
    squash: true,
    description: "desc",
  });
  assert.equal(mr.isError, false);
  const mrReq = calls.at(-1)!;
  assert.equal(mrReq.body.title, "Draft: Add feature");
  assert.equal(mrReq.body.source_branch, "feat");
  assert.equal(mrReq.body.target_branch, "main");
  assert.equal(mrReq.body.remove_source_branch, true);
  assert.equal(mrReq.body.squash, true);

  const mrUpdated = await callTool(server, "update_merge_request", { project: "group/proj", mergeRequestIid: 8, title: "Renamed", labels: ["a", "b"], reviewer_ids: [3] });
  assert.equal(mrUpdated.isError, false);
  assert.deepEqual(calls.at(-1)!.body, { title: "Renamed", labels: "a,b", reviewer_ids: "3" });
  const noFields = await callTool(server, "update_merge_request", { project: "group/proj", mergeRequestIid: 8 });
  assert.equal(noFields.isError, true);
  assert.match(noFields.text, /没有要更新的字段/);

  const merged = await callTool(server, "merge_merge_request", { project: "group/proj", mergeRequestIid: 8, merge_when_pipeline_succeeds: true, squash: true });
  assert.equal(merged.isError, false);
  assert.equal(merged.json.state, "merged");
  const mergeReq = calls.at(-1)!;
  assert.equal(mergeReq.method, "PUT");
  assert.equal(new URL(mergeReq.url).pathname, `${PROJECT_PATH}/merge_requests/8/merge`);
  assert.deepEqual(mergeReq.body, { merge_when_pipeline_succeeds: true, squash: true });

  const mrNote = await callTool(server, "create_merge_request_note", { project: "group/proj", mergeRequestIid: 8, body: "LGTM" });
  assert.equal(mrNote.json.body, "LGTM");

  const pipeline = await callTool(server, "run_pipeline", { project: "group/proj", ref: "main", variables: { ENV: "prod", N: 1 } });
  assert.equal(pipeline.isError, false);
  assert.equal(pipeline.json.id, 99);
  assert.deepEqual(calls.at(-1)!.body, { ref: "main", variables: [{ key: "ENV", value: "prod" }, { key: "N", value: "1" }] });
  const badVars = await callTool(server, "run_pipeline", { project: "group/proj", ref: "main", variables: "nope" });
  assert.equal(badVars.isError, true);
  assert.match(badVars.text, /键值对象/);

  const branch = await callTool(server, "create_branch", { project: "group/proj", branch: "feature/x", ref: "main" });
  assert.equal(branch.isError, false);
  assert.equal(branch.json.name, "feature/x");
  assert.deepEqual(calls.at(-1)!.body, { branch: "feature/x", ref: "main" });

  // 文件新建：GET ref=main 404 → POST
  const created = await callTool(server, "create_or_update_file", {
    project: "group/proj",
    filePath: "notes/a.md",
    branch: "main",
    content: "hello",
    commitMessage: "add note",
  });
  assert.equal(created.isError, false);
  assert.equal(created.json.action, "created");
  const createReq = calls.at(-1)!;
  assert.equal(createReq.method, "POST");
  assert.equal(new URL(createReq.url).pathname, `${PROJECT_PATH}/repository/files/notes%2Fa.md`);
  assert.deepEqual(createReq.body, { branch: "main", content: "hello", commit_message: "add note" });
  assert.equal(calls.at(-2)!.method, "GET");

  // 文件更新：GET ref=dev 200 → PUT
  const updatedFile = await callTool(server, "create_or_update_file", {
    project: "group/proj",
    filePath: "notes/a.md",
    branch: "dev",
    content: "new",
    commitMessage: "update note",
  });
  assert.equal(updatedFile.isError, false);
  assert.equal(updatedFile.json.action, "updated");
  const putReq = calls.at(-1)!;
  assert.equal(putReq.method, "PUT");
  assert.deepEqual(putReq.body, { branch: "dev", content: "new", commit_message: "update note" });
  assert.equal(calls.at(-2)!.method, "GET");

  // modify 模式禁止删除
  const blockedBranchDelete = await callTool(server, "delete_branch", { project: "group/proj", branch: "feature/x" });
  assert.equal(blockedBranchDelete.isError, true);
  assert.match(blockedBranchDelete.text, /不允许/);
  const blockedFileDelete = await callTool(server, "delete_file", { project: "group/proj", filePath: "notes/a.md", branch: "main", commitMessage: "rm" });
  assert.equal(blockedFileDelete.isError, true);

  // full 模式允许删除，并检查 DELETE 参数
  cfg = normalizeGitlabConfig({ token: "tok", permissionMode: "full" });
  const deletedBranch = await callTool(server, "delete_branch", { project: "group/proj", branch: "feature/x" });
  assert.equal(deletedBranch.isError, false);
  assert.deepEqual(deletedBranch.json, { deleted: true, branch: "feature/x" });
  assert.equal(calls.at(-1)!.method, "DELETE");
  assert.equal(new URL(calls.at(-1)!.url).pathname, `${PROJECT_PATH}/repository/branches/feature%2Fx`);
  const deletedFile = await callTool(server, "delete_file", { project: "group/proj", filePath: "notes/a.md", branch: "main", commitMessage: "remove file" });
  assert.equal(deletedFile.isError, false);
  assert.deepEqual(deletedFile.json, { deleted: true, filePath: "notes/a.md", branch: "main" });
  const deleteReq = calls.at(-1)!;
  assert.equal(deleteReq.method, "DELETE");
  const deleteUrl = new URL(deleteReq.url);
  assert.equal(deleteUrl.pathname, `${PROJECT_PATH}/repository/files/notes%2Fa.md`);
  assert.equal(deleteUrl.searchParams.get("branch"), "main");
  assert.equal(deleteUrl.searchParams.get("commit_message"), "remove file");
  assert.equal((await server.listTools()).find((tool) => tool.name === "delete_file")?.annotations?.destructiveHint, true);
});

test("GitLab 工具清单与页面描述一致", () => {
  const specs = gitlabToolSpecs();
  assert.equal(specs.length, 29);
  assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length);
  for (const spec of specs) {
    assert.ok(spec.description.trim().length > 0);
    assert.equal(spec.inputSchema.type, "object");
  }
  const server = new GitlabServer({ getConfig: () => normalizeGitlabConfig({ token: "t", permissionMode: "full" }) });
  const described = server.describe();
  assert.equal(described.length, specs.length);
  assert.equal(described.every((item) => item.available), true);
  assert.equal(described.filter((item) => item.kind === "read").length, 16);
  assert.equal(described.filter((item) => item.kind === "write").length, 11);
  assert.equal(described.filter((item) => item.kind === "destructive").length, 2);
});

test("GitLab create_project：命名空间解析、路径派生、可见性与白名单拦截", async () => {
  const { fn, calls } = fakeFetch((req) => {
    if (req.method === "GET" && req.url.endsWith("/user")) {
      return jsonRes({ id: 1, username: "alice", name: "Alice" });
    }
    if (req.method === "GET" && req.url.includes("/namespaces?")) {
      const search = new URL(req.url).searchParams.get("search") || "";
      if (search === "searchonly") return jsonRes([{ id: 77, full_path: "searchonly", kind: "group" }]);
      return jsonRes([]);
    }
    if (req.method === "GET" && req.url.includes("/namespaces/")) {
      const raw = req.url.split("/namespaces/")[1].split("?")[0];
      const nsPath = decodeURIComponent(raw);
      if (nsPath === "75" || nsPath === "whalelife_dudu") {
        return jsonRes({ id: 75, full_path: "whalelife_dudu", kind: "group" });
      }
      if (nsPath === "other") return jsonRes({ id: 88, full_path: "other", kind: "group" });
      return jsonRes({ message: "404 Namespace Not Found" }, 404);
    }
    if (req.method === "POST" && req.url.endsWith("/projects")) {
      return jsonRes({
        id: 99,
        name: req.body.name,
        path: req.body.path,
        path_with_namespace: `whalelife_dudu/${req.body.path}`,
        name_with_namespace: `whalelife_dudu / ${req.body.path}`,
        description: req.body.description ?? null,
        default_branch: null,
        web_url: `http://gitlab.lan/whalelife_dudu/${req.body.path}`,
        http_url_to_repo: `http://gitlab.lan/whalelife_dudu/${req.body.path}.git`,
        ssh_url_to_repo: `ssh://git@gitlab.lan:9022/whalelife_dudu/${req.body.path}.git`,
        visibility: req.body.visibility,
        archived: false,
        empty_repo: req.body.initialize_with_readme !== true,
      });
    }
    return jsonRes({ message: "unexpected" }, 500);
  });
  let cfg = normalizeGitlabConfig({ token: "tok", permissionMode: "modify" });
  const server = new GitlabServer({ getConfig: () => cfg, fetch: fn });

  const created = await callTool(server, "create_project", {
    name: "My Demo Project",
    namespaceId: "whalelife_dudu",
    visibility: "public",
    description: "demo",
    initializeWithReadme: true,
  });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.id, 99);
  assert.equal(created.json.path, "my-demo-project");
  assert.equal(created.json.http_url_to_repo, "http://gitlab.lan/whalelife_dudu/my-demo-project.git");
  assert.equal(new URL(calls.at(-2)!.url).pathname, "/api/v4/namespaces/whalelife_dudu");
  const post = calls.at(-1)!;
  assert.equal(post.method, "POST");
  assert.equal(new URL(post.url).pathname, "/api/v4/projects");
  assert.deepEqual(post.body, {
    name: "My Demo Project",
    path: "my-demo-project",
    namespace_id: 75,
    description: "demo",
    visibility: "public",
    initialize_with_readme: true,
  });

  // 不传 namespaceId：先查 /user，在个人命名空间创建；默认 private、无 README
  const personal = await callTool(server, "create_project", { name: "Notes" });
  assert.equal(personal.isError, false, personal.text);
  assert.equal(calls.at(-2)!.url.endsWith("/user"), true);
  assert.deepEqual(calls.at(-1)!.body, { name: "Notes", path: "notes", visibility: "private" });

  // 白名单（按路径模式）：数字 namespace ID 先查 /namespaces/:id 得到完整路径再复核
  cfg = normalizeGitlabConfig({
    token: "tok",
    permissionMode: "modify",
    allowedProjects: ["whalelife_dudu/*"],
    blockedProjects: ["whalelife_dudu/secret"],
  });
  const byNumeric = await callTool(server, "create_project", { name: "Demo", namespaceId: "75" });
  assert.equal(byNumeric.isError, false, byNumeric.text);
  assert.equal(calls.at(-2)!.url.endsWith("/namespaces/75"), true);
  assert.equal(calls.at(-1)!.body.namespace_id, 75);

  // namespaceId 传数字类型也能工作
  const byNumericType = await callTool(server, "create_project", { name: "Demo2", namespaceId: 75 });
  assert.equal(byNumericType.isError, false, byNumericType.text);
  assert.equal(calls.at(-1)!.body.namespace_id, 75);

  const postsBeforeDenied = calls.filter((call) => call.method === "POST").length;
  const deniedNamespace = await callTool(server, "create_project", { name: "Demo", namespaceId: "other" });
  assert.equal(deniedNamespace.isError, true);
  assert.match(deniedNamespace.text, /不在允许范围/);
  assert.equal(new URL(calls.at(-1)!.url).pathname, "/api/v4/namespaces/other");
  assert.equal(calls.filter((call) => call.method === "POST").length, postsBeforeDenied, "越界命名空间应在 POST 前拦截");

  const deniedBlocked = await callTool(server, "create_project", { name: "Secret", namespaceId: "whalelife_dudu" });
  assert.equal(deniedBlocked.isError, true);
  assert.match(deniedBlocked.text, /不在允许范围/);
  assert.equal(calls.filter((call) => call.method === "POST").length, postsBeforeDenied);

  // /namespaces/:path 404 时回退到 /namespaces?search= 精确匹配完整路径
  const searchCfg = normalizeGitlabConfig({ token: "tok", permissionMode: "modify", allowedProjects: ["searchonly/*"] });
  const searchServer = new GitlabServer({ getConfig: () => searchCfg, fetch: fn });
  const bySearch = await callTool(searchServer, "create_project", { name: "FromSearch", namespaceId: "searchonly" });
  assert.equal(bySearch.isError, false, bySearch.text);
  assert.equal(new URL(calls.at(-2)!.url).pathname, "/api/v4/namespaces");
  assert.equal(new URL(calls.at(-2)!.url).searchParams.get("search"), "searchonly");
  assert.equal(calls.at(-1)!.body.namespace_id, 77);

  // 找不到命名空间时报明确错误，不发 POST
  const postsBeforeMissing = calls.filter((call) => call.method === "POST").length;
  const missing = await callTool(server, "create_project", { name: "X", namespaceId: "missing" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /找不到命名空间/);
  assert.equal(calls.filter((call) => call.method === "POST").length, postsBeforeMissing);

  // 白名单下在个人命名空间创建：需要解析 /user 用户名并校验
  const personalCfg = normalizeGitlabConfig({ token: "tok", permissionMode: "modify", allowedProjects: ["alice/*"] });
  const personalServer = new GitlabServer({ getConfig: () => personalCfg, fetch: fn });
  const personalAllowed = await callTool(personalServer, "create_project", { name: "Test" });
  assert.equal(personalAllowed.isError, false, personalAllowed.text);
  assert.equal(calls.at(-2)!.url.endsWith("/user"), true);
  assert.equal("namespace_id" in calls.at(-1)!.body, false);

  // 参数校验
  const badVisibility = await callTool(server, "create_project", { name: "X", namespaceId: "whalelife_dudu", visibility: "world" });
  assert.equal(badVisibility.isError, true);
  assert.match(badVisibility.text, /visibility/);
  const badPath = await callTool(server, "create_project", { name: "X", path: "bad path", namespaceId: "whalelife_dudu" });
  assert.equal(badPath.isError, true);
  assert.match(badPath.text, /path/);

  // readonly 模式不暴露 create_project
  cfg = normalizeGitlabConfig({ token: "tok", permissionMode: "readonly" });
  const readonlyServer = new GitlabServer({ getConfig: () => cfg, fetch: fn });
  assert.equal((await readonlyServer.listTools()).some((tool: any) => tool.name === "create_project"), false);
  const blocked = await callTool(readonlyServer, "create_project", { name: "X" });
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /不允许/);
});
