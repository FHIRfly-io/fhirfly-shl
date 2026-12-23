// Copyright 2026 FHIRfly.io LLC. All rights reserved.
// Licensed under the MIT License. See LICENSE file in the project root.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Passcode hashing for SHL metadata.
 *
 * Stored format: `scrypt$<N>$<r>$<p>$<salt>$<hash>`, with salt and hash in
 * base64url. Passcodes are often short PINs, so the hash is salted and slow:
 * someone who reads the stored metadata cannot test every PIN in a second.
 *
 * Links created by SDK versions before 0.7.0 stored an unsalted SHA-256 hex
 * digest (64 hex chars). Those are still verified, so existing links keep
 * working; only new links get the scrypt format.
 *
 * The FHIRfly API verifies the same two formats; keep them in step.
 */

/** scrypt cost parameters for new hashes (~16 MiB, tens of ms). */
export const PASSCODE_SCRYPT = { N: 16384, r: 8, p: 1 } as const;

const SALT_BYTES = 16;
const KEY_BYTES = 32;
/** Upper bounds accepted when verifying, so a stored hash cannot demand unbounded work. */
const MAX_N = 1 << 17;
const MAX_R = 16;
const MAX_P = 4;

const LEGACY_SHA256 = /^[0-9a-f]{64}$/;
const SCRYPT_FORMAT = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{32,})$/;

function scryptAsync(passcode: string, salt: Buffer, keyLen: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // maxmem must cover 128 * N * r bytes, plus headroom.
    scrypt(passcode, salt, keyLen, { N, r, p, maxmem: 256 * N * r }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

/** Hash a passcode for storage in SHL metadata (scrypt format). */
export async function hashPasscode(passcode: string): Promise<string> {
  const { N, r, p } = PASSCODE_SCRYPT;
  const salt = randomBytes(SALT_BYTES);
  const key = await scryptAsync(passcode, salt, KEY_BYTES, N, r, p);
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** True when `stored` is a passcode hash this SDK can verify (scrypt or legacy SHA-256). */
export function isSupportedPasscodeHash(stored: string): boolean {
  if (LEGACY_SHA256.test(stored)) return true;
  const m = SCRYPT_FORMAT.exec(stored);
  if (!m) return false;
  const N = Number(m[1]);
  const r = Number(m[2]);
  const p = Number(m[3]);
  // N must be a power of two greater than 1.
  return N > 1 && N <= MAX_N && (N & (N - 1)) === 0 && r >= 1 && r <= MAX_R && p >= 1 && p <= MAX_P;
}

/**
 * Check a passcode against a stored hash, in constant time.
 * Returns false (never throws) for a wrong passcode or an unreadable hash.
 */
export async function verifyPasscode(passcode: string, stored: string): Promise<boolean> {
  if (!isSupportedPasscodeHash(stored)) return false;

  if (LEGACY_SHA256.test(stored)) {
    const given = Buffer.from(createHash("sha256").update(passcode).digest("hex"));
    return timingSafeEqual(given, Buffer.from(stored));
  }

  const m = SCRYPT_FORMAT.exec(stored)!;
  const expected = Buffer.from(m[5]!, "base64url");
  const salt = Buffer.from(m[4]!, "base64url");
  const given = await scryptAsync(passcode, salt, expected.length, Number(m[1]), Number(m[2]), Number(m[3]));
  return timingSafeEqual(given, expected);
}
