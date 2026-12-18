/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置子插件各自使用的凭据加密工具（主插件不参与）：
 * - 令牌/私钥使用 AES-256-GCM 加密后保存在子插件自己的 data/config.json（tokenEnc / privateKeyEnc）
 * - 32 字节随机密钥保存在同一子插件 data/secret.key.json（每个子插件独立一份）
 * - 密文格式：enc:v1:<iv>.<tag>.<ciphertext>（base64url）；AAD 固定绑定用途
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ConfigService } from "./context.ts";

export const SECRET_KEY_FILE = "secret.key.json";
export const SECRET_CIPHER_PREFIX = "enc:v1:";
const AAD = Buffer.from("whalelife-plugin-mcp:token:v1", "utf8");

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("加密密钥必须是 32 字节");
}

export function encryptSecret(plain: string, key: Buffer): string {
  assertKey(key);
  if (typeof plain !== "string" || !plain) throw new Error("要加密的内容不能为空");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SECRET_CIPHER_PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

export function decryptSecret(payload: string, key: Buffer): string {
  assertKey(key);
  if (typeof payload !== "string" || !payload.startsWith(SECRET_CIPHER_PREFIX)) {
    throw new Error("不支持的密文格式");
  }
  const parts = payload.slice(SECRET_CIPHER_PREFIX.length).split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error("密文格式无效");
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("iv 或 tag 长度无效");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("解密失败：密钥不匹配或密文损坏");
  }
}

/** 每个子插件实例各自持有自己的密钥文件，互不共享。 */
export class TokenVault {
  #config: ConfigService;
  #keyPromise?: Promise<Buffer>;
  #label: string;

  constructor(config: ConfigService, label = "令牌") {
    this.#config = config;
    this.#label = label;
  }

  async #readKey(): Promise<Buffer | null> {
    let stored: any = {};
    try {
      stored = await this.#config.read(SECRET_KEY_FILE);
    } catch {
      stored = {};
    }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
    if (typeof stored.key !== "string" || !stored.key.trim()) return null;
    const key = Buffer.from(stored.key.trim(), "base64url");
    if (key.length !== 32) throw new Error("密钥文件 secret.key.json 已损坏（密钥长度无效）");
    return key;
  }

  #loadOrCreate(): Promise<Buffer> {
    if (!this.#keyPromise) {
      this.#keyPromise = (async () => {
        const existing = await this.#readKey();
        if (existing) return existing;
        const key = randomBytes(32);
        await this.#config.save(SECRET_KEY_FILE, { version: 1, key: key.toString("base64url") });
        return key;
      })().catch((error) => {
        this.#keyPromise = undefined;
        throw error;
      });
    }
    return this.#keyPromise;
  }

  async encrypt(plain: string): Promise<string> {
    if (typeof plain !== "string" || !plain) throw new Error(`${this.#label}不能为空`);
    const key = await this.#loadOrCreate();
    return encryptSecret(plain, key);
  }

  async decrypt(payload: string): Promise<string> {
    const key = await this.#readKey();
    if (!key) throw new Error(`缺少密钥文件 secret.key.json，无法解密已保存的${this.#label}，请重新填写并保存`);
    return decryptSecret(payload, key);
  }
}
