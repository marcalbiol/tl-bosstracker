import { SESSION_COOKIE, createSessionToken, isAuthorized, isPinValid } from "../auth-utils.mjs";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
});

export default async (request: Request) => {
  const secret = process.env.SESSION_SECRET || "";
  const expectedPin = process.env.ACCESS_PIN || "";
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";

  if (request.method === "GET") return json({ authorized: isAuthorized(request, secret) });

  if (request.method === "POST") {
    if (!secret || !expectedPin) return json({ error: "Authentication is not configured" }, 503);
    try {
      const { pin } = await request.json();
      if (!isPinValid(pin, expectedPin)) return json({ error: "Incorrect PIN" }, 401);
      const cookie = `${SESSION_COOKIE}=${createSessionToken(secret)}; Path=/; HttpOnly${secure}; SameSite=Strict; Max-Age=2592000`;
      return json({ authorized: true }, 200, { "Set-Cookie": cookie });
    } catch {
      return json({ error: "Invalid request" }, 400);
    }
  }

  if (request.method === "DELETE") {
    return json({ authorized: false }, 200, {
      "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly${secure}; SameSite=Strict; Max-Age=0`
    });
  }

  return json({ error: "Method not allowed" }, 405);
};

export const config = { path: "/api/auth" };
