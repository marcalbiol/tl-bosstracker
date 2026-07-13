import { SESSION_COOKIE, createSessionToken, isAuthorized, isPinValid } from "../netlify/auth-utils.mjs";
import { validateStateUpdate } from "../state-schema.js";
import { createHmac } from "node:crypto";

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
});

async function auth(request, env) {
  if (request.method === "GET") return json({ authorized: isAuthorized(request, env.SESSION_SECRET) });
  if (request.method === "POST") {
    if (!env.SESSION_SECRET || !env.ACCESS_PIN) return json({ error: "Authentication is not configured" }, 503);
    try {
      const { pin } = await request.json();
      if (!isPinValid(pin, env.ACCESS_PIN)) return json({ error: "Incorrect PIN" }, 401);
      return json({ authorized: true }, 200, {
        "Set-Cookie": `${SESSION_COOKIE}=${createSessionToken(env.SESSION_SECRET)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`
      });
    } catch {
      return json({ error: "Invalid request" }, 400);
    }
  }
  if (request.method === "DELETE") return json({ authorized: false }, 200, {
    "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
  });
  return json({ error: "Method not allowed" }, 405);
}

async function state(request, env) {
  if (!isAuthorized(request, env.SESSION_SECRET)) return json({ error: "Unauthorized" }, 401);
  if (request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT payload FROM timers").all();
    const records = results.map(({ payload }) => JSON.parse(payload));
    return json(Object.fromEntries(records.map((record) => [record.id, record])));
  }
  if (request.method === "PATCH") {
    try {
      const raw = await request.json();
      const update = validateStateUpdate(raw);
      const previous = await env.DB.prepare("SELECT payload FROM timers WHERE id = ?1").bind(String(update.id)).first();
      await env.DB.prepare("INSERT INTO timers (id, payload, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at")
        .bind(String(update.id), JSON.stringify(update), Date.now()).run();
      const actor = (request.headers.get("X-Tracker-Actor") || "unknown").slice(0, 80);
      const action = (request.headers.get("X-Tracker-Action") || raw.auditAction || "update").slice(0, 64);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipHash = createHmac("sha256", env.SESSION_SECRET).update(ip).digest("hex");
      await env.DB.prepare("INSERT INTO audit_log (created_at, action, record_id, actor_id, ip_hash, country, colo, user_agent, ray_id, before_payload, after_payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)")
        .bind(Date.now(), action, String(update.id), actor, ipHash, request.cf?.country || "unknown", request.cf?.colo || "unknown", (request.headers.get("User-Agent") || "unknown").slice(0, 300), (request.headers.get("CF-Ray") || "unknown").slice(0, 100), previous?.payload || null, JSON.stringify(update)).run();
      return json(update);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Invalid data" }, 400);
    }
  }
  return json({ error: "Method not allowed" }, 405);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth") return auth(request, env);
    if (path === "/api/state") return state(request, env);
    return env.ASSETS.fetch(request);
  }
};
