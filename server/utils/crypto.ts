import { randomBytes, createCipheriv, createDecipheriv } from "crypto";

const ALGO    = "aes-256-gcm";
const IV_LEN  = 12;  // 96-bit IV — recommended for GCM
const TAG_LEN = 16;  // 128-bit authentication tag (GCM default)

/**
 * Resolves the 32-byte encryption key from ENCRYPTION_KEY env var.
 * If unset, prints a generated key to stderr and throws, forcing the
 * operator to configure it before any sync operations can proceed.
 */
function getKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw || raw.length < 64) {
    const generated = randomBytes(32).toString("hex");
    process.stderr.write(
      `\n[nest-egg] ENCRYPTION_KEY is not set. Add this line to your .env file:\n` +
      `ENCRYPTION_KEY=${generated}\n\n`,
    );
    throw new Error(
      "ENCRYPTION_KEY must be set in .env as 64 hex characters (32 bytes).",
    );
  }
  return Buffer.from(raw.slice(0, 64), "hex");
}

/**
 * Encrypts a UTF-8 plaintext string with AES-256-GCM.
 * Returns a base64-encoded blob: IV (12 B) || auth tag (16 B) || ciphertext.
 */
export function encrypt(plaintext: string): string {
  const key    = getKey();
  const iv     = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct     = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag    = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString("base64");
}

/**
 * Decrypts a base64 blob produced by `encrypt`.
 * Throws if the blob is tampered (GCM authentication failure).
 */
export function decrypt(blob: string): string {
  const key      = getKey();
  const data     = Buffer.from(blob, "base64");
  const iv       = data.subarray(0, IV_LEN);
  const tag      = data.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct       = data.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}
