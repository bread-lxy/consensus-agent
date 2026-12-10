import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { KeyCipher } from "../../src/models/crypto.js";
import { ownerA, ownerB, connectionId } from "../fixtures/model-server.js";

test("密钥加密、随机 IV、用户绑定和篡改检测", () => {
  const cipher = new KeyCipher(randomBytes(32).toString("base64"));
  const encrypted = cipher.encrypt("private-test-key", ownerA, connectionId);
  assert.equal(cipher.decrypt(encrypted, ownerA, connectionId), "private-test-key");
  assert.notEqual(encrypted.iv, cipher.encrypt("private-test-key", ownerA, connectionId).iv);
  assert.ok(!JSON.stringify(encrypted).includes("private-test-key"));
  assert.throws(() => cipher.decrypt(encrypted, ownerB, connectionId), { code: "MODEL_KEY_DECRYPT_FAILED" });
  assert.throws(() => cipher.decrypt({ ...encrypted, ciphertext: Buffer.from("tampered").toString("base64") }, ownerA, connectionId), { code: "MODEL_KEY_DECRYPT_FAILED" });
  assert.throws(() => new KeyCipher(randomBytes(32).toString("base64")).decrypt(encrypted, ownerA, connectionId), { code: "MODEL_KEY_DECRYPT_FAILED" });
  for (const key of ["", "invalid", randomBytes(16).toString("base64")]) {
    assert.throws(() => new KeyCipher(key), { code: "MODEL_MASTER_KEY_INVALID" });
  }
});
