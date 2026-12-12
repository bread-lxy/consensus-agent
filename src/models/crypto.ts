import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import { ModelError } from "./errors.js";

const Envelope = z.strictObject({
  version: z.literal(1),
  iv: z.string(),
  ciphertext: z.string(),
  tag: z.string(),
});
export type EncryptedKey = z.infer<typeof Envelope>;

function base64(value: string, length?: number): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value || (length !== undefined && decoded.length !== length)) {
    throw new Error("Invalid Base64");
  }
  return decoded;
}

export class KeyCipher {
  private readonly key: Buffer;
  constructor(masterKey: string) {
    try {
      this.key = base64(masterKey, 32);
    } catch {
      throw new ModelError("MODEL_MASTER_KEY_INVALID", "MODEL_ENCRYPTION_KEY 必须是 32 字节随机密钥的 Base64 编码。");
    }
  }
  private aad(ownerId: string, connectionId: string): Buffer {
    return Buffer.from(JSON.stringify(["model-key", ownerId, connectionId]), "utf8");
  }
  encrypt(value: string, ownerId: string, connectionId: string): EncryptedKey {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.aad(ownerId, connectionId));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      version: 1,
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    };
  }
  decrypt(value: EncryptedKey, ownerId: string, connectionId: string): string {
    try {
      const envelope = Envelope.parse(value);
      const decipher = createDecipheriv("aes-256-gcm", this.key, base64(envelope.iv, 12));
      decipher.setAAD(this.aad(ownerId, connectionId));
      decipher.setAuthTag(base64(envelope.tag, 16));
      return Buffer.concat([
        decipher.update(base64(envelope.ciphertext)), decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new ModelError("MODEL_KEY_DECRYPT_FAILED", "模型密钥无法解密，请检查主密钥或重新保存连接。");
    }
  }
}
