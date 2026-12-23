// Copyright 2026 FHIRfly.io LLC. All rights reserved.
// Licensed under the MIT License. See LICENSE file in the project root.
import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { createHandler, DEFAULT_MAX_PASSCODE_ATTEMPTS } from "../src/server/handler.js";
import { hashPasscode as scryptPasscode } from "../src/shl/passcode.js";
import type { SHLServerStorage, AuditableStorage, HandlerRequest, AccessEvent } from "../src/server/types.js";
import type { SHLMetadata, Manifest } from "../src/shl/types.js";

/** Hash a passcode the way SDKs before 0.7.0 stored it (unsalted SHA-256), still accepted. */
function hashPasscode(passcode: string): string {
  return createHash("sha256").update(passcode).digest("hex");
}

/** In-memory mock server storage for tests. */
class MockServerStorage implements SHLServerStorage {
  readonly baseUrl = "https://shl.example.com";
  readonly files = new Map<string, string | Uint8Array>();

  async store(key: string, content: string | Uint8Array): Promise<void> {
    this.files.set(key, content);
  }

  async delete(prefix: string): Promise<void> {
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) this.files.delete(key);
    }
  }

  async read(key: string): Promise<string | Uint8Array | null> {
    return this.files.get(key) ?? null;
  }

  async updateMetadata(
    shlId: string,
    updater: (current: SHLMetadata) => SHLMetadata | null,
  ): Promise<SHLMetadata | null> {
    const key = `${shlId}/metadata.json`;
    const raw = this.files.get(key);
    if (raw === undefined) return null;
    const current = JSON.parse(raw as string) as SHLMetadata;
    const updated = updater(current);
    if (updated === null) return null;
    this.files.set(key, JSON.stringify(updated));
    return updated;
  }
}

/** Helper to seed a mock storage with SHL files. */
function seedStorage(
  storage: MockServerStorage,
  shlId: string,
  metadata: SHLMetadata,
  manifest?: Manifest,
  content?: string,
): void {
  storage.files.set(
    `${shlId}/metadata.json`,
    JSON.stringify(metadata),
  );
  storage.files.set(
    `${shlId}/manifest.json`,
    JSON.stringify(manifest ?? {
      files: [{ contentType: "application/fhir+json", location: `${storage.baseUrl}/${shlId}/content` }],
    }),
  );
  storage.files.set(
    `${shlId}/content.jwe`,
    content ?? "header..iv.ciphertext.tag",
  );
}

function makeRequest(overrides: Partial<HandlerRequest> = {}): HandlerRequest {
  return {
    method: "POST",
    path: "/test-shl-id",
    headers: { "content-type": "application/json" },
    ...overrides,
  };
}

describe("createHandler — manifest endpoint (POST /{shlId})", () => {
  it("returns manifest for valid SHL without passcode", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-1" }));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(res.body as string) as Manifest;
    expect(body.files).toHaveLength(1);
    expect(body.files[0]!.contentType).toBe("application/fhir+json");
  });

  it("increments accessCount on each access", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    await handler(makeRequest({ path: "/shl-1" }));
    await handler(makeRequest({ path: "/shl-1" }));
    await handler(makeRequest({ path: "/shl-1" }));

    const metadata = JSON.parse(storage.files.get("shl-1/metadata.json") as string) as SHLMetadata;
    expect(metadata.accessCount).toBe(3);
  });

  it("returns 404 for unknown SHL", async () => {
    const storage = new MockServerStorage();
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/nonexistent" }));
    expect(res.status).toBe(404);
  });

  it("returns 410 for expired SHL", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-expired", {
      createdAt: new Date().toISOString(),
      expiresAt: new Date("2020-01-01").toISOString(),
    });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-expired" }));
    expect(res.status).toBe(410);
    expect(JSON.parse(res.body as string)).toMatchObject({ error: expect.stringContaining("expired") });
  });

  it("returns 200 for non-expired SHL", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-future", {
      createdAt: new Date().toISOString(),
      expiresAt: new Date("2099-01-01").toISOString(),
    });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-future" }));
    expect(res.status).toBe(200);
  });

  it("returns 410 when access limit reached", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-limited", {
      createdAt: new Date().toISOString(),
      maxAccesses: 2,
      accessCount: 0,
    });
    const handler = createHandler({ storage });

    // First two accesses succeed
    expect((await handler(makeRequest({ path: "/shl-limited" }))).status).toBe(200);
    expect((await handler(makeRequest({ path: "/shl-limited" }))).status).toBe(200);

    // Third access → 410
    const res = await handler(makeRequest({ path: "/shl-limited" }));
    expect(res.status).toBe(410);
    expect(JSON.parse(res.body as string)).toMatchObject({ error: expect.stringContaining("limit") });
  });

  it("maxAccesses: 1 allows exactly one access", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-once", {
      createdAt: new Date().toISOString(),
      maxAccesses: 1,
    });
    const handler = createHandler({ storage });

    expect((await handler(makeRequest({ path: "/shl-once" }))).status).toBe(200);
    expect((await handler(makeRequest({ path: "/shl-once" }))).status).toBe(410);
  });
});

describe("createHandler — passcode validation", () => {
  it("returns 401 when passcode required but not provided", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-pass", {
      createdAt: new Date().toISOString(),
      passcode: hashPasscode("secret"),
    });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-pass" }));
    expect(res.status).toBe(401);
  });

  it("returns 401 when wrong passcode provided", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-pass", {
      createdAt: new Date().toISOString(),
      passcode: hashPasscode("secret"),
    });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      path: "/shl-pass",
      body: { passcode: "wrong" },
    }));
    expect(res.status).toBe(401);
  });

  it("returns 200 when correct passcode provided", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-pass", {
      createdAt: new Date().toISOString(),
      passcode: hashPasscode("secret"),
    });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      path: "/shl-pass",
      body: { passcode: "secret" },
    }));
    expect(res.status).toBe(200);
  });

  it("passcode check happens after expiration check", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-expired-pass", {
      createdAt: new Date().toISOString(),
      passcode: hashPasscode("secret"),
      expiresAt: new Date("2020-01-01").toISOString(),
    });
    const handler = createHandler({ storage });

    // Even with correct passcode, expired link returns 410
    const res = await handler(makeRequest({
      path: "/shl-expired-pass",
      body: { passcode: "secret" },
    }));
    expect(res.status).toBe(410);
  });
});

describe("createHandler — scrypt passcodes and the attempt limit", () => {
  const meta = async (extra: Partial<SHLMetadata> = {}): Promise<SHLMetadata> => ({
    createdAt: new Date().toISOString(),
    passcode: await scryptPasscode("secret"),
    ...extra,
  });
  const stored = (storage: MockServerStorage, id: string): SHLMetadata =>
    JSON.parse(storage.files.get(`${id}/metadata.json`) as string) as SHLMetadata;
  const post = (id: string, passcode?: string) =>
    makeRequest({ path: `/${id}`, ...(passcode === undefined ? {} : { body: { passcode } }) });

  it("opens a link whose passcode is stored as scrypt", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "s1", await meta());
    const handler = createHandler({ storage });
    expect((await handler(post("s1", "secret"))).status).toBe(200);
    expect((await handler(post("s1", "wrong"))).status).toBe(401);
  });

  it("still opens a link created before 0.7.0 (SHA-256 passcode)", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "legacy", { createdAt: new Date().toISOString(), passcode: hashPasscode("secret") });
    const handler = createHandler({ storage });
    expect((await handler(post("legacy", "secret"))).status).toBe(200);
  });

  it("counts wrong passcodes and reports the attempts left", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "s2", await meta());
    const handler = createHandler({ storage, maxPasscodeAttempts: 3 });

    const r1 = await handler(post("s2", "wrong"));
    expect(r1.status).toBe(401);
    expect(JSON.parse(r1.body as string)).toMatchObject({ remainingAttempts: 2 });
    expect(stored(storage, "s2").failedPasscodeAttempts).toBe(1);

    // No passcode at all is not an attempt.
    const r2 = await handler(post("s2"));
    expect(r2.status).toBe(401);
    expect(JSON.parse(r2.body as string)).toMatchObject({ remainingAttempts: 2 });
    expect(stored(storage, "s2").failedPasscodeAttempts).toBe(1);
  });

  it("disables the link once the attempts are used up, even for the right passcode", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "s3", await meta());
    const handler = createHandler({ storage, maxPasscodeAttempts: 2 });

    expect((await handler(post("s3", "wrong1"))).status).toBe(401);
    const last = await handler(post("s3", "wrong2"));
    expect(last.status).toBe(401);
    expect(JSON.parse(last.body as string)).toMatchObject({ remainingAttempts: 0 });

    const locked = await handler(post("s3", "secret"));
    expect(locked.status).toBe(410);
    expect(stored(storage, "s3").accessCount ?? 0).toBe(0);
  });

  it("defaults to 10 attempts", async () => {
    expect(DEFAULT_MAX_PASSCODE_ATTEMPTS).toBe(10);
    const storage = new MockServerStorage();
    seedStorage(storage, "s4", await meta({ failedPasscodeAttempts: 9 }));
    const handler = createHandler({ storage });
    expect((await handler(post("s4", "secret"))).status).toBe(200);
    expect((await handler(post("s4", "wrong"))).status).toBe(401);
    expect((await handler(post("s4", "secret"))).status).toBe(410);
  });
});

describe("createHandler — content endpoint (GET /{shlId}/content)", () => {
  it("returns content with application/jose content type", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", {
      createdAt: new Date().toISOString(),
    }, undefined, "encrypted-jwe-content");
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-1/content",
    }));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/jose");
    expect(res.body).toBe("encrypted-jwe-content");
  });

  it("returns 404 for unknown SHL content", async () => {
    const storage = new MockServerStorage();
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/nonexistent/content",
    }));
    expect(res.status).toBe(404);
  });

  it("sets cache-control: no-store", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-1/content",
    }));
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("createHandler — HTTP method enforcement", () => {
  it("returns 405 for GET on manifest path", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-1",
    }));
    expect(res.status).toBe(405);
  });

  it("returns 405 for POST on content path", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "POST",
      path: "/shl-1/content",
    }));
    expect(res.status).toBe(405);
  });

  it("returns 404 for unknown paths", async () => {
    const storage = new MockServerStorage();
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-1/something/else",
    }));
    expect(res.status).toBe(404);
  });
});

describe("createHandler — onAccess callback", () => {
  it("calls onAccess with correct event after successful manifest access", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const onAccess = vi.fn();
    const handler = createHandler({ storage, onAccess });

    await handler(makeRequest({ path: "/shl-1" }));

    expect(onAccess).toHaveBeenCalledOnce();
    expect(onAccess).toHaveBeenCalledWith(expect.objectContaining({
      shlId: "shl-1",
      accessCount: 1,
      timestamp: expect.any(Date),
    }));
  });

  it("does not call onAccess on access denial", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", {
      createdAt: new Date().toISOString(),
      passcode: hashPasscode("secret"),
    });
    const onAccess = vi.fn();
    const handler = createHandler({ storage, onAccess });

    await handler(makeRequest({ path: "/shl-1" }));

    expect(onAccess).not.toHaveBeenCalled();
  });

  it("does not break response if onAccess throws", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const onAccess = vi.fn().mockRejectedValue(new Error("callback failed"));
    const handler = createHandler({ storage, onAccess });

    const res = await handler(makeRequest({ path: "/shl-1" }));
    expect(res.status).toBe(200);
  });
});

describe("createHandler — CORS headers", () => {
  it("adds default CORS headers to all responses", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-1" }));
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, OPTIONS");
    expect(res.headers["access-control-allow-headers"]).toBe("Content-Type, Authorization");
  });

  it("handles OPTIONS preflight request", async () => {
    const storage = new MockServerStorage();
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ method: "OPTIONS", path: "/shl-1" }));
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, OPTIONS");
  });

  it("respects custom CORS config", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({
      storage,
      cors: { origin: "https://viewer.example.com" },
    });

    const res = await handler(makeRequest({ path: "/shl-1" }));
    expect(res.headers["access-control-allow-origin"]).toBe("https://viewer.example.com");
  });

  it("omits CORS headers when cors: false", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage, cors: false });

    const res = await handler(makeRequest({ path: "/shl-1" }));
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("adds CORS headers to error responses", async () => {
    const storage = new MockServerStorage();
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/nonexistent" }));
    expect(res.status).toBe(404);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("createHandler — path normalization", () => {
  it("handles path with leading slash", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-1" }));
    expect(res.status).toBe(200);
  });

  it("handles path without leading slash", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "shl-1" }));
    expect(res.status).toBe(200);
  });

  it("handles path with multiple leading slashes", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-1", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "///shl-1" }));
    expect(res.status).toBe(200);
  });
});

describe("createHandler — direct access (GET /{shlId})", () => {
  it("returns content for direct-mode SHL", async () => {
    const storage = new MockServerStorage();
    storage.files.set("shl-direct/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
    }));
    storage.files.set("shl-direct/content.jwe", "direct-jwe-content");
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-direct",
    }));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/jose");
    expect(res.body).toBe("direct-jwe-content");
  });

  it("returns 405 for GET on manifest-mode SHL (backward compat)", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-manifest", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-manifest",
    }));
    expect(res.status).toBe(405);
  });

  it("returns 404 for GET on nonexistent SHL", async () => {
    const storage = new MockServerStorage();
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/nonexistent",
    }));
    expect(res.status).toBe(404);
  });

  it("returns 410 when direct-mode SHL has expired", async () => {
    const storage = new MockServerStorage();
    storage.files.set("shl-exp/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
      expiresAt: new Date("2020-01-01").toISOString(),
    }));
    storage.files.set("shl-exp/content.jwe", "content");
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({
      method: "GET",
      path: "/shl-exp",
    }));
    expect(res.status).toBe(410);
  });

  it("returns 410 when direct-mode SHL access limit reached", async () => {
    const storage = new MockServerStorage();
    storage.files.set("shl-lim/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
      maxAccesses: 1,
      accessCount: 0,
    }));
    storage.files.set("shl-lim/content.jwe", "content");
    const handler = createHandler({ storage });

    // First access succeeds
    expect((await handler(makeRequest({ method: "GET", path: "/shl-lim" }))).status).toBe(200);
    // Second access → 410
    expect((await handler(makeRequest({ method: "GET", path: "/shl-lim" }))).status).toBe(410);
  });

  it("increments accessCount on direct access", async () => {
    const storage = new MockServerStorage();
    storage.files.set("shl-cnt/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
    }));
    storage.files.set("shl-cnt/content.jwe", "content");
    const handler = createHandler({ storage });

    await handler(makeRequest({ method: "GET", path: "/shl-cnt" }));
    await handler(makeRequest({ method: "GET", path: "/shl-cnt" }));

    const metadata = JSON.parse(storage.files.get("shl-cnt/metadata.json") as string);
    expect(metadata.accessCount).toBe(2);
  });

  it("fires onAccess with mode=direct and recipient", async () => {
    const storage = new MockServerStorage();
    storage.files.set("shl-ev/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
    }));
    storage.files.set("shl-ev/content.jwe", "content");
    const onAccess = vi.fn();
    const handler = createHandler({ storage, onAccess });

    await handler(makeRequest({
      method: "GET",
      path: "/shl-ev",
      query: { recipient: "Dr. Smith" },
    }));

    expect(onAccess).toHaveBeenCalledOnce();
    expect(onAccess).toHaveBeenCalledWith(expect.objectContaining({
      shlId: "shl-ev",
      mode: "direct",
      recipient: "Dr. Smith",
      accessCount: 1,
    }));
  });

  it("sets cache-control: no-store on direct access", async () => {
    const storage = new MockServerStorage();
    storage.files.set("shl-cc/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
    }));
    storage.files.set("shl-cc/content.jwe", "content");
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ method: "GET", path: "/shl-cc" }));
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("createHandler — recipient passthrough on manifest", () => {
  it("passes recipient query param to onAccess in manifest mode", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-rcp", { createdAt: new Date().toISOString() });
    const onAccess = vi.fn();
    const handler = createHandler({ storage, onAccess });

    await handler(makeRequest({
      path: "/shl-rcp",
      query: { recipient: "Dr. Jones" },
    }));

    expect(onAccess).toHaveBeenCalledWith(expect.objectContaining({
      mode: "manifest",
      recipient: "Dr. Jones",
    }));
  });

  it("onAccess omits recipient when not in query", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-no-rcp", { createdAt: new Date().toISOString() });
    const onAccess = vi.fn();
    const handler = createHandler({ storage, onAccess });

    await handler(makeRequest({ path: "/shl-no-rcp" }));

    const event = onAccess.mock.calls[0]![0];
    expect(event.recipient).toBeUndefined();
  });
});

/** Mock auditable storage (extends MockServerStorage with onAccess). */
class MockAuditableStorage extends MockServerStorage implements AuditableStorage {
  accessLog: Array<{ shlId: string; event: AccessEvent }> = [];

  async onAccess(shlId: string, event: AccessEvent): Promise<void> {
    this.accessLog.push({ shlId, event });
  }
}

describe("createHandler — AuditableStorage", () => {
  it("calls storage.onAccess on manifest retrieval when storage is auditable", async () => {
    const storage = new MockAuditableStorage();
    seedStorage(storage, "shl-audit", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    await handler(makeRequest({ path: "/shl-audit" }));

    expect(storage.accessLog).toHaveLength(1);
    expect(storage.accessLog[0]!.shlId).toBe("shl-audit");
    expect(storage.accessLog[0]!.event.mode).toBe("manifest");
  });

  it("calls storage.onAccess on direct retrieval when storage is auditable", async () => {
    const storage = new MockAuditableStorage();
    storage.files.set("shl-direct-audit/metadata.json", JSON.stringify({
      createdAt: new Date().toISOString(),
      mode: "direct",
    }));
    storage.files.set("shl-direct-audit/content.jwe", "content");
    const handler = createHandler({ storage });

    await handler(makeRequest({ method: "GET", path: "/shl-direct-audit" }));

    expect(storage.accessLog).toHaveLength(1);
    expect(storage.accessLog[0]!.shlId).toBe("shl-direct-audit");
    expect(storage.accessLog[0]!.event.mode).toBe("direct");
  });

  it("non-auditable storage works without errors", async () => {
    const storage = new MockServerStorage();
    seedStorage(storage, "shl-plain", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-plain" }));
    expect(res.status).toBe(200);
  });

  it("does not call storage.onAccess on access denial", async () => {
    const storage = new MockAuditableStorage();
    seedStorage(storage, "shl-denied", {
      createdAt: new Date().toISOString(),
      expiresAt: new Date("2020-01-01").toISOString(),
    });
    const handler = createHandler({ storage });

    await handler(makeRequest({ path: "/shl-denied" }));

    expect(storage.accessLog).toHaveLength(0);
  });

  it("storage.onAccess error does not break response", async () => {
    const storage = new MockAuditableStorage();
    storage.onAccess = vi.fn().mockRejectedValue(new Error("audit failed"));
    seedStorage(storage, "shl-err", { createdAt: new Date().toISOString() });
    const handler = createHandler({ storage });

    const res = await handler(makeRequest({ path: "/shl-err" }));
    expect(res.status).toBe(200);
  });
});
