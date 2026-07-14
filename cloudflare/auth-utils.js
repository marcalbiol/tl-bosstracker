import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "tl_boss_session";
export const STATE_COOKIE = "tl_discord_oauth_state";
export const AUTH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;

const safeEqual = (left, right) => {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
};

export const randomToken = (bytes) => randomBytes(bytes).toString("base64url");
export const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");
export const parseCookie = (request, name) => (request.headers.get("cookie") || "")
  .split(";")
  .map((part) => part.trim())
  .find((part) => part.startsWith(`${name}=`))
  ?.slice(name.length + 1) || null;

export function validReturnPath(value, appOrigin) {
  if (!value || !appOrigin) return "/";
  try {
    const url = new URL(value, appOrigin);
    if (url.origin !== new URL(appOrigin).origin || url.pathname.startsWith("//")) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

export function createOauthContext(secret, returnPath, now = Date.now()) {
  const state = randomToken(32);
  const codeVerifier = randomToken(32);
  const payload = Buffer.from(JSON.stringify({ state, returnPath, codeVerifier, expiresAt: now + STATE_TTL_MS })).toString("base64url");
  return {
    state,
    cookieValue: `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`,
    codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url")
  };
}

export function verifyOauthContext(cookieValue, state, secret, now = Date.now()) {
  try {
    const [payload, signature, extra] = String(cookieValue).split(".");
    if (extra || !safeEqual(signature, createHmac("sha256", secret).update(payload).digest("base64url"))) return null;
    const value = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!safeEqual(value.state, state) || typeof value.returnPath !== "string" || !value.returnPath
      || typeof value.codeVerifier !== "string" || !value.codeVerifier || value.expiresAt <= now) return null;
    return { returnPath: value.returnPath, codeVerifier: value.codeVerifier };
  } catch {
    return null;
  }
}

export const hasSameOrigin = (request) => request.headers.get("Origin") === new URL(request.url).origin;
