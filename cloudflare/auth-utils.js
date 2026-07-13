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
    if (url.origin !== new URL(appOrigin).origin) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

export function createOauthState(secret, returnPath, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ nonce: randomToken(16), returnPath, expiresAt: now + STATE_TTL_MS })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export function verifyOauthState(state, secret, now = Date.now()) {
  try {
    const [payload, signature, extra] = String(state).split(".");
    if (extra || !safeEqual(signature, createHmac("sha256", secret).update(payload).digest("base64url"))) return null;
    const value = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!value.nonce || !value.returnPath || value.expiresAt <= now) return null;
    return { returnPath: value.returnPath };
  } catch {
    return null;
  }
}

export const hasSameOrigin = (request) => request.headers.get("Origin") === new URL(request.url).origin;

export function deriveStateAction(previous, next) {
  if (next.kind === "overlay") return "spawn_locations_updated";
  if (next.kind === "elite" && previous && previous.lastLocationId !== next.lastLocationId) return "elite_location_updated";
  if (previous?.respawnAt != null && next.respawnAt == null) return "timer_reset";
  if (previous && previous.respawnMinutes !== next.respawnMinutes) return "respawn_estimate_updated";
  return "timer_updated";
}
