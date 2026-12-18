/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret, SECRET_KEY_FILE, TokenVault } from "../shared/secret.ts";
import { registerBuiltinPage } from "../shared/builtin-page.ts";
import { apply as applyGithub } from "../sub/github/index.ts";
import { apply as applyGitlab } from "../sub/gitlab/index.ts";

function makeCtx(saved: Record<string, any>) {
  const apis = new Map<string, any>();
  const pages: Array<{ path: string; handler: any; entry: any }> = [];
  const logs: Array<{ level: string; message: string; detail?: unknown }> = [];
  const cleanups: Array<() => unknown> = [];
  let registered: any;
  const logger = {
    debug() {},
    info(message: string, detail?: unknown) { logs.push({ level: "info", message, detail }); },
    warn(message: string, detail?: unknown) { logs.push({ level: "warn", message, detail }); },
    error(message: string, detail?: unknown) { logs.push({ level: "error", message, detail }); },
  };
  const ctx: any = {
    apiVersion: "1.0.0",
    logger,
    signal: new AbortController().signal,
    config: {
      async read(file = "config.json") {
        return saved[file] === undefined ? {} : structuredClone(saved[file]);
      },
      async save(file: string, value: unknown) {
        saved[file] = structuredClone(value);
      },
    },
    web: {
      page(path: string, handler: any, entry?: any) {
        pages.push({ path, handler, entry });
        return () => {};
      },
      api(path: string, handler: any) {
        apis.set(path, handler);
        return () => {};
      },
    },
    tools: { register() { return () => {}; } },
    provide() {},
    get(name: string) {
      if (name === "mcp") {
        return {
          registerBuiltin(server: any) {
            registered = server;
            return () => {};
          },
          async builtinChanged() {},
        };
      }
      return undefined;
    },
    effect<T>(fn: () => T): T {
      const result = fn();
      if (typeof result === "function") cleanups.push(result as unknown as () => unknown);
      return result;
    },
    on() { return () => {}; },
    emit() {},
  };
  return {
    ctx,
    apis,
    pages,
    logs,
    get server() { return registered; },
    cleanups,
  };
}

async function callApi(handler: any, body: unknown) {
  let status = 0;
  let payload = "";
  const req: any = {
    method: "POST",
    headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body ?? {}), "utf8");
    },
  };
  const res: any = {
    writeHead(code: number) {
      status = code;
    },
    end(text: unknown) {
      payload = text === undefined ? "" : String(text);
    },
  };
  await handler(req, res, { signal: new AbortController().signal });
  return { status, json: payload ? JSON.parse(payload) : null };
}

test("AES-256-GCM 加解密：随机 IV、认证失败、格式校验", () => {
  const key = randomBytes(32);
  const a = encryptSecret("ghp_token_123", key);
  const b = encryptSecret("ghp_token_123", key);
  assert.match(a, /^enc:v1:/);
  assert.notEqual(a, b, "每次加密应使用随机 IV");
  assert.equal(a.includes("ghp_token_123"), false);
  assert.equal(decryptSecret(a, key), "ghp_token_123");
  assert.equal(decryptSecret(b, key), "ghp_token_123");
  assert.throws(() => encryptSecret("", key), /不能为空/);
  assert.throws(() => encryptSecret("x", Buffer.alloc(16)), /32 字节/);
  assert.throws(() => decryptSecret(a, randomBytes(32)), /解密失败/);
  const tampered = `${a.slice(0, -2)}${a.endsWith("A") ? "BB" : "AA"}`;
  assert.throws(() => decryptSecret(tampered, key), /解密失败/);
  assert.throws(() => decryptSecret("plain-token", key), /不支持的密文格式/);
  assert.throws(() => decryptSecret("enc:v1:abc.def", key), /格式无效/);
  assert.throws(() => decryptSecret(a, Buffer.alloc(8)), /32 字节/);
});

test("TokenVault 在子插件自己的配置目录生成并复用密钥文件", async () => {
  const saved: Record<string, any> = {};
  const config: any = {
    async read(file: string) { return saved[file] === undefined ? {} : structuredClone(saved[file]); },
    async save(file: string, value: unknown) { saved[file] = structuredClone(value); },
  };
  const vault = new TokenVault(config);
  const enc1 = await vault.encrypt("glpat-secret");
  const keyFile = saved[SECRET_KEY_FILE];
  assert.equal(keyFile.version, 1);
  assert.equal(Buffer.from(keyFile.key, "base64url").length, 32);
  assert.equal(JSON.stringify(saved).includes("glpat-secret"), false);
  const enc2 = await vault.encrypt("glpat-secret");
  assert.notEqual(enc1, enc2);
  assert.equal(saved[SECRET_KEY_FILE].key, keyFile.key, "已有密钥不应被覆盖");

  const second = new TokenVault(config);
  assert.equal(await second.decrypt(enc1), "glpat-secret");
  assert.equal(await second.decrypt(enc2), "glpat-secret");

  // 新实例在无密钥文件时不会为了解密而生成新密钥
  const third = new TokenVault({
    async read() { return {}; },
    async save() { throw new Error("不应写入"); },
  } as any);
  await assert.rejects(third.decrypt(enc1), /缺少密钥文件/);

  // 损坏的密钥文件应报错且不应被覆盖
  const corruptSaved: Record<string, any> = { [SECRET_KEY_FILE]: { version: 1, key: "bad" } };
  const corrupt = new TokenVault({
    async read(file: string) { return structuredClone(corruptSaved[file] ?? {}); },
    async save(file: string, value: unknown) { corruptSaved[file] = structuredClone(value); },
  } as any);
  await assert.rejects(corrupt.encrypt("x"), /密钥文件.*损坏/);
  assert.equal(corruptSaved[SECRET_KEY_FILE].key, "bad");
});

test("GitHub 子插件：App ID + 私钥加密保存、旧配置清理、清除与密钥缺失恢复", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString().trim();
  const saved: Record<string, any> = {
    "config.json": {
      enabled: true,
      token: "ghp_legacy_plain",
      tokenEnc: "enc:v1:legacy",
      permissionMode: "readonly",
      apiUrl: "https://api.github.com",
      allowedRepos: ["acme/*"],
      timeoutSeconds: 45,
    },
  };
  const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fetchCalls: string[] = [];
  let remotePermissions: Record<string, string> = { contents: "write", administration: "write", metadata: "read" };
  const fakeFetch = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = String(init.method || "GET");
    fetchCalls.push(`${method} ${url.pathname}`);
    if (method === "GET" && url.pathname === "/app") {
      return jsonRes({ id: 12345, slug: "whale-bot", name: "Whale Bot", html_url: "https://github.com/apps/whale-bot" });
    }
    if (method === "GET" && url.pathname === "/app/installations") {
      return jsonRes([{
        id: 777,
        account: { login: "whalelife-dudu", type: "User" },
        repository_selection: "selected",
        suspended_at: null,
        permissions: { ...remotePermissions },
      }]);
    }
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      return jsonRes({ token: "inst-token-777", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (method === "PUT" && url.pathname === "/repos/whalelife-dudu/demo/contents/a.txt") {
      // 远程权限已降为只读，但本地 JSON 仍写着 contents=write：应自动重新同步。
      remotePermissions = { contents: "read", administration: "write", metadata: "read" };
      return jsonRes({ message: "Resource not accessible by integration" }, 403, { "x-accepted-github-permissions": "contents=write" });
    }
    return jsonRes({ message: "unexpected" }, 500);
  };
  const env = makeCtx(saved);
  await applyGithub(env.ctx, { fetch: fakeFetch });

  // 旧版 PAT 配置与本地 permissionMode 在加载时清理，不会生成加密密钥文件
  assert.equal("token" in saved["config.json"], false);
  assert.equal("tokenEnc" in saved["config.json"], false);
  assert.equal("permissionMode" in saved["config.json"], false);
  assert.equal(saved["config.json"].apiUrl, "https://api.github.com");
  assert.deepEqual(saved["config.json"].allowedRepos, ["acme/*"]);
  assert.equal(SECRET_KEY_FILE in saved, false, "旧令牌清理不应创建新密钥文件");
  assert.equal(JSON.stringify(saved).includes("ghp_legacy_plain"), false);
  assert.equal((await env.server.status()).configured, false);
  assert.deepEqual(await env.server.listTools(), []);
  assert.ok(env.logs.some((item) => /改用 GitHub App 认证/.test(item.message)));

  // 页面保存 App 配置：请求/响应/日志都不含私钥明文，落盘为密文
  const saveApi = env.apis.get("/plugins/mcp/github/save");
  assert.ok(saveApi);
  const r1 = await callApi(saveApi, {
    enabled: true,
    appId: "12345",
    privateKey: privateKeyPem,
    clearPrivateKey: false,
    installationId: "777",
    url: "https://api.github.com",
    allowedList: "acme/*",
    blockedList: "",
    timeoutSeconds: 30,
    allowedTools: "get_*",
    blockedTools: "get_secret",
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.config.appId, "12345");
  assert.equal(r1.json.config.hasPrivateKey, true);
  assert.equal("privateKey" in r1.json.config, false);
  assert.equal(JSON.stringify(r1.json).includes("BEGIN RSA PRIVATE KEY"), false);
  assert.equal(JSON.stringify(saved).includes("BEGIN RSA PRIVATE KEY"), false);
  assert.equal(JSON.stringify(env.logs).includes("BEGIN RSA PRIVATE KEY"), false);
  assert.equal("privateKey" in saved["config.json"], false);
  assert.equal("token" in saved["config.json"], false);
  assert.equal("permissionMode" in saved["config.json"], false);
  assert.match(saved["config.json"].privateKeyEnc, /^enc:v1:/);
  const key = Buffer.from(saved[SECRET_KEY_FILE].key, "base64url");
  assert.equal(decryptSecret(saved["config.json"].privateKeyEnc, key), privateKeyPem);
  assert.equal(JSON.stringify(saved[SECRET_KEY_FILE]).includes("BEGIN RSA PRIVATE KEY"), false);
  assert.deepEqual(saved["config.json"].allowedTools, ["get_*"]);
  assert.equal((await env.server.status()).configured, true);
  assert.ok((await env.server.listTools()).some((tool: any) => tool.name === "get_me"));
  assert.equal("permissionScope" in saved["config.json"], false, "保存本身尚未同步权限范围");
  assert.match((await env.server.status()).detail || "", /权限范围未查询/);

  // 点击「测试连接」：向 GitHub 询问权限范围并同步到本地 config.json
  const testApi = env.apis.get("/plugins/mcp/github/test");
  assert.ok(testApi);
  const tested = await callApi(testApi, {});
  assert.equal(tested.status, 200, JSON.stringify(tested.json));
  assert.equal(tested.json.ok, true);
  assert.match(tested.json.detail || "", /权限：/);
  assert.match(tested.json.detail || "", /administration=write/);
  assert.equal(saved["config.json"].permissionScope.installationId, "777");
  assert.equal(saved["config.json"].permissionScope.account, "whalelife-dudu");
  assert.equal(saved["config.json"].permissionScope.accountType, "User");
  assert.equal(saved["config.json"].permissionScope.repositorySelection, "selected");
  assert.deepEqual(saved["config.json"].permissionScope.permissions, {
    contents: "write",
    administration: "write",
    metadata: "read",
  });
  assert.ok(fetchCalls.includes("GET /app/installations"));
  assert.ok(fetchCalls.includes("POST /app/installations/777/access_tokens"));
  assert.match((await env.server.status()).detail || "", /仓库范围 selected/);

  // 只改非认证字段时保留已同步的权限范围 JSON（同时清掉工具过滤，便于调用写工具验证自动重同步）
  const r1b = await callApi(saveApi, {
    enabled: true,
    appId: "12345",
    privateKey: "",
    clearPrivateKey: false,
    installationId: "777",
    url: "https://api.github.com",
    allowedList: "",
    blockedList: "",
    timeoutSeconds: 45,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(r1b.status, 200, JSON.stringify(r1b.json));
  assert.equal(saved["config.json"].permissionScope.installationId, "777");
  assert.equal(decryptSecret(saved["config.json"].privateKeyEnc, key), privateKeyPem);

  // 远程拒绝本地 JSON 允许的权限：自动重新同步并回写 config.json 的 permissionScope，私钥密文保持可用。
  const deniedAfterChange = await env.server.callTool("create_or_update_file", {
    owner: "whalelife-dudu",
    repo: "demo",
    path: "a.txt",
    content: "abc",
    message: "m",
    branch: "main",
  });
  assert.equal(deniedAfterChange.isError, true);
  assert.match(deniedAfterChange.content?.[0]?.text || "", /权限范围不足/);
  assert.match(deniedAfterChange.content?.[0]?.text || "", /Contents Write/);
  assert.match(deniedAfterChange.content?.[0]?.text || "", /自动重新同步/);
  assert.equal(saved["config.json"].permissionScope.permissions.contents, "read");
  assert.equal(decryptSecret(saved["config.json"].privateKeyEnc, key), privateKeyPem);
  assert.match((await env.server.status()).detail || "", /contents=read/);
  const encryptedSnapshot = structuredClone(saved);

  // 留空私钥只改其它字段：保留原私钥密文；修改安装 ID 时清空旧权限范围等待重新测试同步
  const r2 = await callApi(saveApi, {
    enabled: true,
    appId: "12345",
    privateKey: "",
    clearPrivateKey: false,
    installationId: "888",
    url: "https://api.github.com",
    allowedList: "acme/*",
    blockedList: "",
    timeoutSeconds: 60,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal(saved["config.json"].installationId, "888");
  assert.equal("permissionScope" in saved["config.json"], false);
  assert.match(saved["config.json"].privateKeyEnc, /^enc:v1:/);
  assert.equal(decryptSecret(saved["config.json"].privateKeyEnc, key), privateKeyPem);

  // 重新加载（新插件实例）能解密并恢复全部工具；顺带清理残留旧字段时不丢私钥密文
  const reloadSaved = structuredClone(saved);
  reloadSaved["config.json"].permissionMode = "readonly";
  const restarted = makeCtx(reloadSaved);
  await applyGithub(restarted.ctx);
  assert.equal("permissionMode" in reloadSaved["config.json"], false);
  assert.equal(decryptSecret(reloadSaved["config.json"].privateKeyEnc, key), privateKeyPem);
  assert.equal((await restarted.server.status()).configured, true);
  assert.equal((await restarted.server.listTools()).length, 27);

  // 清除私钥：配置里不再保留明文或密文字段
  const r3 = await callApi(saveApi, {
    enabled: true,
    appId: "12345",
    privateKey: "",
    clearPrivateKey: true,
    installationId: "777",
    url: "https://api.github.com",
    allowedList: "",
    blockedList: "",
    timeoutSeconds: 60,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(r3.status, 200, JSON.stringify(r3.json));
  assert.equal(r3.json.config.hasPrivateKey, false);
  assert.equal("privateKeyEnc" in saved["config.json"], false);
  assert.equal("privateKey" in saved["config.json"], false);
  assert.equal((await env.server.status()).configured, false);

  // 密钥文件丢失：不解密、不生成新密钥；状态提示错误，重新填私钥后自动创建新密钥恢复
  const missing = structuredClone(encryptedSnapshot);
  delete missing[SECRET_KEY_FILE];
  const missingEnv = makeCtx(missing);
  await applyGithub(missingEnv.ctx);
  const missingStatus = await missingEnv.server.status();
  assert.equal(missingStatus.configured, false);
  assert.match(missingStatus.detail || "", /无法解密/);
  assert.match(missingStatus.error || "", /缺少密钥文件|无法解密/);
  assert.deepEqual(await missingEnv.server.listTools(), []);
  assert.equal(SECRET_KEY_FILE in missing, false, "解密失败时不应生成新密钥");
  assert.match(missing["config.json"].privateKeyEnc, /^enc:v1:/, "密文应保留，等待用户重新填写");
  const recoverApi = missingEnv.apis.get("/plugins/mcp/github/save");
  const recovered = await callApi(recoverApi, {
    enabled: true,
    appId: "12345",
    privateKey: privateKeyPem,
    clearPrivateKey: false,
    installationId: "777",
    url: "https://api.github.com",
    allowedList: "",
    blockedList: "",
    timeoutSeconds: 30,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
  assert.ok(missing[SECRET_KEY_FILE]?.key, "重新保存时应创建新密钥");
  const newKey = Buffer.from(missing[SECRET_KEY_FILE].key, "base64url");
  assert.equal(decryptSecret(missing["config.json"].privateKeyEnc, newKey), privateKeyPem);
  assert.equal(JSON.stringify(missing).includes("BEGIN RSA PRIVATE KEY"), false);
  const recoveredStatus = await missingEnv.server.status();
  assert.equal(recoveredStatus.configured, true);

  // 密钥不匹配（有效长度但错误密钥）：状态报错，密文保留
  const wrongKey = structuredClone(encryptedSnapshot);
  wrongKey[SECRET_KEY_FILE] = { version: 1, key: randomBytes(32).toString("base64url") };
  const wrongEnv = makeCtx(wrongKey);
  await applyGithub(wrongEnv.ctx);
  const wrongStatus = await wrongEnv.server.status();
  assert.equal(wrongStatus.configured, false);
  assert.match(wrongStatus.error || "", /解密失败/);
  assert.match(wrongKey["config.json"].privateKeyEnc, /^enc:v1:/);
});

test("GitLab 子插件：独立密钥加密保存 Token、清除与缺失密钥提示", async () => {
  const saved: Record<string, any> = {
    "config.json": { enabled: true, token: "glpat_legacy", gitlabUrl: "https://gitlab.example.com", permissionMode: "readonly" },
  };
  const env = makeCtx(saved);
  await applyGitlab(env.ctx);
  assert.equal("token" in saved["config.json"], false);
  assert.match(saved["config.json"].tokenEnc, /^enc:v1:/);
  assert.equal(JSON.stringify(saved).includes("glpat_legacy"), false);
  assert.equal(saved["config.json"].gitlabUrl, "https://gitlab.example.com");
  const key = Buffer.from(saved[SECRET_KEY_FILE].key, "base64url");
  assert.equal(decryptSecret(saved["config.json"].tokenEnc, key), "glpat_legacy");
  assert.equal((await env.server.status()).configured, true);
  assert.equal((await env.server.listTools()).length, 16);

  const saveApi = env.apis.get("/plugins/mcp/gitlab/save");
  const r1 = await callApi(saveApi, {
    enabled: true,
    token: "glpat_new",
    clearToken: false,
    url: "https://gitlab.example.com/api/v4",
    permissionMode: "modify",
    allowedList: "group/*",
    blockedList: "",
    timeoutSeconds: 20,
    allowedTools: "",
    blockedTools: "delete_*",
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r1.json.config.hasToken, true);
  assert.equal(JSON.stringify(r1.json).includes("glpat_new"), false);
  assert.equal(JSON.stringify(saved).includes("glpat_new"), false);
  assert.equal(saved["config.json"].gitlabUrl, "https://gitlab.example.com");
  assert.equal(decryptSecret(saved["config.json"].tokenEnc, key), "glpat_new");
  assert.equal(saved[SECRET_KEY_FILE].key, key.toString("base64url"), "同一子插件复用已有密钥文件");

  const snapshot = structuredClone(saved);
  const restarted = makeCtx(snapshot);
  await applyGitlab(restarted.ctx);
  assert.equal((await restarted.server.status()).configured, true);
  assert.equal((await restarted.server.listTools()).length, 27, "modify 模式暴露 27 个工具（不含 2 个删除工具）");

  const r2 = await callApi(restarted.apis.get("/plugins/mcp/gitlab/save"), {
    enabled: true,
    token: "",
    clearToken: true,
    url: "https://gitlab.com",
    permissionMode: "readonly",
    allowedList: "",
    blockedList: "",
    timeoutSeconds: 60,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal("tokenEnc" in snapshot["config.json"], false);
  assert.equal("token" in snapshot["config.json"], false);
  assert.equal((await restarted.server.status()).configured, false);

  const missing = structuredClone(saved);
  delete missing[SECRET_KEY_FILE];
  const missingEnv = makeCtx(missing);
  await applyGitlab(missingEnv.ctx);
  const status = await missingEnv.server.status();
  assert.equal(status.configured, false);
  assert.match(status.detail || "", /无法解密/);
  assert.match(status.error || "", /缺少密钥文件/);
  assert.deepEqual(await missingEnv.server.listTools(), []);
});

test("内置设置页：GitHub 只展示 App ID/私钥/安装 ID，GitLab 保留令牌与权限模式，页面脚本可解析", async () => {
  async function render(env: ReturnType<typeof makeCtx>, path: string): Promise<string> {
    const page = env.pages.find((item) => item.path === path);
    assert.ok(page, `应注册设置页 ${path}`);
    let html = "";
    await page.handler({}, {
      writeHead() {},
      end(text: unknown) { html = String(text ?? ""); },
    });
    const match = /<script>([\s\S]*)<\/script>/.exec(html);
    assert.ok(match, "页面应包含内联脚本");
    assert.doesNotThrow(() => new Function(match[1]), "页面脚本应能通过 JS 语法解析");
    return html;
  }

  const githubEnv = makeCtx({});
  await applyGithub(githubEnv.ctx);
  const githubHtml = await render(githubEnv, "/plugins/mcp/github/");
  assert.match(githubHtml, /id="appId"/);
  assert.match(githubHtml, /id="privateKey"/);
  assert.match(githubHtml, /id="installationId"/);
  assert.match(githubHtml, /id="clearPrivateKey"/);
  assert.equal(githubHtml.includes('id="permissionMode"'), false, "GitHub 页面不应再出现本地权限模式");
  assert.equal(githubHtml.includes('id="token"'), false, "GitHub 页面不应再出现 PAT 令牌输入框");
  assert.equal(githubHtml.includes("hasPrivateKey"), true);

  const gitlabEnv = makeCtx({});
  await applyGitlab(gitlabEnv.ctx);
  const gitlabHtml = await render(gitlabEnv, "/plugins/mcp/gitlab/");
  assert.match(gitlabHtml, /id="token"/);
  assert.match(gitlabHtml, /id="permissionMode"/);
  assert.match(gitlabHtml, /id="clearToken"/);
  assert.equal(gitlabHtml.includes("hasToken"), true);

  // 向后兼容：旧版 GitLab 子插件描述符没有 fields 字段时，设置页也不应抛 reading 'map'。
  const legacyEnv = makeCtx({});
  registerBuiltinPage(legacyEnv.ctx, {
    id: "gitlab",
    title: "GitLab MCP",
    basePath: "/plugins/mcp/gitlab/",
    intro: "legacy",
    urlLabel: "GitLab 地址",
    urlKey: "gitlabUrl",
    urlPlaceholder: "https://gitlab.com",
    urlHint: "",
    tokenLabel: "GitLab 令牌",
    tokenPlaceholder: "glpat-...",
    tokenHint: "legacy token hint",
    allowLabel: "允许的项目",
    allowKey: "allowedProjects",
    allowHint: "",
    allowPlaceholder: "",
    blockLabel: "禁止的项目",
    blockKey: "blockedProjects",
    blockHint: "",
    blockPlaceholder: "",
    modeHint: "legacy mode hint",
    toolPrefix: "mcp__gitlab__",
    async state() { return { config: {}, tools: [] }; },
    async save() { return { config: {}, tools: [] }; },
    async test() { return { ok: true }; },
  } as any);
  const legacyHtml = await render(legacyEnv, "/plugins/mcp/gitlab/");
  assert.match(legacyHtml, /id="token"/);
  assert.match(legacyHtml, /id="permissionMode"/);
  assert.match(legacyHtml, /id="clearToken"/);
  assert.match(legacyHtml, /legacy token hint/);
  assert.match(legacyHtml, /legacy mode hint/);
});
