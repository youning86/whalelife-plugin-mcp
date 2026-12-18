/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createVerify, generateKeyPairSync } from "node:crypto";
import {
  GithubServer,
  checkGithubToolPermission,
  githubToolSpecs,
  normalizeGithubConfig,
  publicGithubConfig,
  repoAllowed,
  validateGithubPrivateKey,
  type GithubConfig,
} from "../github.ts";

type Recorded = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
};

const testKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = testKeyPair.privateKey.export({ type: "pkcs1", format: "pem" }).toString().trim();
const PUBLIC_KEY_PEM = testKeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();

function appConfig(overrides: Record<string, unknown> = {}): GithubConfig {
  return normalizeGithubConfig({
    appId: "12345",
    privateKey: PRIVATE_KEY_PEM,
    installationId: "777",
    ...overrides,
  });
}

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

type AppAuthOptions = {
  installations?: any[];
  repoInstallations?: Record<string, string>;
  onToken?: (req: Recorded, installationId: string) => Response | undefined;
  app?: any;
};

const FULL_INSTALLATION_PERMISSIONS = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  actions: "read",
  metadata: "read",
  administration: "write",
};

function withAppAuth(handler: (req: Recorded) => Response | Promise<Response>, options: AppAuthOptions = {}) {
  let tokenSeq = 0;
  const installations = options.installations ?? [
    {
      id: 777,
      account: { login: "acme", type: "User" },
      repository_selection: "all",
      suspended_at: null,
      permissions: FULL_INSTALLATION_PERMISSIONS,
    },
  ];
  return fakeFetch(async (req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "GET" && pathname === "/app") {
      return jsonRes(options.app ?? {
        id: 12345,
        slug: "whale-bot",
        name: "Whale Bot",
        html_url: "https://github.com/apps/whale-bot",
        owner: { login: "acme" },
      });
    }
    if (req.method === "GET" && pathname === "/app/installations") {
      return jsonRes(installations);
    }
    const installationMatch = /^\/app\/installations\/(\d+)$/.exec(pathname);
    if (req.method === "GET" && installationMatch) {
      const hit = installations.find((item: any) => String(item.id) === installationMatch[1]);
      return hit ? jsonRes(hit) : jsonRes({ message: "Not Found" }, 404);
    }
    const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(pathname);
    if (req.method === "POST" && tokenMatch) {
      const id = tokenMatch[1];
      const custom = options.onToken?.(req, id);
      if (custom) return custom;
      tokenSeq += 1;
      return jsonRes({
        token: `inst-token-${id}-${tokenSeq}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    }
    const repoInstallMatch = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(pathname);
    if (req.method === "GET" && repoInstallMatch) {
      const key = `${decodeURIComponent(repoInstallMatch[1])}/${decodeURIComponent(repoInstallMatch[2])}`;
      const id = options.repoInstallations?.[key];
      if (id) return jsonRes({ id: Number(id), account: { login: "acme" } });
      return jsonRes({ message: "Not Found" }, 404);
    }
    return await handler(req);
  });
}

function isAuthPath(pathname: string): boolean {
  return pathname === "/app"
    || pathname === "/app/installations"
    || /^\/app\/installations\/\d+$/.test(pathname)
    || /^\/app\/installations\/\d+\/access_tokens$/.test(pathname)
    || /^\/repos\/[^/]+\/[^/]+\/installation$/.test(pathname);
}

function businessCalls(calls: Recorded[]): Recorded[] {
  return calls.filter((req) => !isAuthPath(new URL(req.url).pathname));
}

function decodeJwt(jwt: string): { header: any; payload: any; valid: boolean } {
  const [headerPart, payloadPart, signaturePart] = jwt.split(".");
  assert.ok(headerPart && payloadPart && signaturePart, "JWT 应有 3 段");
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerPart}.${payloadPart}`);
  verifier.end();
  const valid = verifier.verify(PUBLIC_KEY_PEM, Buffer.from(signaturePart, "base64url"));
  return { header, payload, valid };
}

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

test("GitHub 配置归一化：App ID、私钥、安装 ID、公开配置不泄露私钥与仓库策略", () => {
  assert.equal(normalizeGithubConfig({}).apiUrl, "https://api.github.com");
  assert.equal(normalizeGithubConfig({ apiUrl: "ghe.example.com/api/v3/" }).apiUrl, "https://ghe.example.com/api/v3");
  assert.equal(normalizeGithubConfig({ apiUrl: "http://127.0.0.1:8080/" }).apiUrl, "http://127.0.0.1:8080");
  assert.throws(() => normalizeGithubConfig({ apiUrl: "ftp://example.com" }), /只支持 http\/https/);
  assert.throws(() => normalizeGithubConfig({ apiUrl: "https://[bad" }), /不是合法地址/);
  assert.throws(() => normalizeGithubConfig({ appId: "abc" }), /appId 必须是/);
  assert.throws(() => normalizeGithubConfig({ installationId: "x1" }), /installationId 必须是/);
  assert.throws(() => normalizeGithubConfig({ privateKey: "not-a-pem" }), /GitHub App 私钥无效/);

  const escaped = normalizeGithubConfig({ privateKey: PRIVATE_KEY_PEM.replaceAll("\n", "\\n") });
  assert.equal(escaped.privateKey, PRIVATE_KEY_PEM, "支持单行转义的 \\n 私钥");
  const normalized = normalizeGithubConfig({
    appId: 12345,
    privateKey: `\r\n${PRIVATE_KEY_PEM}\r\n`,
    installationId: " 777 ",
    allowedRepos: ["a/*\n a/* ", "b/c"],
    blockedRepos: "x/y, z/*",
    timeoutSeconds: 99999,
    allowedTools: ["get_*"],
    blockedTools: ["get_secret"],
  });
  assert.equal(normalized.appId, "12345");
  assert.equal(normalized.privateKey, PRIVATE_KEY_PEM);
  assert.equal(normalized.installationId, "777");
  assert.equal("permissionMode" in normalized, false, "本地不再保留 permissionMode");
  assert.deepEqual(normalized.allowedRepos, ["a/*", "b/c"]);
  assert.deepEqual(normalized.blockedRepos, ["x/y", "z/*"]);
  assert.equal(normalized.timeoutSeconds, 3600);
  assert.deepEqual(normalized.allowedTools, ["get_*"]);

  const pub = publicGithubConfig(normalized);
  assert.equal("privateKey" in pub, false);
  assert.equal(pub.hasPrivateKey, true);
  assert.equal(pub.appId, "12345");
  assert.equal(pub.installationId, "777");
  assert.equal(JSON.stringify(pub).includes("PRIVATE KEY"), false);
  assert.equal(JSON.stringify(pub).includes(PRIVATE_KEY_PEM.slice(0, 40)), false);
  assert.equal(publicGithubConfig(normalizeGithubConfig({})).hasPrivateKey, false);

  const ecKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  assert.throws(() => validateGithubPrivateKey(ecKey), /GitHub App 私钥无效/);

  assert.equal(repoAllowed({ allowedRepos: [], blockedRepos: [] }, "any/repo"), true);
  assert.equal(repoAllowed({ allowedRepos: ["acme/*"], blockedRepos: [] }, "acme/app"), true);
  assert.equal(repoAllowed({ allowedRepos: ["acme/*"], blockedRepos: [] }, "other/app"), false);
  assert.equal(repoAllowed({ allowedRepos: ["acme/*"], blockedRepos: ["acme/secret"] }, "acme/secret"), false);
  assert.equal(repoAllowed({ allowedRepos: [], blockedRepos: ["acme/secret"] }, "acme/secret"), false);
});

test("GitHub 工具暴露由 App 认证与 allowed/blockedTools 控制，本地不再限制读写模式", async () => {
  const { fn } = withAppAuth(() => jsonRes({ message: "unexpected" }, 500));
  let cfg: GithubConfig = normalizeGithubConfig({});
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  let status = await server.status();
  assert.equal(status.enabled, true);
  assert.equal(status.configured, false);
  assert.match(status.detail || "", /缺少 App ID、私钥/);
  assert.deepEqual(await server.listTools(), []);
  const missingCall = await callTool(server, "get_me");
  assert.equal(missingCall.isError, true);
  assert.match(missingCall.text, /App ID/);
  assert.match(missingCall.text, /私钥/);
  assert.equal(
    server.describe().every((tool) => !tool.available && /App ID/.test(tool.reason || "") && /私钥/.test(tool.reason || "")),
    true,
  );
  const onlyAppId = await new GithubServer({
    getConfig: () => normalizeGithubConfig({ appId: "12345" }),
    fetch: fn,
  }).testConnection();
  assert.equal(onlyAppId.ok, false);
  assert.match(onlyAppId.error || "", /缺少 私钥/);

  cfg = appConfig();
  status = await server.status();
  assert.equal(status.configured, true);
  assert.match(status.detail || "", /App 12345/);
  assert.match(status.detail || "", /安装 777/);
  const allTools = await server.listTools();
  assert.equal(allTools.length, 27, "App 认证后全部 27 个工具都暴露，由 GitHub App 权限决定能否执行");
  assert.ok(allTools.some((tool) => tool.name === "delete_file"));
  assert.ok(allTools.some((tool) => tool.name === "create_repository"));
  assert.ok(allTools.some((tool) => tool.name === "sync_permissions"));
  assert.equal(allTools.find((tool) => tool.name === "create_issue")?.annotations?.readOnlyHint, false);
  assert.equal(allTools.find((tool) => tool.name === "delete_file")?.annotations?.destructiveHint, true);

  cfg = appConfig({
    allowedTools: ["get_*", "list_*", "delete_*"],
    blockedTools: ["list_releases"],
  });
  const filteredTools = await server.listTools();
  const filteredNames = filteredTools.map((tool) => tool.name);
  assert.ok(filteredNames.includes("get_repository"));
  assert.ok(filteredNames.includes("list_issues"));
  assert.ok(filteredNames.includes("delete_file"));
  assert.equal(filteredNames.includes("list_releases"), false);
  assert.equal(filteredNames.includes("create_issue"), false);
  assert.match((await callTool(server, "create_issue", { owner: "o", repo: "r", title: "x" })).text, /过滤/);
  assert.match((await callTool(server, "list_releases", { owner: "o", repo: "r" })).text, /过滤/);

  cfg = appConfig({ enabled: false });
  status = await server.status();
  assert.equal(status.enabled, false);
  assert.deepEqual(await server.listTools(), []);
  assert.match((await callTool(server, "get_me")).text, /已停用/);
});

test("GitHub App 认证：RS256 JWT、安装令牌换取与缓存、401 重试", async () => {
  const { fn, calls } = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "GET" && pathname === "/repos/acme/app") {
      return jsonRes({ id: 1, full_name: "acme/app", name: "app", owner: { login: "acme" }, default_branch: "main", private: true });
    }
    if (req.method === "GET" && pathname === "/repos/acme/app/issues") return jsonRes([]);
    return jsonRes({ message: "unexpected" }, 500);
  });
  const server = new GithubServer({ getConfig: () => appConfig({ installationId: "777", timeoutSeconds: 5 }), fetch: fn });

  const me = await callTool(server, "get_me");
  assert.equal(me.isError, false, me.text);
  assert.equal(me.json.app.slug, "whale-bot");
  assert.equal(me.json.app.id, 12345);
  assert.equal(me.json.installations.length, 1);
  assert.equal(me.json.installations[0].id, "777");
  assert.equal(me.json.login, undefined, "get_me 现在返回 App 信息，不再假装是用户");

  const appCall = calls.find((req) => new URL(req.url).pathname === "/app")!;
  assert.equal(appCall.method, "GET");
  const appJwt = appCall.headers.authorization.replace(/^Bearer /, "");
  const decoded = decodeJwt(appJwt);
  assert.equal(decoded.header.alg, "RS256");
  assert.equal(decoded.header.typ, "JWT");
  assert.equal(decoded.payload.iss, "12345");
  assert.equal(decoded.valid, true, "JWT 应能用 App 公钥通过 RS256 验签");
  const now = Math.floor(Date.now() / 1000);
  assert.ok(decoded.payload.iat <= now, "iat 不应晚于当前时间");
  assert.ok(decoded.payload.exp > now, "exp 应在未来");
  assert.ok(decoded.payload.exp - decoded.payload.iat <= 600, "JWT 有效期不超过 GitHub 的 10 分钟上限");

  const installCall = calls.find((req) => new URL(req.url).pathname === "/app/installations")!;
  assert.equal(installCall.method, "GET");
  assert.equal(installCall.headers.authorization, `Bearer ${appJwt}`, "安装列表复用同一 App JWT");

  const repo = await callTool(server, "get_repository", { owner: "acme", repo: "app" });
  assert.equal(repo.isError, false, repo.text);
  assert.equal(repo.json.full_name, "acme/app");
  const tokenCalls = calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname));
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].method, "POST");
  assert.equal(new URL(tokenCalls[0].url).pathname, "/app/installations/777/access_tokens");
  assert.equal(tokenCalls[0].headers.authorization, `Bearer ${appJwt}`, "换取安装令牌使用 App JWT");
  const repoCall = businessCalls(calls).find((req) => new URL(req.url).pathname === "/repos/acme/app")!;
  assert.equal(repoCall.headers.authorization, "Bearer inst-token-777-1");
  assert.equal(repoCall.headers["user-agent"], "whalelife-mcp-github");
  assert.equal(repoCall.headers["x-github-api-version"], "2022-11-28");
  assert.equal(repoCall.headers.accept, "application/vnd.github+json");

  const issues = await callTool(server, "list_issues", { owner: "acme", repo: "app" });
  assert.equal(issues.isError, false, issues.text);
  assert.deepEqual(issues.json, []);
  assert.equal(calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname)).length, 1, "安装令牌应缓存复用");
  assert.equal(
    businessCalls(calls).filter((req) => new URL(req.url).pathname === "/repos/acme/app/issues").at(-1)?.headers.authorization,
    "Bearer inst-token-777-1",
  );

  // 安装令牌被提前失效时，收到 401 应换新令牌并重试一次。
  let attempts = 0;
  const retryFetch = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "GET" && pathname === "/repos/acme/retry") {
      attempts += 1;
      if (attempts === 1) return jsonRes({ message: "Bad credentials" }, 401);
      return jsonRes({ id: 2, full_name: "acme/retry", name: "retry", owner: { login: "acme" }, default_branch: "main" });
    }
    return jsonRes({ message: "unexpected" }, 500);
  });
  const retryServer = new GithubServer({ getConfig: () => appConfig({ installationId: "777" }), fetch: retryFetch.fn });
  const retried = await callTool(retryServer, "get_repository", { owner: "acme", repo: "retry" });
  assert.equal(retried.isError, false, retried.text);
  assert.equal(retried.json.full_name, "acme/retry");
  assert.equal(attempts, 2);
  const retryTokens = retryFetch.calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname));
  assert.equal(retryTokens.length, 2, "401 后应重新换取安装令牌");
  const retryBusiness = businessCalls(retryFetch.calls).filter((req) => new URL(req.url).pathname === "/repos/acme/retry");
  assert.equal(retryBusiness.length, 2);
  assert.equal(retryBusiness[0].headers.authorization, "Bearer inst-token-777-1");
  assert.equal(retryBusiness[1].headers.authorization, "Bearer inst-token-777-2");
});

test("GitHub API 请求头、响应裁剪、错误映射、超时与取消、测试连接", async () => {
  const { fn, calls } = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === "/repos/acme/app") {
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
    if (pathname === "/repos/acme/app/issues/9/comments") {
      return jsonRes([{ id: 100, user: { login: "bob" }, body: "comment", created_at: "t1", updated_at: "t2", html_url: "h" }]);
    }
    if (pathname === "/repos/acme/app/issues/9") {
      return jsonRes({ number: 9, title: "Bug", state: "open", user: { login: "bob" }, labels: [{ name: "bug", color: "f00" }], body: "body", comments: 1, html_url: "u", created_at: "c", updated_at: "u" });
    }
    if (pathname === "/repos/o/validation") {
      return jsonRes({ message: "Validation Failed", errors: [{ resource: "Issue", field: "title", code: "missing" }] }, 422);
    }
    if (pathname === "/repos/o/rate") {
      return jsonRes({ message: "API rate limit exceeded" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      });
    }
    if (pathname === "/repos/o/denied") {
      return jsonRes({ message: "Resource not accessible by integration" }, 403);
    }
    if (pathname === "/repos/o/empty404") {
      return new Response("", { status: 404 });
    }
    if (pathname === "/repos/acme/app/pulls/1") {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        return new Response("diff --git a/x b/x\n+hi\n", { status: 200, headers: { "content-type": "text/plain" } });
      }
      return jsonRes({ number: 1, title: "PR", state: "open", html_url: "u", user: { login: "bob" } });
    }
    return jsonRes({ message: "Not Found" }, 404);
  });
  const cfg = appConfig({ installationId: "777", timeoutSeconds: 5 });
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  const repo = await callTool(server, "get_repository", { owner: "acme", repo: "app" });
  assert.equal(repo.isError, false, repo.text);
  assert.equal(repo.json.full_name, "acme/app");
  assert.equal(repo.json.owner, "acme");
  assert.equal(repo.json.license, "MIT");
  assert.equal(repo.text.includes("should-not-leak"), false);
  const repoReq = businessCalls(calls).find((req) => new URL(req.url).pathname === "/repos/acme/app")!;
  assert.equal(repoReq.url, "https://api.github.com/repos/acme/app");
  assert.equal(repoReq.headers.authorization, "Bearer inst-token-777-1");

  const issue = await callTool(server, "get_issue", { owner: "acme", repo: "app", issueNumber: 9, include_comments: true });
  assert.equal(issue.isError, false, issue.text);
  assert.equal(issue.json.issue.number, 9);
  assert.deepEqual(issue.json.comments, [{ id: 100, user: "bob", body: "comment", created_at: "t1", updated_at: "t2", html_url: "h" }]);

  const diff = await callTool(server, "get_pull_request_diff", { owner: "acme", repo: "app", pullNumber: 1 });
  assert.equal(diff.isError, false, diff.text);
  assert.equal(diff.text, "diff --git a/x b/x\n+hi\n");
  assert.equal(calls.at(-1)!.headers.accept, "application/vnd.github.v3.diff");

  const validation = await callTool(server, "get_repository", { owner: "o", repo: "validation" });
  assert.equal(validation.isError, true);
  assert.match(validation.text, /Validation Failed/);
  assert.match(validation.text, /Issue title missing/);
  const rateLimited = await callTool(server, "get_repository", { owner: "o", repo: "rate" });
  assert.equal(rateLimited.isError, true);
  assert.match(rateLimited.text, /API rate limit exceeded/);
  assert.match(rateLimited.text, /限流/);
  const denied = await callTool(server, "get_repository", { owner: "o", repo: "denied" });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /Resource not accessible by integration/);
  assert.match(denied.text, /权限与安装状态/);
  const empty404 = await callTool(server, "get_repository", { owner: "o", repo: "empty404" });
  assert.equal(empty404.isError, true);
  assert.match(empty404.text, /GitHub API 404：资源不存在或无权访问/);

  // 超时与外部取消。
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

  // 测试连接：校验 App JWT、安装列表与安装令牌换取。
  const okFetch = withAppAuth(() => jsonRes({ message: "unexpected" }, 500));
  const okServer = new GithubServer({ getConfig: () => appConfig({ installationId: "777" }), fetch: okFetch.fn });
  const ok = await okServer.testConnection();
  assert.equal(ok.ok, true, ok.error);
  assert.match(ok.detail || "", /@whale-bot/);
  assert.match(ok.detail || "", /App ID 12345/);
  assert.match(ok.detail || "", /安装 777/);
  assert.match(ok.detail || "", /访问令牌获取成功/);
  assert.match(ok.detail || "", /权限：/);
  assert.match(ok.detail || "", /contents=write/);
  assert.match(ok.detail || "", /仓库范围 all/);
  assert.equal(ok.scope?.installationId, "777");
  assert.equal(ok.scope?.account, "acme");
  assert.equal(ok.scope?.accountType, "User");
  assert.equal(ok.scope?.repositorySelection, "all");
  assert.deepEqual(ok.scope?.permissions, FULL_INSTALLATION_PERMISSIONS);
  const noConfig = await new GithubServer({ getConfig: () => normalizeGithubConfig({}), fetch: fn }).testConnection();
  assert.equal(noConfig.ok, false);
  assert.match(noConfig.error || "", /App ID/);
  assert.match(noConfig.error || "", /私钥/);
  const bad = await new GithubServer({
    getConfig: () => appConfig(),
    fetch: fakeFetch(() => jsonRes({ message: "Bad credentials" }, 401)).fn,
  }).testConnection();
  assert.equal(bad.ok, false);
  assert.match(bad.error || "", /401/);
});

test("GitHub 仓库白名单/黑名单在请求前拦截，并约束搜索结果", async () => {
  const { fn, calls } = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === "/search/repositories") {
      return jsonRes({
        total_count: 3,
        items: [
          { full_name: "allowed/a", name: "a", id: 1 },
          { full_name: "other/b", name: "b", id: 2 },
          { full_name: "allowed/secret", name: "secret", id: 3 },
        ],
      });
    }
    if (pathname === "/search/issues") {
      return jsonRes({ total_count: 1, items: [{ number: 1, title: "t", state: "open", html_url: "u" }] });
    }
    if (pathname === "/repos/allowed/a/issues") {
      return jsonRes([
        { number: 1, title: "issue", state: "open", html_url: "u" },
        { number: 2, title: "pr", state: "open", html_url: "u", pull_request: { url: "x" } },
      ]);
    }
    return jsonRes({ full_name: "allowed/a", default_branch: "main" });
  });
  const cfg = appConfig({
    installationId: "777",
    allowedRepos: ["allowed/*"],
    blockedRepos: ["allowed/secret"],
  });
  const server = new GithubServer({ getConfig: () => cfg, fetch: fn });

  const blockedOther = await callTool(server, "get_repository", { owner: "other", repo: "b" });
  assert.equal(blockedOther.isError, true);
  assert.match(blockedOther.text, /不在允许范围/);
  assert.equal(calls.length, 0, "越界仓库必须在发起任何 HTTP 请求前拦截");

  const blockedSecret = await callTool(server, "get_repository", { owner: "allowed", repo: "secret" });
  assert.equal(blockedSecret.isError, true);
  assert.equal(calls.length, 0);

  const allowed = await callTool(server, "get_repository", { owner: "allowed", repo: "a" });
  assert.equal(allowed.isError, false, allowed.text);
  assert.equal(businessCalls(calls).length, 1);

  const search = await callTool(server, "search_repositories", { query: "x stars:>1", perPage: 50, page: 2 });
  assert.equal(search.isError, false, search.text);
  assert.equal(search.json.filtered_by_policy, true);
  assert.deepEqual(search.json.items.map((item: any) => item.full_name), ["allowed/a"]);
  const url = new URL(businessCalls(calls).at(-1)!.url);
  assert.equal(url.pathname, "/search/repositories");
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
  assert.equal(scoped.isError, false, scoped.text);
  assert.equal(new URL(businessCalls(calls).at(-1)!.url).searchParams.get("q"), "crash repo:allowed/a");

  const issues = await callTool(server, "list_issues", { owner: "allowed", repo: "a" });
  assert.equal(issues.isError, false, issues.text);
  assert.equal(issues.json.length, 1, "list_issues 应过滤掉 Pull Request");
  assert.equal(issues.json[0].number, 1);
  const issuesUrl = new URL(businessCalls(calls).at(-1)!.url);
  assert.equal(issuesUrl.searchParams.get("state"), "open");
  assert.equal(issuesUrl.searchParams.get("per_page"), "20");
});

test("GitHub 文件内容/写入/分支/评审/合并/删除等写工具与参数校验", async () => {
  const { fn, calls } = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "PUT" && pathname.includes("/contents/")) {
      return jsonRes({ content: { path: "docs/a.md", sha: "blob-sha", html_url: "h" }, commit: { sha: "commit-sha", html_url: "ch", message: "msg" } });
    }
    if (req.method === "DELETE" && pathname.includes("/contents/")) {
      return jsonRes({ content: null, commit: { sha: "del-sha", html_url: "dh", message: "del" } });
    }
    if (req.method === "GET" && pathname.includes("/contents/")) {
      if (pathname.includes("/contents/dir")) {
        return jsonRes([{ name: "a.ts", path: "dir/a.ts", type: "file", size: 10, sha: "s1", html_url: "h", download_url: "d", ignored: 1 }]);
      }
      if (pathname.includes("/contents/big.txt")) {
        return jsonRes({ type: "file", name: "big.txt", path: "big.txt", sha: "s", size: 2_000_000, encoding: "base64", content: "" });
      }
      if (pathname.includes("/contents/bin.dat")) {
        return jsonRes({ type: "file", name: "bin.dat", path: "bin.dat", sha: "s", size: 3, encoding: "base64", content: Buffer.from([0, 1, 2]).toString("base64") });
      }
      if (pathname.includes("/contents/hello.txt")) {
        return jsonRes({ type: "file", name: "hello.txt", path: "hello.txt", sha: "s", size: 7, encoding: "base64", content: Buffer.from("你好\n", "utf8").toString("base64"), html_url: "h", download_url: "d" });
      }
    }
    if (req.method === "POST" && pathname.endsWith("/issues")) {
      return jsonRes({ number: 5, title: req.body.title, body: req.body.body, labels: (req.body.labels || []).map((name: string) => ({ name })), state: "open", html_url: "u" });
    }
    if (req.method === "POST" && pathname.endsWith("/pulls/3/reviews")) {
      return jsonRes({ id: 77, user: { login: "alice" }, state: "COMMENTED", body: req.body.body, submitted_at: "now", html_url: "rh" });
    }
    if (req.method === "PUT" && pathname.endsWith("/pulls/3/merge")) {
      if (req.body.sha === "bad") return jsonRes({ merged: false, message: "not mergeable" });
      return jsonRes({ merged: true, sha: "merge-sha", message: "Pull Request successfully merged" });
    }
    if (req.method === "POST" && pathname.endsWith("/pulls")) {
      return jsonRes({ number: 3, title: req.body.title, state: "open", draft: req.body.draft === true, html_url: "pu" });
    }
    if (req.method === "GET" && pathname.includes("/git/ref/heads/")) {
      if (pathname.includes("/git/ref/heads/missing")) return jsonRes({ message: "Not Found" }, 404);
      return jsonRes({ ref: "refs/heads/main", object: { sha: "head-sha" } });
    }
    if (req.method === "GET" && pathname.includes("/commits/missing")) {
      return jsonRes({ sha: "commit-from-ref" });
    }
    if (req.method === "POST" && pathname.endsWith("/git/refs")) {
      return jsonRes({ ref: req.body.ref, object: { sha: req.body.sha } });
    }
    return jsonRes({ message: "unexpected" }, 500);
  });
  const server = new GithubServer({ getConfig: () => appConfig({ installationId: "777" }), fetch: fn });

  const file = await callTool(server, "get_file_contents", { owner: "o", repo: "r", path: "hello.txt", ref: "main" });
  assert.equal(file.isError, false, file.text);
  assert.equal(file.json.content, "你好\n");
  assert.equal(file.json.encoding, "utf-8");
  const fileUrl = new URL(businessCalls(calls).at(-1)!.url);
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
  assert.equal(put.isError, false, put.text);
  const putReq = businessCalls(calls).at(-1)!;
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
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.number, 5);
  const issueReq = businessCalls(calls).at(-1)!;
  assert.equal(issueReq.method, "POST");
  assert.equal(new URL(issueReq.url).pathname, "/repos/o/r/issues");
  assert.deepEqual(issueReq.body, { title: "New", body: "Body", labels: ["bug"] });

  const noFields = await callTool(server, "update_issue", { owner: "o", repo: "r", issueNumber: 5 });
  assert.equal(noFields.isError, true);
  assert.match(noFields.text, /没有要更新的字段/);

  const pr = await callTool(server, "create_pull_request", { owner: "o", repo: "r", title: "PR", head: "feature/x", base: "main", draft: true });
  assert.equal(pr.isError, false, pr.text);
  assert.equal(businessCalls(calls).at(-1)!.body.draft, true);

  // 分支：404 时回退到 commits 解析起点 SHA。
  const branch = await callTool(server, "create_branch", { owner: "o", repo: "r", branch: "new-branch", fromRef: "missing" });
  assert.equal(branch.isError, false, branch.text);
  assert.deepEqual(branch.json, { ref: "refs/heads/new-branch", sha: "commit-from-ref" });
  const refReq = businessCalls(calls).at(-1)!;
  assert.equal(refReq.method, "POST");
  assert.equal(new URL(refReq.url).pathname, "/repos/o/r/git/refs");
  assert.deepEqual(refReq.body, { ref: "refs/heads/new-branch", sha: "commit-from-ref" });

  // 评审参数校验与正常提交。
  const badReview = await callTool(server, "create_pull_request_review", { owner: "o", repo: "r", pullNumber: 3, event: "REQUEST_CHANGES" });
  assert.equal(badReview.isError, true);
  assert.match(badReview.text, /需要 body/);
  const review = await callTool(server, "create_pull_request_review", { owner: "o", repo: "r", pullNumber: 3, event: "COMMENT", body: "LGTM" });
  assert.equal(review.isError, false, review.text);
  assert.deepEqual(businessCalls(calls).at(-1)!.body, { body: "LGTM", event: "COMMENT" });
  assert.equal(review.json.id, 77);

  // 合并。
  const merged = await callTool(server, "merge_pull_request", { owner: "o", repo: "r", pullNumber: 3, merge_method: "squash" });
  assert.equal(merged.isError, false, merged.text);
  assert.equal(merged.json.merged, true);
  assert.equal(businessCalls(calls).at(-1)!.body.merge_method, "squash");
  const notMerged = await callTool(server, "merge_pull_request", { owner: "o", repo: "r", pullNumber: 3, sha: "bad" });
  assert.equal(notMerged.isError, true);
  assert.match(notMerged.text, /未合并/);

  // 删除工具：本地不再用权限模式拦截，是否允许由 GitHub App 权限决定。
  const deleted = await callTool(server, "delete_file", { owner: "o", repo: "r", path: "hello.txt", message: "rm", branch: "main", sha: "s" });
  assert.equal(deleted.isError, false, deleted.text);
  assert.equal(businessCalls(calls).at(-1)!.method, "DELETE");
  assert.equal(deleted.json.commit.sha, "del-sha");
  assert.equal((await server.listTools()).find((tool) => tool.name === "delete_file")?.annotations?.destructiveHint, true);
});

test("GitHub 创建仓库：个人安装走 /user/repos、指定组织/组织安装走 /orgs/{org}/repos、策略与默认值", async () => {
  const repoBody = (fullName: string, owner: string) => ({
    id: 9,
    full_name: fullName,
    name: "demo",
    owner: { login: owner },
    description: "demo repo",
    private: true,
    fork: false,
    archived: false,
    html_url: `https://github.com/${fullName}`,
    default_branch: "main",
    secret_token: "should-not-leak",
  });
  const personal = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "POST" && pathname === "/user/repos") return jsonRes(repoBody("acme/demo", "acme"), 201);
    if (req.method === "POST" && pathname === "/orgs/acme-org/repos") return jsonRes(repoBody("acme-org/demo", "acme-org"), 201);
    return jsonRes({ message: "unexpected" }, 500);
  });
  const server = new GithubServer({ getConfig: () => appConfig({ installationId: "777" }), fetch: personal.fn });
  const created = await callTool(server, "create_repository", { name: "demo", description: "demo repo" });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.full_name, "acme/demo");
  assert.equal(created.json.private, true);
  assert.equal(created.text.includes("should-not-leak"), false);
  const req1 = businessCalls(personal.calls).at(-1)!;
  assert.equal(req1.method, "POST");
  assert.equal(new URL(req1.url).pathname, "/user/repos");
  assert.equal(req1.headers.authorization, "Bearer inst-token-777-1");
  assert.deepEqual(req1.body, { name: "demo", description: "demo repo", private: true, auto_init: false });

  const created2 = await callTool(server, "create_repository", { name: "demo", private: false, autoInit: true });
  assert.equal(created2.isError, false, created2.text);
  assert.deepEqual(businessCalls(personal.calls).at(-1)!.body, { name: "demo", private: false, auto_init: true });

  const createdOrg = await callTool(server, "create_repository", { name: "demo", organization: "acme-org" });
  assert.equal(createdOrg.isError, false, createdOrg.text);
  const reqOrg = businessCalls(personal.calls).at(-1)!;
  assert.equal(new URL(reqOrg.url).pathname, "/orgs/acme-org/repos");
  assert.deepEqual(reqOrg.body, { name: "demo", private: true, auto_init: false });

  // 组织安装自动识别账号类型，不需要显式传 organization。
  const orgInstall = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "POST" && pathname === "/orgs/acme-org/repos") return jsonRes(repoBody("acme-org/demo", "acme-org"), 201);
    return jsonRes({ message: "unexpected" }, 500);
  }, {
    installations: [{
      id: 777,
      account: { login: "acme-org", type: "Organization" },
      repository_selection: "all",
      suspended_at: null,
      permissions: FULL_INSTALLATION_PERMISSIONS,
    }],
  });
  const orgServer = new GithubServer({ getConfig: () => appConfig({ installationId: "" }), fetch: orgInstall.fn });
  const createdByOrg = await callTool(orgServer, "create_repository", { name: "demo" });
  assert.equal(createdByOrg.isError, false, createdByOrg.text);
  const createdByOrgReq = businessCalls(orgInstall.calls).at(-1)!;
  assert.equal(new URL(createdByOrgReq.url).pathname, "/orgs/acme-org/repos");
  assert.equal(createdByOrgReq.headers.authorization, "Bearer inst-token-777-1");

  // 仓库白名单/黑名单在发起创建请求前拦截。
  const restricted = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "POST" && pathname === "/user/repos") return jsonRes(repoBody("acme/demo", "acme"), 201);
    return jsonRes({ message: "unexpected" }, 500);
  });
  const restrictedServer = new GithubServer({
    getConfig: () => appConfig({ installationId: "777", allowedRepos: ["acme/demo*"], blockedRepos: ["acme/secret"] }),
    fetch: restricted.fn,
  });
  const blockedOther = await callTool(restrictedServer, "create_repository", { name: "other" });
  assert.equal(blockedOther.isError, true);
  assert.match(blockedOther.text, /acme\/other/);
  assert.match(blockedOther.text, /不在允许范围/);
  assert.equal(businessCalls(restricted.calls).length, 0);
  const blockedSecret = await callTool(restrictedServer, "create_repository", { name: "secret" });
  assert.equal(blockedSecret.isError, true);
  assert.equal(businessCalls(restricted.calls).length, 0);
  const blockedOrg = await callTool(restrictedServer, "create_repository", { name: "x", organization: "evil-org" });
  assert.equal(blockedOrg.isError, true);
  assert.match(blockedOrg.text, /evil-org\/x/);
  assert.equal(businessCalls(restricted.calls).length, 0);
  const allowed = await callTool(restrictedServer, "create_repository", { name: "demo" });
  assert.equal(allowed.isError, false, allowed.text);
  assert.equal(businessCalls(restricted.calls).length, 1);

  const badName = await callTool(server, "create_repository", { name: "bad/name" });
  assert.equal(badName.isError, true);
  assert.match(badName.text, /不能包含斜杠/);
});

test("GitHub 权限范围 JSON 预检：不足直接说明；远程拒绝本地允许的权限时自动重新同步", async () => {
  const scope = (permissions: Record<string, string>) => ({
    installationId: "777",
    account: "acme",
    accountType: "User",
    repositorySelection: "all",
    permissions,
    checkedAt: "2026-12-18T00:00:00.000Z",
  });
  const readOnly = { contents: "read", issues: "read", pull_requests: "read", metadata: "read" };

  // 本地 JSON 判定权限不足：直接返回缺少的权限说明，不发起任何远程请求。
  const readOnlyFetch = withAppAuth(() => jsonRes({ message: "unexpected" }, 500));
  const readOnlyServer = new GithubServer({
    getConfig: () => appConfig({ installationId: "777", permissionScope: scope(readOnly) }),
    fetch: readOnlyFetch.fn,
  });
  const deniedIssue = await callTool(readOnlyServer, "update_issue", { owner: "acme", repo: "app", issueNumber: 1, title: "x" });
  assert.equal(deniedIssue.isError, true);
  assert.match(deniedIssue.text, /权限范围不足/);
  assert.match(deniedIssue.text, /Issues Write/);
  assert.equal(readOnlyFetch.calls.length, 0, "本地 JSON 判定不足时不发远程请求");
  const deniedDelete = await callTool(readOnlyServer, "delete_file", { owner: "acme", repo: "app", path: "a", message: "m", branch: "main", sha: "s" });
  assert.equal(deniedDelete.isError, true);
  assert.match(deniedDelete.text, /Contents Write/);
  const deniedRepo = await callTool(readOnlyServer, "create_repository", { name: "demo" });
  assert.equal(deniedRepo.isError, true);
  assert.match(deniedRepo.text, /Repository creation Write 或 Administration Write/);
  const deniedActions = await callTool(readOnlyServer, "list_workflow_runs", { owner: "acme", repo: "app" });
  assert.equal(deniedActions.isError, true);
  assert.match(deniedActions.text, /Actions Read/);
  assert.equal(readOnlyFetch.calls.length, 0);

  // create_repository 接受 Repository creation 或 Administration 写权限。
  const repoTool = githubToolSpecs().find((spec) => spec.name === "create_repository")!;
  assert.equal(checkGithubToolPermission(repoTool, scope({ repository_creation: "write" })), undefined);
  assert.equal(checkGithubToolPermission(repoTool, scope({ administration: "write" })), undefined);
  assert.match(
    checkGithubToolPermission(repoTool, scope({ administration: "read" })) || "",
    /Repository creation Write 或 Administration Write/,
  );

  // 本地 JSON 认为 contents=write，但 GitHub 返回 403：自动重新同步并落盘为 contents=read，再给出明确说明。
  const installations = [{
    id: 777,
    account: { login: "acme", type: "User" },
    repository_selection: "all",
    suspended_at: null,
    permissions: { ...readOnly, contents: "write" },
  }];
  const resyncFetch = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "PUT" && pathname === "/repos/acme/app/contents/a.txt") {
      installations[0].permissions = { ...readOnly };
      return jsonRes({ message: "Resource not accessible by integration" }, 403, { "x-accepted-github-permissions": "contents=write" });
    }
    return jsonRes({ message: "unexpected" }, 500);
  }, { installations });
  let currentCfg: GithubConfig = appConfig({ installationId: "777", permissionScope: scope({ ...readOnly, contents: "write" }) });
  const synced: any[] = [];
  const resyncServer = new GithubServer({
    getConfig: () => currentCfg,
    fetch: resyncFetch.fn,
    onPermissionScope: (nextScope) => {
      synced.push(nextScope);
      currentCfg = { ...currentCfg, permissionScope: nextScope };
    },
  });
  const deniedRemote = await callTool(resyncServer, "create_or_update_file", {
    owner: "acme", repo: "app", path: "a.txt", content: "abc", message: "m", branch: "main",
  });
  assert.equal(deniedRemote.isError, true);
  assert.match(deniedRemote.text, /权限范围不足/);
  assert.match(deniedRemote.text, /Contents Write/);
  assert.match(deniedRemote.text, /自动重新同步/);
  assert.equal(synced.length, 1);
  assert.equal(synced[0].installationId, "777");
  assert.equal(synced[0].permissions.contents, "read");
  assert.equal(currentCfg.permissionScope?.permissions?.contents, "read");
  assert.ok(resyncFetch.calls.some((req) => req.method === "GET" && new URL(req.url).pathname === "/app/installations"));
  // 再次调用直接命中本地 JSON 预检，不再发远程请求。
  const callsBeforeSecond = resyncFetch.calls.length;
  const blockedAgain = await callTool(resyncServer, "create_or_update_file", {
    owner: "acme", repo: "app", path: "a.txt", content: "abc", message: "m", branch: "main",
  });
  assert.equal(blockedAgain.isError, true);
  assert.match(blockedAgain.text, /权限范围不足/);
  assert.equal(resyncFetch.calls.length, callsBeforeSecond, "第二次本地预检即拦截，无远程请求");

  // 远程 403 但重新同步后该权限仍允许：说明不是权限范围缺失，给出资源级提示。
  const staleFetch = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "POST" && pathname === "/repos/acme/app/issues") {
      return jsonRes({ message: "Resource not accessible by integration" }, 403);
    }
    return jsonRes({ message: "unexpected" }, 500);
  }, {
    installations: [{
      id: 777,
      account: { login: "acme", type: "User" },
      repository_selection: "selected",
      suspended_at: null,
      permissions: { ...readOnly, issues: "write" },
    }],
  });
  let staleCfg: GithubConfig = appConfig({ installationId: "777", permissionScope: scope({ ...readOnly, issues: "write" }) });
  const staleSynced: any[] = [];
  const staleServer = new GithubServer({
    getConfig: () => staleCfg,
    fetch: staleFetch.fn,
    onPermissionScope: (nextScope) => {
      staleSynced.push(nextScope);
      staleCfg = { ...staleCfg, permissionScope: nextScope };
    },
  });
  const stillDenied = await callTool(staleServer, "create_issue", { owner: "acme", repo: "app", title: "x" });
  assert.equal(stillDenied.isError, true);
  assert.match(stillDenied.text, /Resource not accessible by integration/);
  assert.match(stillDenied.text, /新同步的远程权限也仍允许/);
  assert.equal(staleSynced.length, 1);
  assert.equal(staleCfg.permissionScope?.permissions?.issues, "write");
});

test("GitHub sync_permissions 工具：Agent 主动要求时重新向 GitHub 同步并回写本地权限 JSON", async () => {
  const installations = [{
    id: 777,
    account: { login: "acme", type: "User" },
    repository_selection: "all",
    suspended_at: null,
    permissions: { contents: "write", metadata: "read", administration: "write" },
  }];
  const remote = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "POST" && pathname === "/user/repos") {
      return jsonRes({
        id: 9,
        full_name: "acme/demo",
        name: "demo",
        owner: { login: "acme" },
        private: true,
        default_branch: "main",
        html_url: "https://github.com/acme/demo",
      }, 201);
    }
    return jsonRes({ message: "unexpected" }, 500);
  }, { installations });
  let cfg: GithubConfig = appConfig({
    installationId: "777",
    permissionScope: {
      installationId: "777",
      account: "acme",
      accountType: "User",
      repositorySelection: "all",
      permissions: { contents: "read", metadata: "read" },
      checkedAt: "old",
    },
  });
  const synced: any[] = [];
  const server = new GithubServer({
    getConfig: () => cfg,
    fetch: remote.fn,
    onPermissionScope: (scope) => {
      synced.push(scope);
      cfg = { ...cfg, permissionScope: scope };
    },
  });

  // 本地旧 JSON 缺少创建仓库权限：快速预检直接说明，并提示 Agent 可调用 sync_permissions。
  const blocked = await callTool(server, "create_repository", { name: "demo" });
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /Repository creation Write 或 Administration Write/);
  assert.match(blocked.text, /sync_permissions/);
  assert.equal(remote.calls.length, 0, "本地权限不足时预检不应发远程请求");

  // Agent 主动调用 sync_permissions：执行一次远程查询并回写本地权限范围。
  const syncedResult = await callTool(server, "sync_permissions");
  assert.equal(syncedResult.isError, false, syncedResult.text);
  assert.equal(syncedResult.json.installationId, "777");
  assert.equal(syncedResult.json.permissions.administration, "write");
  assert.match(syncedResult.json.summary, /administration=write/);
  assert.equal(synced.length, 1);
  assert.equal(cfg.permissionScope?.checkedAt, synced[0].checkedAt);
  assert.ok(remote.calls.some((req) => req.method === "GET" && new URL(req.url).pathname === "/app/installations"));

  // 再调用 create_repository 时本地预检通过，真正创建仓库。
  const created = await callTool(server, "create_repository", { name: "demo" });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.full_name, "acme/demo");
});

test("GitHub App 安装发现：仓库级自动发现、未安装报错、多安装要求 installationId", async () => {
  const repoBody = { id: 1, full_name: "acme/app", name: "app", owner: { login: "acme" }, default_branch: "main" };
  const discovered = withAppAuth((req) => {
    const pathname = new URL(req.url).pathname;
    if (req.method === "GET" && pathname === "/repos/acme/app") return jsonRes(repoBody);
    return jsonRes({ message: "unexpected" }, 500);
  }, { repoInstallations: { "acme/app": "888" } });
  const server = new GithubServer({ getConfig: () => appConfig({ installationId: "" }), fetch: discovered.fn });
  const first = await callTool(server, "get_repository", { owner: "acme", repo: "app" });
  assert.equal(first.isError, false, first.text);
  assert.equal(first.json.full_name, "acme/app");
  const discoveryCalls = discovered.calls.filter((req) => new URL(req.url).pathname === "/repos/acme/app/installation");
  assert.equal(discoveryCalls.length, 1);
  const discoverJwt = discoveryCalls[0].headers.authorization.replace(/^Bearer /, "");
  assert.equal(decodeJwt(discoverJwt).valid, true, "仓库安装发现使用 App JWT");
  const tokenCalls = discovered.calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname));
  assert.equal(tokenCalls.length, 1);
  assert.equal(new URL(tokenCalls[0].url).pathname, "/app/installations/888/access_tokens");
  assert.equal(tokenCalls[0].headers.authorization, `Bearer ${discoverJwt}`);
  const repoCalls = businessCalls(discovered.calls).filter((req) => new URL(req.url).pathname === "/repos/acme/app");
  assert.equal(repoCalls[0].headers.authorization, "Bearer inst-token-888-1");

  const second = await callTool(server, "get_repository", { owner: "acme", repo: "app" });
  assert.equal(second.isError, false, second.text);
  assert.equal(discovered.calls.filter((req) => new URL(req.url).pathname === "/repos/acme/app/installation").length, 1, "安装 ID 应缓存");
  assert.equal(discovered.calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname)).length, 1, "安装令牌应缓存");

  // 仓库未安装到 App。
  const notInstalled = withAppAuth(() => jsonRes({ message: "unexpected" }, 500), { repoInstallations: {} });
  const notInstalledServer = new GithubServer({ getConfig: () => appConfig({ installationId: "" }), fetch: notInstalled.fn });
  const missing = await callTool(notInstalledServer, "get_repository", { owner: "other", repo: "none" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /无法定位仓库 other\/none 的 GitHub App 安装/);
  assert.match(missing.text, /已安装到该仓库/);
  assert.equal(notInstalled.calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname)).length, 0);

  // 多个安装：未填 installationId 时非仓库工具无法确定安装；填写后固定使用该安装。
  const multipleInstalls = [
    { id: 111, account: { login: "one" } },
    { id: 222, account: { login: "two" } },
  ];
  const multi = withAppAuth(() => jsonRes({ total_count: 0, items: [] }), { installations: multipleInstalls });
  const multiServer = new GithubServer({ getConfig: () => appConfig({ installationId: "" }), fetch: multi.fn });
  const ambiguous = await callTool(multiServer, "search_repositories", { query: "x" });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /多个安装/);
  assert.match(ambiguous.text, /installationId/);
  const multiConnection = await multiServer.testConnection();
  assert.equal(multiConnection.ok, false);
  assert.match(multiConnection.error || "", /多个安装/);

  const pinned = withAppAuth(() => jsonRes({ total_count: 0, items: [] }), { installations: multipleInstalls });
  const pinnedServer = new GithubServer({ getConfig: () => appConfig({ installationId: "222" }), fetch: pinned.fn });
  const search = await callTool(pinnedServer, "search_repositories", { query: "x" });
  assert.equal(search.isError, false, search.text);
  const pinnedTokens = pinned.calls.filter((req) => /\/access_tokens$/.test(new URL(req.url).pathname));
  assert.equal(pinnedTokens.length, 1);
  assert.equal(new URL(pinnedTokens[0].url).pathname, "/app/installations/222/access_tokens");
});

test("GitHub 工具清单与页面描述一致，且描述/参数不丢失", () => {
  const specs = githubToolSpecs();
  assert.equal(specs.length, 27);
  assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length);
  for (const spec of specs) {
    assert.ok(spec.description.trim().length > 0);
    assert.equal(spec.inputSchema.type, "object");
  }
  const server = new GithubServer({ getConfig: () => appConfig() });
  const described = server.describe();
  assert.equal(described.length, specs.length);
  assert.equal(described.every((item) => item.available), true);
  assert.equal(described.find((item) => item.name === "merge_pull_request")?.kind, "write");
  assert.equal(described.find((item) => item.name === "delete_file")?.kind, "destructive");
  // 确认 async 取消不残留计时器（仅等待一个 tick）。
  return delay(1).then(() => undefined);
});
