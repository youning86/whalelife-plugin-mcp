/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  GithubServer,
  githubModeAllows,
  githubToolSpecs,
  normalizeGithubConfig,
  publicGithubConfig,
  repoAllowed,
  type GithubConfig,
} from "../github.ts";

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

const silentLogger = { info() {}, warn() {}, error() {} };

async function callTool(server: GithubServer, name: string, args: any = {}, options?: { signal?: AbortSignal }) {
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

test("GitHub 配置归一化、公开配置不泄露 Token、权限模式与仓库策略", () => {
  assert.equal(normalizeGithubConfig({}).apiUrl, "https://api.github.com");
  assert.equal(normalizeGithubConfig({ apiUrl: "ghe.example.com/api/v3/" }).apiUrl, "https://ghe.example.com/api/v3");
  assert.equal(normalizeGithubConfig({ apiUrl: "http://127.0.0.1:8080/" }).apiUrl, "http://127.0.0.1:8080");
  assert.throws(() => normalizeGithubConfig({ apiUrl: "ftp://example.com" }), /只支持 http\/https/);
  assert.throws(() => normalizeGithubConfig({ apiUrl: "https://[bad" }), /不是合法地址/);
  const normalized = normalizeGithubConfig({
    token: "  tok  ",
    permissionMode: "weird",
    allowedRepos: ["a/*\n a/* ", "b/c"],
    blockedRepos: "x/y, z/*",
    timeoutSeconds: 99999,
    allowedTools: ["get_*"],
    blockedTools: ["get_secret"],
  });
  assert.equal(normalized.token, "tok");
  assert.equal(normalized.permissionMode, "modify", "非法模式回落 modify");
  assert.deepEqual(normalized.allowedRepos, ["a/*", "b/c"]);
  assert.deepEqual(normalized.blockedRepos, ["x/y", "z/*"]);
  assert.equal(normalized.timeoutSeconds, 3600);
  assert.deepEqual(normalized.allowedTools, ["get_*"]);

  const pub = publicGithubConfig(normalized);
  assert.equal("token" in pub, false);
  assert.equal(pub.hasToken, true);
  assert.equal(JSON.stringify(pub).includes("tok"), false);
  assert.equal(publicGithubConfig(normalizeGithubConfig({})).hasToken, false);

  assert.equal(githubModeAllows("readonly", "read"), true);
  assert.equal(githubModeAllows("readonly", "write"), false);
  assert.equal(githubModeAllows("modify", "write"), true);
  assert.equal(githubModeAllows("modify", "destructive"), false);
  assert.equal(githubModeAllows("full", "destructive"), true);

  assert.equal(repoAllowed({ allowedRepos: [], blockedRepos: [] }, "any/repo"), true);
  assert.equal(repoAllowed({ allowedRepos: ["acme/*"], blockedRepos: [] }, "acme/app"), true);
  assert.equal(repoAllowed({ allowedRepos: ["acme/*"], blockedRepos: [] }, "other/app"), false);
  assert.equal(repoAllowed({ allowedRepos: ["acme/*"], blockedRepos: ["acme/secret"] }, "acme/secret"), false);
  assert.equal(repoAllowed({ allowedRepos: [], blockedRepos: ["acme/secret"] }, "acme/secret"), false);
});

test("GitHub 工具暴露受 Token、权限模式与 allowed/blockedTools 控制", async () => {
  const { fn } = fakeFetch(() => jsonRes({}));
  let cfg: GithubConfig = normalizeGithubConfig({});
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  let status = await server.status();
  assert.equal(status.enabled, true);
  assert.equal(status.configured, false);
  assert.deepEqual(await server.listTools(), []);
  assert.equal((await callTool(server, "get_me")).isError, true);
  assert.match((await callTool(server, "get_me")).text, /Token/);
  assert.equal(server.describe().every((tool) => !tool.available && /Token/.test(tool.reason || "")), true);

  cfg = normalizeGithubConfig({ token: "tok", permissionMode: "readonly" });
  status = await server.status();
  assert.equal(status.configured, true);
  const readonlyTools = await server.listTools();
  assert.ok(readonlyTools.length >= 15);
  assert.equal(readonlyTools.every((tool) => tool.annotations?.readOnlyHint === true), true);
  assert.equal(readonlyTools.some((tool) => tool.name === "create_issue" || tool.name === "delete_file"), false);
  const readonlyInfo = server.describe(cfg);
  assert.equal(readonlyInfo.find((tool) => tool.name === "create_issue")?.available, false);
  assert.match(readonlyInfo.find((tool) => tool.name === "create_issue")?.reason || "", /readonly/);

  cfg = normalizeGithubConfig({ token: "tok", permissionMode: "modify" });
  const modifyTools = await server.listTools();
  const modifyNames = modifyTools.map((tool) => tool.name);
  assert.ok(modifyNames.includes("create_issue"));
  assert.ok(modifyNames.includes("create_or_update_file"));
  assert.ok(modifyNames.includes("create_branch"));
  assert.ok(modifyNames.includes("merge_pull_request"));
  assert.equal(modifyNames.includes("delete_file"), false);
  assert.equal(modifyTools.find((tool) => tool.name === "create_issue")?.annotations?.readOnlyHint, false);

  cfg = normalizeGithubConfig({
    token: "tok",
    permissionMode: "full",
    allowedTools: ["get_*", "list_*", "delete_*"],
    blockedTools: ["list_releases"],
  });
  const fullTools = await server.listTools();
  const fullNames = fullTools.map((tool) => tool.name);
  assert.ok(fullNames.includes("get_repository"));
  assert.ok(fullNames.includes("list_issues"));
  assert.ok(fullNames.includes("delete_file"));
  assert.equal(fullNames.includes("list_releases"), false);
  assert.equal(fullNames.includes("create_issue"), false);
  assert.equal(fullTools.find((tool) => tool.name === "delete_file")?.annotations?.destructiveHint, true);
  assert.match((await callTool(server, "create_issue", { owner: "o", repo: "r", title: "x" })).text, /过滤/);
  assert.match((await callTool(server, "list_releases", { owner: "o", repo: "r" })).text, /过滤/);

  cfg = normalizeGithubConfig({ token: "tok", enabled: false });
  status = await server.status();
  assert.equal(status.enabled, false);
  assert.deepEqual(await server.listTools(), []);
  assert.match((await callTool(server, "get_me")).text, /已停用/);
});

test("GitHub API 请求头、响应裁剪、错误映射、超时与取消", async () => {
  const { fn, calls } = fakeFetch((req) => {
    if (req.url.endsWith("/user")) {
      return jsonRes({ login: "alice", id: 7, name: "Alice", email: null, html_url: "https://github.com/alice", avatar_url: "a", extra_field: "hidden" });
    }
    if (req.url.endsWith("/repos/acme/app")) {
      return jsonRes({
        id: 1,
        full_name: "acme/app",
        name: "app",
        owner: { login: "acme", id: 2 },
        description: "demo",
        private: true,
        fork: false,
        archived: false,
        html_url: "https://github.com/acme/app",
        default_branch: "main",
        language: "TypeScript",
        stargazers_count: 3,
        forks_count: 1,
        open_issues_count: 2,
        license: { spdx_id: "MIT" },
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-02-01T00:00:00Z",
        pushed_at: "2025-02-02T00:00:00Z",
        secret_token: "should-not-leak",
      });
    }
    if (req.url.includes("/issues/9/comments")) {
      return jsonRes([{ id: 100, user: { login: "bob" }, body: "comment", created_at: "t1", updated_at: "t2", html_url: "h" }]);
    }
    if (req.url.includes("/issues/9")) {
      return jsonRes({ number: 9, title: "Bug", state: "open", user: { login: "bob" }, labels: [{ name: "bug", color: "f00" }], body: "body", comments: 1, html_url: "u", created_at: "c", updated_at: "u" });
    }
    if (req.url.includes("/validation")) {
      return jsonRes({ message: "Validation Failed", errors: [{ resource: "Issue", field: "title", code: "missing" }] }, 422);
    }
    if (req.url.includes("/ratelimit")) {
      return jsonRes({ message: "API rate limit exceeded" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      });
    }
    if (req.url.endsWith("/pull/1") || req.url.includes("/pulls/1")) {
      return new Response("diff --git a/x b/x\n+hi\n", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return jsonRes({ message: "Not Found" }, 404);
  });
  let cfg = normalizeGithubConfig({ token: "tok", permissionMode: "full", timeoutSeconds: 5 });
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  const me = await callTool(server, "get_me");
  assert.equal(me.isError, false);
  assert.equal(me.json.login, "alice");
  assert.equal(me.json.extra_field, undefined);
  assert.equal(me.json.token, undefined);
  const req0 = calls[0];
  assert.equal(req0.method, "GET");
  assert.equal(req0.url, "https://api.github.com/user");
  assert.equal(req0.headers.authorization, "Bearer tok");
  assert.equal(req0.headers["user-agent"], "whalelife-mcp-github");
  assert.equal(req0.headers["x-github-api-version"], "2022-11-28");
  assert.equal(req0.headers.accept, "application/vnd.github+json");

  const repo = await callTool(server, "get_repository", { owner: "acme", repo: "app" });
  assert.equal(repo.json.full_name, "acme/app");
  assert.equal(repo.json.owner, "acme");
  assert.equal(repo.json.license, "MIT");
  assert.equal(repo.text.includes("should-not-leak"), false);

  const issue = await callTool(server, "get_issue", { owner: "acme", repo: "app", issueNumber: 9, include_comments: true });
  assert.equal(issue.json.issue.number, 9);
  assert.deepEqual(issue.json.comments, [{ id: 100, user: "bob", body: "comment", created_at: "t1", updated_at: "t2", html_url: "h" }]);

  const validation = await callTool(server, "get_issue", { owner: "acme", repo: "app", issueNumber: 1, include_comments: false });
  // 未匹配路径返回 404
  assert.equal(validation.isError, true);
  assert.match(validation.text, /GitHub API 404/);

  // 非 JSON 文本接口（diff）
  const diff = await callTool(server, "get_pull_request_diff", { owner: "acme", repo: "app", pullNumber: 1 });
  assert.equal(diff.isError, false);
  assert.equal(diff.text, "diff --git a/x b/x\n+hi\n");
  assert.equal(calls.at(-1)!.headers.accept, "application/vnd.github.v3.diff");

  // 直接构造验证 422 / 403 限流错误文本（用 get_repository 命中自定义响应）
  const { fn: errFn } = fakeFetch((req) => {
    if (req.url.includes("rate")) return jsonRes({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" });
    return jsonRes({ message: "Validation Failed", errors: [{ resource: "Issue", field: "title", code: "missing" }] }, 422);
  });
  cfg = normalizeGithubConfig({ token: "tok", permissionMode: "readonly", timeoutSeconds: 5 });
  const errServer = new GithubServer({ getConfig: () => ({ ...cfg, apiUrl: "https://api.github.com" }), fetch: errFn });
  const e422 = await callTool(errServer, "get_repository", { owner: "o", repo: "r" }).catch(() => null);
  // 上面的调用命中默认 422 分支（422 响应）
  assert.equal(e422?.isError, true);
  assert.match(e422!.text, /Validation Failed/);
  assert.match(e422!.text, /Issue title missing/);
  const e403 = await callTool(errServer, "get_repository", { owner: "o", repo: "rate" });
  assert.equal(e403.isError, true);
  assert.match(e403.text, /API rate limit exceeded/);
  assert.match(e403.text, /限流/);

  // 超时：把 timeoutSeconds 设为小于 1 秒，让 AbortSignal.timeout 尽快触发。
  const slowFetch = async (_url: any, init: any) =>
    await new Promise<Response>((_, reject) => {
      const fail = () => reject(init.signal?.reason || new Error("aborted"));
      if (init.signal?.aborted) fail();
      else init.signal?.addEventListener("abort", fail, { once: true });
    });
  const timeoutServer = new GithubServer({ getConfig: () => ({ ...cfg, timeoutSeconds: 0.05 }), fetch: slowFetch });
  const timedOut = await callTool(timeoutServer, "get_me");
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.text, /请求超时/);

  const controller = new AbortController();
  const cancelTimer = setTimeout(() => controller.abort(), 20);
  const cancelled = await callTool(timeoutServer, "get_me", {}, { signal: controller.signal });
  clearTimeout(cancelTimer);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.text, /已取消/);

  // testConnection
  cfg = normalizeGithubConfig({ token: "tok" });
  const okServer = new GithubServer({
    getConfig: () => cfg,
    fetch: fakeFetch(() => jsonRes({ login: "alice", name: "Alice" })).fn,
  });
  const ok = await okServer.testConnection();
  assert.equal(ok.ok, true);
  assert.match(ok.detail || "", /alice/);
  const noToken = await new GithubServer({ getConfig: () => normalizeGithubConfig({}), fetch: fn }).testConnection();
  assert.equal(noToken.ok, false);
  const bad = await new GithubServer({
    getConfig: () => cfg,
    fetch: fakeFetch(() => jsonRes({ message: "Bad credentials" }, 401)).fn,
  }).testConnection();
  assert.equal(bad.ok, false);
  assert.match(bad.error || "", /401/);
});

test("GitHub 仓库白名单/黑名单在请求前拦截，并约束搜索结果", async () => {
  const { fn, calls } = fakeFetch((req) => {
    if (req.url.includes("/search/repositories")) {
      return jsonRes({
        total_count: 3,
        items: [
          { full_name: "allowed/a", name: "a", id: 1 },
          { full_name: "other/b", name: "b", id: 2 },
          { full_name: "allowed/secret", name: "secret", id: 3 },
        ],
      });
    }
    if (req.url.includes("/search/issues")) {
      return jsonRes({ total_count: 1, items: [{ number: 1, title: "t", state: "open", html_url: "u" }] });
    }
    if (req.url.includes("/issues")) {
      return jsonRes([
        { number: 1, title: "issue", state: "open", html_url: "u" },
        { number: 2, title: "pr", state: "open", html_url: "u", pull_request: { url: "x" } },
      ]);
    }
    return jsonRes({ full_name: "allowed/a", default_branch: "main" });
  });
  const cfg = normalizeGithubConfig({
    token: "tok",
    permissionMode: "readonly",
    allowedRepos: ["allowed/*"],
    blockedRepos: ["allowed/secret"],
  });
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  const blockedOther = await callTool(server, "get_repository", { owner: "other", repo: "b" });
  assert.equal(blockedOther.isError, true);
  assert.match(blockedOther.text, /不在允许范围/);
  assert.equal(calls.length, 0, "越界仓库必须在发起 HTTP 前拦截");

  const blockedSecret = await callTool(server, "get_repository", { owner: "allowed", repo: "secret" });
  assert.equal(blockedSecret.isError, true);
  assert.equal(calls.length, 0);

  const allowed = await callTool(server, "get_repository", { owner: "allowed", repo: "a" });
  assert.equal(allowed.isError, false);
  assert.equal(calls.length, 1);

  const search = await callTool(server, "search_repositories", { query: "x stars:>1", perPage: 50, page: 2 });
  assert.equal(search.isError, false);
  assert.equal(search.json.filtered_by_policy, true);
  assert.deepEqual(search.json.items.map((item: any) => item.full_name), ["allowed/a"]);
  const url = new URL(calls.at(-1)!.url);
  assert.equal(url.searchParams.get("q"), "x stars:>1");
  assert.equal(url.searchParams.get("per_page"), "50");
  assert.equal(url.searchParams.get("page"), "2");

  const noRepo = await callTool(server, "search_issues", { query: "crash" });
  assert.equal(noRepo.isError, true);
  assert.match(noRepo.text, /必须用 repo/);
  const badQualifier = await callTool(server, "search_issues", { query: "crash repo:evil/x", repo: "allowed/a" });
  assert.equal(badQualifier.isError, true);
  assert.match(badQualifier.text, /不能包含 repo:/);
  const badRepo = await callTool(server, "search_issues", { query: "crash", repo: "other/b" });
  assert.equal(badRepo.isError, true);
  const scoped = await callTool(server, "search_issues", { query: "crash", repo: "allowed/a" });
  assert.equal(scoped.isError, false);
  assert.equal(new URL(calls.at(-1)!.url).searchParams.get("q"), "crash repo:allowed/a");

  const issues = await callTool(server, "list_issues", { owner: "allowed", repo: "a" });
  assert.equal(issues.isError, false);
  assert.equal(issues.json.length, 1, "list_issues 应过滤掉 Pull Request");
  assert.equal(issues.json[0].number, 1);
  const issuesUrl = new URL(calls.at(-1)!.url);
  assert.equal(issuesUrl.searchParams.get("state"), "open");
  assert.equal(issuesUrl.searchParams.get("per_page"), "20");
});

test("GitHub 文件内容/写入/分支/评审/合并等写工具与参数校验", async () => {
  const { fn, calls } = fakeFetch((req) => {
    if (req.method === "PUT" && req.url.includes("/contents/")) {
      return jsonRes({ content: { path: "docs/a.md", sha: "blob-sha", html_url: "h" }, commit: { sha: "commit-sha", html_url: "ch", message: "msg" } });
    }
    if (req.method === "DELETE" && req.url.includes("/contents/")) {
      return jsonRes({ content: null, commit: { sha: "del-sha", html_url: "dh", message: "del" } });
    }
    if (req.method === "GET" && req.url.includes("/contents/")) {
      if (req.url.includes("/contents/dir")) {
        return jsonRes([{ name: "a.ts", path: "dir/a.ts", type: "file", size: 10, sha: "s1", html_url: "h", download_url: "d", ignored: 1 }]);
      }
      if (req.url.includes("/contents/big.txt")) {
        return jsonRes({ type: "file", name: "big.txt", path: "big.txt", sha: "s", size: 2_000_000, encoding: "base64", content: "" });
      }
      if (req.url.includes("/contents/bin.dat")) {
        return jsonRes({ type: "file", name: "bin.dat", path: "bin.dat", sha: "s", size: 3, encoding: "base64", content: Buffer.from([0, 1, 2]).toString("base64") });
      }
      if (req.url.includes("/contents/hello.txt")) {
        return jsonRes({ type: "file", name: "hello.txt", path: "hello.txt", sha: "s", size: 7, encoding: "base64", content: Buffer.from("你好\n", "utf8").toString("base64"), html_url: "h", download_url: "d" });
      }
    }
    if (req.method === "POST" && req.url.endsWith("/issues")) {
      return jsonRes({ number: 5, title: req.body.title, body: req.body.body, labels: (req.body.labels || []).map((name: string) => ({ name })), state: "open", html_url: "u" });
    }
    if (req.method === "POST" && req.url.endsWith("/pulls/3/reviews")) {
      return jsonRes({ id: 77, user: { login: "alice" }, state: "COMMENTED", body: req.body.body, submitted_at: "now", html_url: "rh" });
    }
    if (req.method === "PUT" && req.url.endsWith("/pulls/3/merge")) {
      if (req.body.sha === "bad") return jsonRes({ merged: false, message: "not mergeable" });
      return jsonRes({ merged: true, sha: "merge-sha", message: "Pull Request successfully merged" });
    }
    if (req.method === "POST" && req.url.endsWith("/pulls")) {
      return jsonRes({ number: 3, title: req.body.title, state: "open", draft: req.body.draft === true, html_url: "pu" });
    }
    if (req.method === "GET" && req.url.includes("/git/ref/heads/")) {
      if (req.url.includes("/git/ref/heads/missing")) return jsonRes({ message: "Not Found" }, 404);
      return jsonRes({ ref: "refs/heads/main", object: { sha: "head-sha" } });
    }
    if (req.method === "GET" && req.url.includes("/commits/missing")) {
      return jsonRes({ sha: "commit-from-ref" });
    }
    if (req.method === "POST" && req.url.endsWith("/git/refs")) {
      return jsonRes({ ref: req.body.ref, object: { sha: req.body.sha } });
    }
    return jsonRes({ message: "unexpected" }, 500);
  });
  let cfg = normalizeGithubConfig({ token: "tok", permissionMode: "modify" });
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  const file = await callTool(server, "get_file_contents", { owner: "o", repo: "r", path: "hello.txt", ref: "main" });
  assert.equal(file.isError, false);
  assert.equal(file.json.content, "你好\n");
  assert.equal(file.json.encoding, "utf-8");
  const fileUrl = new URL(calls.at(-1)!.url);
  assert.equal(fileUrl.pathname, "/repos/o/r/contents/hello.txt");
  assert.equal(fileUrl.searchParams.get("ref"), "main");

  const dir = await callTool(server, "get_file_contents", { owner: "o", repo: "r", path: "dir" });
  assert.deepEqual(dir.json, [{ name: "a.ts", path: "dir/a.ts", type: "file", size: 10, sha: "s1", html_url: "h", download_url: "d" }]);
  const big = await callTool(server, "get_file_contents", { owner: "o", repo: "r", path: "big.txt" });
  assert.match(big.json.note, /文件过大/);
  assert.equal(big.json.content, undefined);
  const bin = await callTool(server, "get_file_contents", { owner: "o", repo: "r", path: "bin.dat" });
  assert.equal(bin.json.encoding, "binary");
  assert.match(bin.json.note, /二进制/);

  const put = await callTool(server, "create_or_update_file", { owner: "o", repo: "r", path: "docs/a.md", content: "abc", message: "msg", branch: "feature/x", sha: "old-sha" });
  assert.equal(put.isError, false);
  const putReq = calls.at(-1)!;
  assert.equal(putReq.method, "PUT");
  assert.equal(new URL(putReq.url).pathname, "/repos/o/r/contents/docs/a.md");
  assert.equal(putReq.body.content, Buffer.from("abc", "utf8").toString("base64"));
  assert.equal(putReq.body.sha, "old-sha");
  assert.equal(putReq.body.branch, "feature/x");
  assert.deepEqual(put.json, {
    content: { path: "docs/a.md", sha: "blob-sha", html_url: "h" },
    commit: { sha: "commit-sha", html_url: "ch", message: "msg" },
  });

  const created = await callTool(server, "create_issue", { owner: "o", repo: "r", title: "New", body: "Body", labels: ["bug"] });
  assert.equal(created.isError, false);
  assert.equal(created.json.number, 5);
  const issueReq = calls.at(-1)!;
  assert.equal(issueReq.method, "POST");
  assert.equal(new URL(issueReq.url).pathname, "/repos/o/r/issues");
  assert.deepEqual(issueReq.body, { title: "New", body: "Body", labels: ["bug"] });

  const noFields = await callTool(server, "update_issue", { owner: "o", repo: "r", issueNumber: 5 });
  assert.equal(noFields.isError, true);
  assert.match(noFields.text, /没有要更新的字段/);

  const pr = await callTool(server, "create_pull_request", { owner: "o", repo: "r", title: "PR", head: "feature/x", base: "main", draft: true });
  assert.equal(pr.isError, false);
  assert.equal(calls.at(-1)!.body.draft, true);

  // 分支：404 时回退到 commits 解析起点 SHA。
  const branch = await callTool(server, "create_branch", { owner: "o", repo: "r", branch: "new-branch", fromRef: "missing" });
  assert.equal(branch.isError, false);
  assert.deepEqual(branch.json, { ref: "refs/heads/new-branch", sha: "commit-from-ref" });
  const refReq = calls.at(-1)!;
  assert.equal(refReq.method, "POST");
  assert.equal(new URL(refReq.url).pathname, "/repos/o/r/git/refs");
  assert.deepEqual(refReq.body, { ref: "refs/heads/new-branch", sha: "commit-from-ref" });

  // 评审参数校验与正常提交
  const badReview = await callTool(server, "create_pull_request_review", { owner: "o", repo: "r", pullNumber: 3, event: "REQUEST_CHANGES" });
  assert.equal(badReview.isError, true);
  assert.match(badReview.text, /需要 body/);
  const review = await callTool(server, "create_pull_request_review", { owner: "o", repo: "r", pullNumber: 3, event: "COMMENT", body: "LGTM" });
  assert.equal(review.isError, false);
  assert.deepEqual(calls.at(-1)!.body, { body: "LGTM", event: "COMMENT" });
  assert.equal(review.json.id, 77);

  // 合并
  const merged = await callTool(server, "merge_pull_request", { owner: "o", repo: "r", pullNumber: 3, merge_method: "squash" });
  assert.equal(merged.isError, false);
  assert.equal(merged.json.merged, true);
  assert.equal(calls.at(-1)!.body.merge_method, "squash");
  const notMerged = await callTool(server, "merge_pull_request", { owner: "o", repo: "r", pullNumber: 3, sha: "bad" });
  assert.equal(notMerged.isError, true);
  assert.match(notMerged.text, /未合并/);

  // modify 模式禁用 delete_file；full 模式才能调用并检查伤害标注。
  const blockedDelete = await callTool(server, "delete_file", { owner: "o", repo: "r", path: "hello.txt", message: "rm", branch: "main", sha: "s" });
  assert.equal(blockedDelete.isError, true);
  assert.match(blockedDelete.text, /不允许/);
  cfg = normalizeGithubConfig({ token: "tok", permissionMode: "full" });
  const deleted = await callTool(server, "delete_file", { owner: "o", repo: "r", path: "hello.txt", message: "rm", branch: "main", sha: "s" });
  assert.equal(deleted.isError, false);
  assert.equal(calls.at(-1)!.method, "DELETE");
  assert.equal(deleted.json.commit.sha, "del-sha");
  assert.equal((await server.listTools()).find((tool) => tool.name === "delete_file")?.annotations?.destructiveHint, true);
});

test("GitHub 工具清单与页面描述一致，且描述/参数不丢失", () => {
  const specs = githubToolSpecs();
  assert.equal(specs.length, 25);
  assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length);
  for (const spec of specs) {
    assert.ok(spec.description.trim().length > 0);
    assert.equal(spec.inputSchema.type, "object");
  }
  const server = new GithubServer({ getConfig: () => normalizeGithubConfig({ token: "t", permissionMode: "full" }) });
  const described = server.describe();
  assert.equal(described.length, specs.length);
  assert.equal(described.every((item) => item.available), true);
  assert.equal(described.find((item) => item.name === "merge_pull_request")?.kind, "write");
  assert.equal(described.find((item) => item.name === "delete_file")?.kind, "destructive");
  // 确认 async 取消不残留计时器（仅等待一个 tick）。
  return delay(1).then(() => undefined);
});
