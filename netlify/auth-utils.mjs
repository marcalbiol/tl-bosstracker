import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "tl_boss_session";

const safeEqual = (left, right) => {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
};

export const isPinValid = (pin, expected) => Boolean(expected) && safeEqual(pin, expected);

export function createSessionToken(secret) {
  if (!secret) throw new Error("Session secret is required");
  return createHmac("sha256", secret).update("tl-boss-tracker-session").digest("hex");
}

export function isAuthorized(request, secret) {
  if (!secret) return false;
  const cookies = request.headers.get("cookie") || "";
  const token = cookies.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  return Boolean(token) && safeEqual(token, createSessionToken(secret));
}
