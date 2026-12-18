/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret, SECRET_KEY_FILE, TokenVault } from "../shared/secret.ts";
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

test("GitHub 子插件：旧版明文 Token 自动迁移、加密保存、清除与密钥缺失恢复", async () => {
  const saved: Record<string, any> = {
    "config.json": {
      enabled: true,
      token: "ghp_legacy_plain",
      apiUrl: "https://api.github.com",
      permissionMode: "readonly",
      allowedRepos: ["acme/*"],
      timeoutSeconds: 45,
    },
  };
  const env = makeCtx(saved);
  await applyGithub(env.ctx);

  // 旧版明文 token 加载时迁移为密文并删除明文
  assert.equal("token" in saved["config.json"], false);
  assert.match(saved["config.json"].tokenEnc, /^enc:v1:/);
  assert.equal(saved["config.json"].apiUrl, "https://api.github.com");
  assert.equal(saved["config.json"].permissionMode, "readonly");
  assert.equal(JSON.stringify(saved["config.json"]).includes("ghp_legacy_plain"), false);
  assert.equal(JSON.stringify(saved[SECRET_KEY_FILE]).includes("ghp_legacy_plain"), false);
  const key = Buffer.from(saved[SECRET_KEY_FILE].key, "base64url");
  assert.equal(decryptSecret(saved["config.json"].tokenEnc, key), "ghp_legacy_plain");
  assert.equal((await env.server.status()).configured, true);
  assert.ok((await env.server.listTools()).some((tool: any) => tool.name === "get_me"));
  assert.ok(env.logs.some((item) => /迁移为加密保存/.test(item.message)));

  // 页面保存新 Token：请求/响应都不含明文，落盘为密文
  const saveApi = env.apis.get("/plugins/mcp/github/save");
  assert.ok(saveApi);
  const r1 = await callApi(saveApi, {
    enabled: true,
    token: "ghp_new_token",
    clearToken: false,
    url: "https://api.github.com",
    permissionMode: "modify",
    allowedList: "acme/*",
    blockedList: "",
    timeoutSeconds: 30,
    allowedTools: "get_*",
    blockedTools: "get_secret",
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.config.hasToken, true);
  assert.equal(JSON.stringify(r1.json).includes("ghp_new_token"), false);
  assert.equal(JSON.stringify(saved).includes("ghp_new_token"), false);
  assert.match(saved["config.json"].tokenEnc, /^enc:v1:/);
  assert.equal(decryptSecret(saved["config.json"].tokenEnc, key), "ghp_new_token");
  assert.deepEqual(saved["config.json"].allowedTools, ["get_*"]);
  assert.equal((await env.server.status()).configured, true);
  const encryptedSnapshot = structuredClone(saved);

  // 留空 Token 只改其它字段：保留原 Token
  const r2 = await callApi(saveApi, {
    enabled: true,
    token: "",
    clearToken: false,
    url: "https://api.github.com",
    permissionMode: "readonly",
    allowedList: "acme/*",
    blockedList: "",
    timeoutSeconds: 60,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal(saved["config.json"].permissionMode, "readonly");
  assert.match(saved["config.json"].tokenEnc, /^enc:v1:/);
  assert.equal(decryptSecret(saved["config.json"].tokenEnc, key), "ghp_new_token");

  // 重新加载（新插件实例）能解密并恢复工具
  const restarted = makeCtx(structuredClone(saved));
  await applyGithub(restarted.ctx);
  assert.equal((await restarted.server.status()).configured, true);
  assert.ok((await restarted.server.listTools()).some((tool: any) => tool.name === "get_repository"));

  // 清除 Token：配置里不再保留明文或密文字段
  const r3 = await callApi(saveApi, {
    enabled: true,
    token: "",
    clearToken: true,
    url: "https://api.github.com",
    permissionMode: "readonly",
    allowedList: "",
    blockedList: "",
    timeoutSeconds: 60,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(r3.status, 200, JSON.stringify(r3.json));
  assert.equal(r3.json.config.hasToken, false);
  assert.equal("tokenEnc" in saved["config.json"], false);
  assert.equal("token" in saved["config.json"], false);
  assert.equal((await env.server.status()).configured, false);

  // 密钥文件丢失：不解密、不生成新密钥；状态提示错误，重新填 Token 后自动创建新密钥恢复
  const missing = structuredClone(encryptedSnapshot);
  delete missing[SECRET_KEY_FILE];
  const missingEnv = makeCtx(missing);
  await applyGithub(missingEnv.ctx);
  const missingStatus = await missingEnv.server.status();
  assert.equal(missingStatus.configured, false);
  assert.match(missingStatus.error || "", /缺少密钥文件|无法解密/);
  assert.deepEqual(await missingEnv.server.listTools(), []);
  assert.equal(SECRET_KEY_FILE in missing, false, "解密失败时不应生成新密钥");
  assert.match(missing["config.json"].tokenEnc, /^enc:v1:/, "密文应保留，等待用户重新填写");
  const recoverApi = missingEnv.apis.get("/plugins/mcp/github/save");
  const recovered = await callApi(recoverApi, {
    enabled: true,
    token: "ghp_recovered",
    clearToken: false,
    url: "https://api.github.com",
    permissionMode: "modify",
    allowedList: "",
    blockedList: "",
    timeoutSeconds: 30,
    allowedTools: "",
    blockedTools: "",
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
  assert.ok(missing[SECRET_KEY_FILE]?.key, "重新保存时应创建新密钥");
  const newKey = Buffer.from(missing[SECRET_KEY_FILE].key, "base64url");
  assert.equal(decryptSecret(missing["config.json"].tokenEnc, newKey), "ghp_recovered");
  assert.equal(JSON.stringify(missing).includes("ghp_recovered"), false);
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
  assert.match(wrongKey["config.json"].tokenEnc, /^enc:v1:/);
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
