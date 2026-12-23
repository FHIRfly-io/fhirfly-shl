// Copyright 2026 FHIRfly.io LLC. All rights reserved.
// Licensed under the MIT License. See LICENSE file in the project root.
import { describe, it, expect } from "vitest";
import { hashPasscode, verifyPasscode, isSupportedPasscodeHash, PASSCODE_SCRYPT } from "../src/shl/passcode.js";

// Shared test vectors. The FHIRfly API verifies the same formats and carries the
// same two vectors in its tests: if either side changes, both must change.
const SCRYPT_1234 = "scrypt$16384$8$1$AAECAwQFBgcICQoLDA0ODw$WN-87vPtGO4o1fwEttloKNIwtqGZqnsfkSCWNJhrpMg";
const LEGACY_1234 = "03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4";

describe("SHL passcode hashing", () => {
  it("hashes new passcodes as salted scrypt, never bare SHA-256", async () => {
    const h = await hashPasscode("1234");
    const { N, r, p } = PASSCODE_SCRYPT;
    expect(h.startsWith(`scrypt$${N}$${r}$${p}$`)).toBe(true);
    expect(h).not.toBe(LEGACY_1234);
    // A fresh salt per hash: the same passcode never stores the same value twice.
    expect(await hashPasscode("1234")).not.toBe(h);
  });

  it("verifies what it hashes, and rejects a wrong passcode", async () => {
    const h = await hashPasscode("correct horse");
    expect(await verifyPasscode("correct horse", h)).toBe(true);
    expect(await verifyPasscode("correct hors", h)).toBe(false);
  });

  it("verifies the shared scrypt test vector", async () => {
    expect(await verifyPasscode("1234", SCRYPT_1234)).toBe(true);
    expect(await verifyPasscode("1235", SCRYPT_1234)).toBe(false);
  });

  it("still verifies links created before 0.7.0 (unsalted SHA-256)", async () => {
    expect(await verifyPasscode("1234", LEGACY_1234)).toBe(true);
    expect(await verifyPasscode("1235", LEGACY_1234)).toBe(false);
  });

  it("refuses hashes it cannot read, or that demand too much work", async () => {
    const salt = "AAECAwQFBgcICQoLDA0ODw";
    const key = "WN-87vPtGO4o1fwEttloKNIwtqGZqnsfkSCWNJhrpMg";
    for (const bad of [
      "",
      "1234",
      LEGACY_1234.toUpperCase(),
      `bcrypt$16384$8$1$${salt}$${key}`,
      `scrypt$1048576$8$1$${salt}$${key}`, // N above the cap
      `scrypt$16000$8$1$${salt}$${key}`, // N not a power of two
      `scrypt$16384$64$1$${salt}$${key}`, // r above the cap
      `scrypt$16384$8$16$${salt}$${key}`, // p above the cap
      `scrypt$16384$8$1$${salt}`,
    ]) {
      expect(isSupportedPasscodeHash(bad), bad).toBe(false);
      expect(await verifyPasscode("1234", bad), bad).toBe(false);
    }
  });
});
