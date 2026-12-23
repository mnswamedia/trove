/**
 * Shared Utilities for Trove Cloudflare Worker
 * CORS, JSON formatting, Constant-Time Token Authentication, and Authorized Edge Cache
 */

export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Expose-Headers": "X-Next-Cursor",
    "Access-Control-Max-Age": "86400"
  };
}

export function handleCors() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders()
  });
}

/** Answers are private to the user. `maxAge` is in seconds; 0 means "do not store". */
export function jsonResponse(data, status = 200, maxAge = 0, extraHeaders = {}) {
  const cacheable = maxAge > 0 && status < 400;
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheable ? `private, max-age=${maxAge}` : "no-store",
      "Vary": "Authorization",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders(),
      ...extraHeaders
    }
  });
}

/** An error with a message that is safe to show to the user. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY_BYTES = 1024 * 1024;

export async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "Request is too large.");
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object") return body;
  } catch (_) {}
  throw new HttpError(400, "Request body must be a JSON object.");
}

export const str = (value, max = 500) => String(value ?? "").trim().slice(0, max);

function getConfiguredSecret(env) {
  const raw = env?.API_KEY || env?.CF_WORKER_TOKEN || env?.WORKER_TOKEN || env?.TOKEN || "";
  return String(raw).trim();
}

export async function sha256Bytes(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

export async function sha256Hex(value) {
  const bytes = await sha256Bytes(value);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export async function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) {
    return false;
  }
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < hashA.length; i++) {
    diff |= hashA[i] ^ hashB[i];
  }
  return diff === 0;
}

export function bearerToken(request) {
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

/** Every route needs the API key. With no key configured, everything is refused. */
export async function requireApiKey(request, env) {
  const secret = getConfiguredSecret(env);
  if (!secret) throw new HttpError(503, "The API_KEY secret is not set on the Worker.");
  if (!(await timingSafeStringEqual(bearerToken(request), secret))) {
    throw new HttpError(401, "Invalid or missing API key.");
  }
}

async function getEdgeCacheNamespace(env) {
  const secret = getConfiguredSecret(env);
  if (!secret) return "unconfigured";
  const digest = await sha256Bytes(`trove-cache-ns:${secret}`);
  return Array.from(digest.slice(0, 6))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Authorized Edge Cache Read (caches.default)
 * Must only be invoked after verifyAuth() has succeeded.
 */
export async function getAuthorizedEdgeCache(cachePathAndQuery, env, origin = "https://trove-edge-cache.internal") {
  try {
    if (typeof caches === "undefined" || !caches.default) return null;
    const ns = await getEdgeCacheNamespace(env);
    const cleanOrigin = String(origin || "https://trove-edge-cache.internal").replace(/\/+$/, "");
    const cleanPath = cachePathAndQuery.startsWith("/") ? cachePathAndQuery : `/${cachePathAndQuery}`;
    const cacheKey = new Request(`${cleanOrigin}/__trove_cache/v1/${ns}${cleanPath}`, { method: "GET" });
    const cached = await caches.default.match(cacheKey);
    if (!cached || !cached.ok) return null;
    return await cached.json();
  } catch (_) {
    return null;
  }
}

/**
 * Authorized Edge Cache Write (caches.default)
 * Stores data under a secret-namespaced internal path on the worker origin, only reachable after verifyAuth().
 */
export function putAuthorizedEdgeCache(cachePathAndQuery, data, ttlSeconds = 3600, ctx = null, env = null, origin = "https://trove-edge-cache.internal") {
  try {
    if (typeof caches === "undefined" || !caches.default || !data || ttlSeconds <= 0) return;
    const nsPromise = getEdgeCacheNamespace(env);
    const cleanOrigin = String(origin || "https://trove-edge-cache.internal").replace(/\/+$/, "");
    const cleanPath = cachePathAndQuery.startsWith("/") ? cachePathAndQuery : `/${cachePathAndQuery}`;
    const writePromise = (async () => {
      const ns = await nsPromise;
      const cacheKey = new Request(`${cleanOrigin}/__trove_cache/v1/${ns}${cleanPath}`, { method: "GET" });
      const cacheRes = new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${Math.round(ttlSeconds)}`
        }
      });
      await caches.default.put(cacheKey, cacheRes);
    })().catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(writePromise);
    }
  } catch (_) {}
}

