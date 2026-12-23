// Copyright 2026 FHIRfly.io LLC. All rights reserved.
// Licensed under the MIT License. See LICENSE file in the project root.
import type {
  HandlerRequest,
  HandlerResponse,
  SHLHandlerConfig,
  CorsConfig,
} from "./types.js";
import { isAuditableStorage } from "./types.js";
import type { SHLMetadata, Manifest } from "../shl/types.js";
import { verifyPasscode } from "../shl/passcode.js";

/** Default lifetime limit on wrong passcodes per link, after which the link is disabled. */
export const DEFAULT_MAX_PASSCODE_ATTEMPTS = 10;

/**
 * Create a framework-agnostic SHL request handler.
 *
 * Returns an async function that processes incoming requests and returns
 * responses. This handler implements three routes:
 *
 * - `POST /{shlId}` — Manifest endpoint (validates passcode, checks access limits)
 * - `GET /{shlId}/content` — Content endpoint (serves encrypted JWE)
 * - `GET /{shlId}/attachment/{index}` — Attachment endpoint (serves encrypted attachment)
 *
 * By default, CORS headers are added to all responses so browser-based SHL
 * viewers can access self-hosted servers. Set `cors: false` to disable.
 *
 * Framework adapters (Express, Fastify, Lambda) translate their native
 * request/response types to/from `HandlerRequest`/`HandlerResponse`.
 *
 * @example
 * ```ts
 * const handle = createHandler({ storage });
 * const response = await handle({
 *   method: "POST",
 *   path: "/abc123",
 *   body: { passcode: "1234" },
 *   headers: { "content-type": "application/json" },
 * });
 * ```
 */
export function createHandler(
  config: SHLHandlerConfig,
): (req: HandlerRequest) => Promise<HandlerResponse> {
  const { storage, onAccess } = config;
  const maxPasscodeAttempts = config.maxPasscodeAttempts ?? DEFAULT_MAX_PASSCODE_ATTEMPTS;
  const corsHeaders = resolveCorsHeaders(config.cors);

  return async (req: HandlerRequest): Promise<HandlerResponse> => {
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
      return {
        status: 204,
        headers: { ...corsHeaders },
        body: "",
      };
    }

    // Normalize path: strip leading slash, split into segments
    const path = req.path.replace(/^\/+/, "");
    const segments = path.split("/").filter(Boolean);

    let response: HandlerResponse;

    // Route: POST /{shlId} → manifest
    if (segments.length === 1 && req.method === "POST") {
      response = await handleManifest(segments[0]!, req, storage, maxPasscodeAttempts, onAccess);
    }
    // Route: GET /{shlId} → direct access (flag U)
    else if (segments.length === 1 && req.method === "GET") {
      response = await handleDirectAccess(segments[0]!, req, storage, onAccess);
    }
    // Route: GET /{shlId}/content → serve encrypted content
    else if (segments.length === 2 && segments[1] === "content" && req.method === "GET") {
      response = await handleContent(segments[0]!, storage);
    }
    // Route: GET /{shlId}/attachment/{index} → serve encrypted attachment
    else if (segments.length === 3 && segments[1] === "attachment" && req.method === "GET") {
      response = await handleAttachment(segments[0]!, segments[2]!, storage);
    }
    // Method not allowed for known paths
    else if (segments.length === 2 && segments[1] === "content" && req.method !== "GET") {
      response = jsonResponse(405, { error: "Method not allowed. Use GET for content requests." });
    }
    else if (segments.length === 3 && segments[1] === "attachment" && req.method !== "GET") {
      response = jsonResponse(405, { error: "Method not allowed. Use GET for attachment requests." });
    }
    else {
      response = jsonResponse(404, { error: "Not found" });
    }

    // Inject CORS headers into every response
    response.headers = { ...response.headers, ...corsHeaders };
    return response;
  };
}

/** Resolve CORS headers from config. Returns empty object if disabled. */
function resolveCorsHeaders(cors: SHLHandlerConfig["cors"]): Record<string, string> {
  if (cors === false) return {};
  const c: CorsConfig = cors ?? {};
  return {
    "access-control-allow-origin": c.origin ?? "*",
    "access-control-allow-methods": c.methods ?? "GET, POST, OPTIONS",
    "access-control-allow-headers": c.headers ?? "Content-Type, Authorization",
  };
}

async function handleManifest(
  shlId: string,
  req: HandlerRequest,
  storage: SHLHandlerConfig["storage"],
  maxPasscodeAttempts: number,
  onAccess?: SHLHandlerConfig["onAccess"],
): Promise<HandlerResponse> {
  // Read manifest to verify the SHL exists
  const manifestRaw = await storage.read(`${shlId}/manifest.json`);
  if (manifestRaw === null) {
    return jsonResponse(404, { error: "SHL not found" });
  }

  // Atomically check access control + increment counter
  let updatedMetadata: SHLMetadata | null = null;
  let accessDeniedReason: "expired" | "exhausted" | "passcode" | "locked" | null = null;
  let remainingAttempts = 0;
  const reqBody = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const providedPasscode = typeof reqBody["passcode"] === "string" ? reqBody["passcode"] : undefined;

  // scrypt is async and slow, so check the passcode before the synchronous
  // update below, against the hash read now. The update confirms the hash has
  // not changed since; if it has, the attempt counts as wrong.
  let verifiedHash: string | undefined;
  if (providedPasscode !== undefined) {
    const metaRaw = await storage.read(`${shlId}/metadata.json`);
    const stored = metaRaw === null ? undefined : (parseMetadata(metaRaw)?.passcode);
    if (stored && (await verifyPasscode(providedPasscode, stored))) verifiedHash = stored;
  }

  updatedMetadata = await storage.updateMetadata(shlId, (metadata) => {
    // Check expiration
    if (metadata.expiresAt) {
      const expiresAt = new Date(metadata.expiresAt);
      if (expiresAt.getTime() <= Date.now()) {
        accessDeniedReason = "expired";
        return null;
      }
    }

    // Check access count
    const currentCount = metadata.accessCount ?? 0;
    if (metadata.maxAccesses !== undefined && currentCount >= metadata.maxAccesses) {
      accessDeniedReason = "exhausted";
      return null;
    }

    // Check passcode. Wrong passcodes are counted per link, for the link's
    // lifetime; at the limit the link is disabled (SHL spec).
    if (metadata.passcode) {
      const failed = metadata.failedPasscodeAttempts ?? 0;
      if (failed >= maxPasscodeAttempts) {
        accessDeniedReason = "locked";
        return null;
      }
      if (!providedPasscode) {
        accessDeniedReason = "passcode";
        remainingAttempts = maxPasscodeAttempts - failed;
        return null;
      }
      if (verifiedHash === undefined || verifiedHash !== metadata.passcode) {
        accessDeniedReason = "passcode";
        remainingAttempts = Math.max(0, maxPasscodeAttempts - failed - 1);
        // Store the failure; the handler still denies access.
        return { ...metadata, failedPasscodeAttempts: failed + 1 };
      }
    }

    // Access granted — increment count
    return {
      ...metadata,
      accessCount: currentCount + 1,
    };
  });

  // Handle access control failures
  if (accessDeniedReason === "expired") {
    return jsonResponse(410, { error: "SHL has expired" });
  }
  if (accessDeniedReason === "exhausted") {
    return jsonResponse(410, { error: "SHL access limit reached" });
  }
  if (accessDeniedReason === "locked") {
    return jsonResponse(410, { error: "SHL disabled after too many incorrect passcodes", remainingAttempts: 0 });
  }
  if (accessDeniedReason === "passcode") {
    return jsonResponse(401, {
      error: providedPasscode ? "Invalid passcode" : "Passcode required",
      remainingAttempts,
    });
  }

  // If updateMetadata returned null but no denied reason, metadata file is missing
  if (updatedMetadata === null) {
    return jsonResponse(404, { error: "SHL not found" });
  }

  // Fire access event (non-blocking)
  const recipient = typeof req.query?.["recipient"] === "string" ? req.query["recipient"] : undefined;
  const accessEvent = {
    shlId,
    accessCount: updatedMetadata.accessCount ?? 1,
    timestamp: new Date(),
    mode: "manifest" as const,
    ...(recipient ? { recipient } : {}),
  };
  if (onAccess) {
    // Fire and forget — don't let callback errors break the response
    Promise.resolve(onAccess(accessEvent)).catch(() => {});
  }
  // If storage is auditable, also fire the storage-level audit hook
  if (isAuditableStorage(storage)) {
    Promise.resolve(storage.onAccess(shlId, accessEvent)).catch(() => {});
  }

  // Return manifest
  const manifestStr = typeof manifestRaw === "string"
    ? manifestRaw
    : new TextDecoder().decode(manifestRaw);
  const manifest = JSON.parse(manifestStr) as Manifest;

  return jsonResponse(200, manifest);
}

async function handleDirectAccess(
  shlId: string,
  req: HandlerRequest,
  storage: SHLHandlerConfig["storage"],
  onAccess?: SHLHandlerConfig["onAccess"],
): Promise<HandlerResponse> {
  // Read metadata to check if this is a direct-mode SHL
  const metadataRaw = await storage.read(`${shlId}/metadata.json`);
  if (metadataRaw === null) {
    return jsonResponse(404, { error: "SHL not found" });
  }

  const metadataStr = typeof metadataRaw === "string" ? metadataRaw : new TextDecoder().decode(metadataRaw);
  const metadata = JSON.parse(metadataStr) as SHLMetadata;

  // Only direct-mode SHLs support GET retrieval
  if (metadata.mode !== "direct") {
    return jsonResponse(405, { error: "Method not allowed. Use POST for manifest requests." });
  }

  // Access control: expiration, access count (atomic)
  let accessDeniedReason: "expired" | "exhausted" | null = null;
  const updatedMetadata = await storage.updateMetadata(shlId, (current) => {
    if (current.expiresAt) {
      const expiresAt = new Date(current.expiresAt);
      if (expiresAt.getTime() <= Date.now()) {
        accessDeniedReason = "expired";
        return null;
      }
    }

    const currentCount = current.accessCount ?? 0;
    if (current.maxAccesses !== undefined && currentCount >= current.maxAccesses) {
      accessDeniedReason = "exhausted";
      return null;
    }

    return {
      ...current,
      accessCount: currentCount + 1,
    };
  });

  if (accessDeniedReason === "expired") {
    return jsonResponse(410, { error: "SHL has expired" });
  }
  if (accessDeniedReason === "exhausted") {
    return jsonResponse(410, { error: "SHL access limit reached" });
  }
  if (updatedMetadata === null) {
    return jsonResponse(404, { error: "SHL not found" });
  }

  // Fire access event (non-blocking)
  const recipient = typeof req.query?.["recipient"] === "string" ? req.query["recipient"] : undefined;
  const directAccessEvent = {
    shlId,
    accessCount: updatedMetadata.accessCount ?? 1,
    timestamp: new Date(),
    mode: "direct" as const,
    ...(recipient ? { recipient } : {}),
  };
  if (onAccess) {
    Promise.resolve(onAccess(directAccessEvent)).catch(() => {});
  }
  // If storage is auditable, also fire the storage-level audit hook
  if (isAuditableStorage(storage)) {
    Promise.resolve(storage.onAccess(shlId, directAccessEvent)).catch(() => {});
  }

  // Serve the encrypted content directly
  const content = await storage.read(`${shlId}/content.jwe`);
  if (content === null) {
    return jsonResponse(404, { error: "Content not found" });
  }

  const body = typeof content === "string" ? content : new TextDecoder().decode(content);

  return {
    status: 200,
    headers: {
      "content-type": "application/jose",
      "cache-control": "no-store",
    },
    body,
  };
}

async function handleContent(
  shlId: string,
  storage: SHLHandlerConfig["storage"],
): Promise<HandlerResponse> {
  const content = await storage.read(`${shlId}/content.jwe`);
  if (content === null) {
    return jsonResponse(404, { error: "Content not found" });
  }

  const body = typeof content === "string"
    ? content
    : new TextDecoder().decode(content);

  return {
    status: 200,
    headers: {
      "content-type": "application/jose",
      "cache-control": "no-store",
    },
    body,
  };
}

async function handleAttachment(
  shlId: string,
  index: string,
  storage: SHLHandlerConfig["storage"],
): Promise<HandlerResponse> {
  if (!/^\d+$/.test(index)) {
    return jsonResponse(400, { error: "Invalid attachment index" });
  }
  const content = await storage.read(`${shlId}/attachment-${index}.jwe`);
  if (content === null) {
    return jsonResponse(404, { error: "Attachment not found" });
  }
  const body = typeof content === "string"
    ? content
    : new TextDecoder().decode(content);
  return {
    status: 200,
    headers: {
      "content-type": "application/jose",
      "cache-control": "no-store",
    },
    body,
  };
}

function jsonResponse(status: number, body: unknown): HandlerResponse {
  return {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    body: JSON.stringify(body),
  };
}

/** Parse stored metadata, or undefined if it is not valid JSON. */
function parseMetadata(raw: string | Uint8Array): SHLMetadata | undefined {
  try {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    return JSON.parse(text) as SHLMetadata;
  } catch {
    return undefined;
  }
}
