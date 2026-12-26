// Security middleware for Personal AI Hub staging:
// - Strong server-side secret verified via constant-time SHA-256 comparison
// - HttpOnly, Secure, SameSite=Strict session cookie (24h expiry), hashed token stored in D1
// - Login brute-force rate limiting (5 failed attempts / 15 min → 15 min lockout)
// - CSRF / Origin checks on all mutating routes (POST/PATCH/DELETE)
// - Zero tokens in URLs or localStorage

export const SESSION_COOKIE_NAME = "__Host-aihub_session";
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const RATE_LIMIT_MAX_FAILURES = 5;

const enc = new TextEncoder();

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(value || "")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function constantTimeSecretEqual(candidate, expected) {
  if (!expected || typeof expected !== "string" || expected.length < 16) {
    return false; // Fail closed if server secret is missing or weak
  }
  const aBuf = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(candidate || ""))));
  const bBuf = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(expected)));
  let diff = 0;
  for (let i = 0; i < aBuf.length; i += 1) {
    diff |= aBuf[i] ^ bBuf[i];
  }
  return diff === 0;
}

export function generateSessionToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function parseCookie(cookieHeader, name) {
  const raw = String(cookieHeader || "");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function makeSessionCookieHeader(token, maxAgeSeconds = SESSION_TTL_MS / 1000) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(maxAgeSeconds)}`;
}

export function clearSessionCookieHeader() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function getClientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export function verifySameOrigin(request) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const targetOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin && origin !== "null") {
    return origin === targetOrigin;
  }
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin === targetOrigin;
    } catch {
      return false;
    }
  }
  // Some browsers suppress Referer on navigation POSTs; accept Fetch Metadata same-origin only.
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite === "same-origin") return true;
  // Reject state-changing requests with neither Origin, Referer, nor Sec-Fetch-Site: same-origin
  return false;
}

export async function checkRateLimit(storage, key, nowMs = Date.now()) {
  const row = await storage.getRateLimit(key);
  if (!row) return { allowed: true, retryAfterSeconds: 0 };
  if (row.locked_until && row.locked_until > nowMs) {
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil((row.locked_until - nowMs) / 1000),
    };
  }
  if (nowMs - row.window_start > RATE_LIMIT_WINDOW_MS) {
    await storage.deleteRateLimit(key);
    return { allowed: true, retryAfterSeconds: 0 };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export async function recordLoginFailure(storage, key, nowMs = Date.now()) {
  const row = await storage.getRateLimit(key);
  let attempts = 1;
  let windowStart = nowMs;
  if (row && nowMs - row.window_start <= RATE_LIMIT_WINDOW_MS) {
    attempts = Number(row.attempts || 0) + 1;
    windowStart = row.window_start;
  }
  const lockedUntil = attempts >= RATE_LIMIT_MAX_FAILURES ? nowMs + RATE_LIMIT_WINDOW_MS : 0;
  await storage.upsertRateLimit({ key, attempts, windowStart, lockedUntil });
  return { attempts, lockedUntil };
}

export async function clearLoginFailures(storage, key) {
  await storage.deleteRateLimit(key);
}

export async function createAuthenticatedSession(storage, nowMs = Date.now()) {
  await storage.pruneExpiredSessions(nowMs);
  const rawToken = generateSessionToken();
  const tokenHash = await sha256Hex(rawToken);
  await storage.createSession({
    tokenHash,
    expiresAt: nowMs + SESSION_TTL_MS,
    nowMs,
  });
  return rawToken;
}

export async function verifyAuthenticatedSession(storage, request, nowMs = Date.now()) {
  const rawToken = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (!rawToken || rawToken.length < 20) return null;
  const tokenHash = await sha256Hex(rawToken);
  const session = await storage.getSession(tokenHash);
  if (!session) return null;
  if (session.expires_at <= nowMs) {
    await storage.deleteSession(tokenHash);
    return null;
  }
  if (!session.last_seen_at || nowMs - Number(session.last_seen_at) > 60000) {
    try { await storage.touchSession(tokenHash, nowMs); } catch { /* avoid failing concurrent asset reads */ }
  }
  return { tokenHash, session };
}

export function securityHeaders(contentType = "application/json; charset=utf-8") {
  const headers = new Headers({
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  });
  if (contentType.startsWith("text/html")) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self' about: data: blob:; form-action 'self'; base-uri 'self'; frame-ancestors 'none';"
    );
  }
  return headers;
}
