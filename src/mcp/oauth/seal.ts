import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;

/** Encrypts `plain` with AES-256-GCM. Format: `v1.<iv>.<tag>.<ciphertext>`, each part base64url. */
export function seal(key: Buffer, plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), ct].map((b) => b.toString("base64url"));
  return [VERSION, ...parts].join(".");
}

/** Reverses `seal`. Throws on a wrong key, a changed byte or a malformed value. */
export function unseal(key: Buffer, sealed: string): string {
  const [version, iv, tag, ct, ...rest] = sealed.split(".");
  if (version !== VERSION || !iv || !tag || ct === undefined || rest.length > 0) {
    throw new Error("sealed value malformed");
  }
  const ivBuf = Buffer.from(iv, "base64url");
  const tagBuf = Buffer.from(tag, "base64url");
  if (ivBuf.length !== IV_BYTES) throw new Error("sealed value malformed");
  const decipher = createDecipheriv("aes-256-gcm", key, ivBuf);
  decipher.setAuthTag(tagBuf);
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}
