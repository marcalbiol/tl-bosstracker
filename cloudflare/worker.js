import { createHmac, randomUUID } from "node:crypto";
import { validateStateUpdate } from "../state-schema.js";
import {
  AUTH_TTL_MS,
  SESSION_COOKIE,
  STATE_COOKIE,
  createOauthState,
  hasSameOrigin,
  hashToken,
  parseCookie,
  randomToken,
  validReturnPath,
  verifyOauthState
} from "./auth-utils.js";

const DISCORD_API = "https://discord.com/api/v10";
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const EXPECTED_UNIQUE_CONFLICT = /UNIQUE constraint failed:\s*(?:session_members\.user_id|boss_sessions\.owner_user_id|app_meta\.key)(?::|$)/i;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
});

const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
const clearCookie = (name) => cookie(name, "", 0);
const oauthRedirectUri = (env) => `${new URL(env.APP_ORIGIN).origin}/api/auth/discord/callback`;
const configured = (env) => {
  if (!env.APP_ORIGIN || !env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET || !env.SESSION_SECRET) return false;
  try {
    const origin = new URL(env.APP_ORIGIN);
    return (origin.protocol === "http:" || origin.protocol === "https:") && env.APP_ORIGIN === origin.origin;
  } catch { return false; }
};

const avatarUrl = ({ user_id: id, actor_user_id: actorId, id: profileId, avatar_hash: avatar }) => {
  const userId = id || actorId || profileId;
  if (avatar) return `https://cdn.discordapp.com/avatars/${userId}/${avatar}.png`;
  let index = 0n;
  try { index = (BigInt(userId) >> 22n) % 6n; } catch { /* invalid provider IDs use Discord's first default avatar */ }
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
};

const publicUser = (row) => ({
  id: row.user_id || row.actor_user_id || row.id,
  username: row.username,
  displayName: row.global_name || row.username,
  avatarUrl: avatarUrl(row)
});

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Invalid request");
  }
}

async function authContext(request, env) {
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;
  return env.DB.prepare(`
    SELECT u.id AS user_id, u.username, u.global_name, u.avatar_hash,
      b.id AS session_id, b.name AS session_name, b.owner_user_id, b.last_write_at, m.can_write
    FROM auth_sessions a
    JOIN discord_users u ON u.id = a.user_id
    LEFT JOIN session_members m ON m.user_id = u.id
    LEFT JOIN boss_sessions b ON b.id = m.session_id
    WHERE a.token_hash = ?1 AND a.expires_at > ?2
  `).bind(hashToken(token), Date.now()).first();
}

function requireAuth(context) {
  if (!context) throw new HttpError(401, "Unauthorized");
  return context;
}

function requireOrigin(request) {
  if (!hasSameOrigin(request)) throw new HttpError(403, "Forbidden");
}

function requireMember(context) {
  requireAuth(context);
  if (!context.session_id) throw new HttpError(403, "Forbidden");
}

function isOwner(context) {
  return Boolean(context.session_id && context.owner_user_id === context.user_id);
}

function canWrite(context) {
  return isOwner(context) || context.can_write === 1;
}

function requireOwner(context) {
  requireMember(context);
  if (!isOwner(context)) throw new HttpError(403, "Forbidden");
}

function operationMetadata(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return {
    ipHash: createHmac("sha256", env.SESSION_SECRET).update(ip).digest("hex"),
    country: request.cf?.country || "unknown",
    colo: request.cf?.colo || "unknown",
    userAgent: (request.headers.get("User-Agent") || "unknown").slice(0, 300),
    rayId: (request.headers.get("CF-Ray") || "unknown").slice(0, 100)
  };
}

function auditStatement(env, request, context, sessionId, action, recordId, before, after, now) {
  const meta = operationMetadata(request, env);
  return env.DB.prepare(`
    INSERT INTO session_audit_log
      (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
    VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
  `).bind(
    sessionId, context.user_id, action, recordId,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    now, meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

function stateAuditStatement(env, request, context, update, now) {
  const meta = operationMetadata(request, env);
  const payload = JSON.stringify(update);
  return env.DB.prepare(`
    INSERT INTO session_audit_log
      (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
    SELECT ?1, ?2, NULL,
      CASE
        WHEN json_extract(?3, '$.kind') = 'overlay' THEN 'spawn_locations_updated'
        WHEN json_extract(?3, '$.kind') = 'elite' AND previous.payload IS NOT NULL
          AND json_extract(previous.payload, '$.lastLocationId') IS NOT json_extract(?3, '$.lastLocationId') THEN 'elite_location_updated'
        WHEN json_extract(previous.payload, '$.respawnAt') IS NOT NULL
          AND json_extract(?3, '$.respawnAt') IS NULL THEN 'timer_reset'
        WHEN previous.payload IS NOT NULL
          AND json_extract(previous.payload, '$.respawnMinutes') IS NOT json_extract(?3, '$.respawnMinutes') THEN 'respawn_estimate_updated'
        ELSE 'timer_updated'
      END,
      ?4, previous.payload, ?3, ?5, ?6, ?7, ?8, ?9, ?10
    FROM (
      SELECT (SELECT payload FROM session_timers WHERE session_id = ?1 AND record_id = ?4) AS payload
    ) AS previous
  `).bind(
    context.session_id, context.user_id, payload, String(update.id), now,
    meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

function normalResetAuditStatement(env, request, context, now) {
  const meta = operationMetadata(request, env);
  return env.DB.prepare(`
    INSERT INTO session_audit_log
      (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
    SELECT ?1, ?2, NULL, 'normal_timers_reset', NULL,
      (SELECT json_group_array(json(payload)) FROM session_timers
        WHERE session_id = ?1 AND json_extract(payload, '$.kind') = 'normal'),
      (SELECT json_group_array(json(json_set(payload, '$.respawnAt', json('null')))) FROM session_timers
        WHERE session_id = ?1 AND json_extract(payload, '$.kind') = 'normal'),
      ?3, ?4, ?5, ?6, ?7, ?8
  `).bind(
    context.session_id, context.user_id, now,
    meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

const touchStatement = (env, sessionId, now) => env.DB
  .prepare("UPDATE boss_sessions SET last_write_at = ?1 WHERE id = ?2")
  .bind(now, sessionId);

function sessionBody(context) {
  const owner = isOwner(context);
  return {
    id: context.session_id,
    name: context.session_name,
    role: owner ? "owner" : context.can_write === 1 ? "writer" : "reader",
    canWrite: owner || context.can_write === 1,
    isOwner: owner,
    lastWriteAt: context.last_write_at
  };
}

async function startDiscord(request, env) {
  if (!configured(env)) return json({ error: "Authentication unavailable" }, 503);
  const url = new URL(request.url);
  const returnPath = validReturnPath(url.searchParams.get("returnTo"), env.APP_ORIGIN);
  const state = createOauthState(env.SESSION_SECRET, returnPath);
  const authorize = new URL("https://discord.com/oauth2/authorize");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", env.DISCORD_CLIENT_ID);
  authorize.searchParams.set("scope", "identify");
  authorize.searchParams.set("redirect_uri", oauthRedirectUri(env));
  authorize.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { Location: authorize.toString(), "Set-Cookie": cookie(STATE_COOKIE, state, 600), "Cache-Control": "no-store" } });
}

async function discordCallback(request, env) {
  if (!configured(env)) return json({ error: "Authentication unavailable" }, 503);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const stateCookie = parseCookie(request, STATE_COOKIE);
  const verified = state && stateCookie === state ? verifyOauthState(state, env.SESSION_SECRET) : null;
  if (!code || !verified) return json({ error: "Invalid OAuth request" }, 400, { "Set-Cookie": clearCookie(STATE_COOKIE) });

  let profile;
  try {
    const tokenResponse = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        redirect_uri: oauthRedirectUri(env)
      })
    });
    if (!tokenResponse.ok) throw new Error("provider token failure");
    const token = await tokenResponse.json();
    if (typeof token.access_token !== "string") throw new Error("provider token failure");
    const profileResponse = await fetch(`${DISCORD_API}/users/@me`, { headers: { Authorization: `Bearer ${token.access_token}` } });
    if (!profileResponse.ok) throw new Error("provider profile failure");
    profile = await profileResponse.json();
    if (typeof profile.id !== "string" || typeof profile.username !== "string") throw new Error("provider profile failure");
  } catch {
    return json({ error: "Discord authentication failed" }, 502, { "Set-Cookie": clearCookie(STATE_COOKIE) });
  }

  const now = Date.now();
  const appToken = randomToken(32);
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO discord_users (id, username, global_name, avatar_hash, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT(id) DO UPDATE SET username = excluded.username, global_name = excluded.global_name,
        avatar_hash = excluded.avatar_hash, updated_at = excluded.updated_at
    `).bind(
      profile.id,
      profile.username,
      typeof profile.global_name === "string" ? profile.global_name : null,
      typeof profile.avatar === "string" ? profile.avatar : null,
      now
    ),
    env.DB.prepare("INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(hashToken(appToken), profile.id, now, now + AUTH_TTL_MS)
  ]);

  const headers = new Headers({ Location: new URL(verified.returnPath, env.APP_ORIGIN).toString(), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", cookie(SESSION_COOKIE, appToken, AUTH_TTL_MS / 1000));
  headers.append("Set-Cookie", clearCookie(STATE_COOKIE));
  return new Response(null, { status: 302, headers });
}

async function me(request, env) {
  const context = requireAuth(await authContext(request, env));
  let canClaimLegacy = false;
  if (context.user_id === env.INITIAL_OWNER_DISCORD_ID && !context.session_id) {
    const claim = await env.DB.prepare(`
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM app_meta WHERE key = 'legacy_claimed')
        AND (EXISTS (SELECT 1 FROM timers) OR EXISTS (SELECT 1 FROM audit_log))
        THEN 1 ELSE 0 END AS can_claim
    `).first();
    canClaimLegacy = claim?.can_claim === 1;
  }
  return json({ user: publicUser(context), session: context.session_id ? sessionBody(context) : null, canClaimLegacy });
}

async function logout(request, env) {
  requireAuth(await authContext(request, env));
  requireOrigin(request);
  const token = parseCookie(request, SESSION_COOKIE);
  await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash = ?1").bind(hashToken(token)).run();
  return json({ authenticated: false }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
}

async function createSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  if (context.session_id) throw new HttpError(409, "Already in a session");
  const now = Date.now();
  const sessionId = randomUUID();
  const name = `${context.global_name || context.username}'s session`.slice(0, 120);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO boss_sessions (id, name, owner_user_id, invite_hash, created_at, last_write_at) VALUES (?1, ?2, ?3, NULL, ?4, ?4)")
      .bind(sessionId, name, context.user_id, now),
    env.DB.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES (?1, ?2, 1, ?3)")
      .bind(context.user_id, sessionId, now),
    auditStatement(env, request, context, sessionId, "session_created", null, null, { name }, now)
  ]);
  return json({ id: sessionId, name, role: "owner", canWrite: true, isOwner: true, lastWriteAt: now }, 201);
}

async function claimLegacy(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  if (context.user_id !== env.INITIAL_OWNER_DISCORD_ID) throw new HttpError(403, "Forbidden");
  if (context.session_id) throw new HttpError(409, "Already in a session");
  const claimed = await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'legacy_claimed'").first();
  if (claimed) throw new HttpError(409, "Legacy data already claimed");
  const now = Date.now();
  const sessionId = randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO boss_sessions (id, name, owner_user_id, invite_hash, created_at, last_write_at) VALUES (?1, 'Indomitable', ?2, NULL, ?3, ?3)")
      .bind(sessionId, context.user_id, now),
    env.DB.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES (?1, ?2, 1, ?3)")
      .bind(context.user_id, sessionId, now),
    env.DB.prepare("INSERT INTO session_timers (session_id, record_id, payload, updated_at) SELECT ?1, id, payload, updated_at FROM timers")
      .bind(sessionId),
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, NULL, actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id FROM audit_log
    `).bind(sessionId),
    auditStatement(env, request, context, sessionId, "legacy_claimed", null, null, { name: "Indomitable" }, now),
    env.DB.prepare("INSERT INTO app_meta (key, value) VALUES ('legacy_claimed', ?1)").bind(sessionId),
    env.DB.prepare("DELETE FROM audit_log"),
    env.DB.prepare("DELETE FROM timers")
  ]);
  return json({ id: sessionId, name: "Indomitable", role: "owner", canWrite: true, isOwner: true, lastWriteAt: now }, 201);
}

async function createInvite(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  const raw = randomToken(16);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE boss_sessions SET invite_hash = ?1, last_write_at = ?2 WHERE id = ?3")
      .bind(hashToken(raw), now, context.session_id),
    auditStatement(env, request, context, context.session_id, "invite_created", null, null, null, now)
  ]);
  const url = new URL(env.APP_ORIGIN);
  url.searchParams.set("join", raw);
  return json({ url: url.toString() });
}

async function joinSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  if (context.session_id) throw new HttpError(409, "Already in a session");
  const body = await readJson(request);
  if (typeof body.code !== "string" || !body.code || body.code.length > 256) throw new HttpError(400, "Invalid invite code");
  const session = await env.DB.prepare("SELECT id, name FROM boss_sessions WHERE invite_hash = ?1")
    .bind(hashToken(body.code)).first();
  if (!session) throw new HttpError(404, "Invite not found");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES (?1, ?2, 0, ?3)")
      .bind(context.user_id, session.id, now),
    auditStatement(env, request, context, session.id, "member_joined", context.user_id, null, { canWrite: false }, now),
    touchStatement(env, session.id, now)
  ]);
  return json({ id: session.id, name: session.name, role: "reader", canWrite: false, isOwner: false, lastWriteAt: now });
}

async function listMembers(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOwner(context);
  const { results } = await env.DB.prepare(`
    SELECT u.id AS user_id, u.username, u.global_name, u.avatar_hash, m.can_write
    FROM session_members m JOIN discord_users u ON u.id = m.user_id
    WHERE m.session_id = ?1 ORDER BY m.joined_at
  `).bind(context.session_id).all();
  return json({ members: results.map((row) => ({ ...publicUser(row), role: row.user_id === context.owner_user_id ? "owner" : row.can_write === 1 ? "writer" : "reader", canWrite: row.user_id === context.owner_user_id || row.can_write === 1 })) });
}

async function updateMember(request, env, userId) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  if (userId === context.owner_user_id) throw new HttpError(403, "Cannot change owner");
  const body = await readJson(request);
  if (typeof body.canWrite !== "boolean") throw new HttpError(400, "Invalid permission");
  const target = await env.DB.prepare("SELECT user_id, can_write FROM session_members WHERE session_id = ?1 AND user_id = ?2")
    .bind(context.session_id, userId).first();
  if (!target) throw new HttpError(404, "Member not found");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE session_members SET can_write = ?1 WHERE session_id = ?2 AND user_id = ?3")
      .bind(body.canWrite ? 1 : 0, context.session_id, userId),
    auditStatement(env, request, context, context.session_id, body.canWrite ? "member_write_granted" : "member_write_revoked", userId, { canWrite: target.can_write === 1 }, { canWrite: body.canWrite }, now),
    touchStatement(env, context.session_id, now)
  ]);
  return json({ userId, canWrite: body.canWrite, role: body.canWrite ? "writer" : "reader" });
}

async function removeMember(request, env, userId) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  if (userId === context.owner_user_id) throw new HttpError(403, "Cannot remove owner");
  const target = await env.DB.prepare("SELECT user_id, can_write FROM session_members WHERE session_id = ?1 AND user_id = ?2")
    .bind(context.session_id, userId).first();
  if (!target) throw new HttpError(404, "Member not found");
  const now = Date.now();
  await env.DB.batch([
    auditStatement(env, request, context, context.session_id, "member_removed", userId, { canWrite: target.can_write === 1 }, null, now),
    env.DB.prepare("DELETE FROM session_members WHERE session_id = ?1 AND user_id = ?2").bind(context.session_id, userId),
    env.DB.prepare("UPDATE boss_sessions SET invite_hash = NULL, last_write_at = ?1 WHERE id = ?2").bind(now, context.session_id)
  ]);
  return json({ removed: true });
}

async function leaveSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireMember(context);
  if (isOwner(context)) throw new HttpError(403, "Owner cannot leave");
  const now = Date.now();
  await env.DB.batch([
    auditStatement(env, request, context, context.session_id, "member_left", context.user_id, null, null, now),
    env.DB.prepare("DELETE FROM session_members WHERE user_id = ?1 AND session_id = ?2").bind(context.user_id, context.session_id),
    touchStatement(env, context.session_id, now)
  ]);
  return json({ left: true });
}

async function deleteSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  const now = Date.now();
  await env.DB.batch([
    auditStatement(env, request, context, context.session_id, "session_deleted", null, null, null, now),
    env.DB.prepare("DELETE FROM boss_sessions WHERE id = ?1").bind(context.session_id)
  ]);
  return json({ deleted: true });
}

async function getState(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireMember(context);
  const { results } = await env.DB.prepare("SELECT payload FROM session_timers WHERE session_id = ?1")
    .bind(context.session_id).all();
  const records = results.map(({ payload }) => validateStateUpdate(JSON.parse(payload)));
  return json(Object.fromEntries(records.map((record) => [record.id, record])));
}

async function patchState(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireMember(context);
  if (!canWrite(context)) throw new HttpError(403, "Forbidden");
  let update;
  try { update = validateStateUpdate(await readJson(request)); } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, error instanceof Error ? error.message : "Invalid data");
  }
  const now = Date.now();
  await env.DB.batch([
    stateAuditStatement(env, request, context, update, now),
    env.DB.prepare(`
      INSERT INTO session_timers (session_id, record_id, payload, updated_at) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(session_id, record_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).bind(context.session_id, String(update.id), JSON.stringify(update), now),
    touchStatement(env, context.session_id, now)
  ]);
  return json(update);
}

async function resetNormal(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireMember(context);
  if (!canWrite(context)) throw new HttpError(403, "Forbidden");
  const now = Date.now();
  await env.DB.batch([
    normalResetAuditStatement(env, request, context, now),
    env.DB.prepare(`
      UPDATE session_timers SET payload = json_set(payload, '$.respawnAt', json('null')), updated_at = ?1
      WHERE session_id = ?2 AND json_extract(payload, '$.kind') = 'normal'
    `).bind(now, context.session_id),
    touchStatement(env, context.session_id, now)
  ]);
  return json({ reset: true });
}

async function getAudit(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireMember(context);
  const url = new URL(request.url);
  const cursorText = url.searchParams.get("cursor");
  const limitText = url.searchParams.get("limit");
  const cursor = cursorText == null ? null : Number(cursorText);
  const limit = limitText == null ? 50 : Number(limitText);
  if ((cursor != null && (!Number.isInteger(cursor) || cursor <= 0)) || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, "Invalid pagination");
  const base = `
    SELECT a.id, a.action, a.record_id, a.before_payload, a.after_payload, a.created_at,
      u.id AS actor_user_id, u.username, u.global_name, u.avatar_hash
    FROM session_audit_log a LEFT JOIN discord_users u ON u.id = a.actor_user_id
    WHERE a.session_id = ?1`;
  const statement = cursor == null
    ? env.DB.prepare(`${base} ORDER BY a.id DESC LIMIT ?2`).bind(context.session_id, limit)
    : env.DB.prepare(`${base} AND a.id < ?2 ORDER BY a.id DESC LIMIT ?3`).bind(context.session_id, cursor, limit);
  const { results } = await statement.all();
  const items = results.map((row) => ({
    id: row.id,
    actor: row.actor_user_id ? publicUser(row) : null,
    action: row.action,
    record: row.record_id,
    timestamp: row.created_at,
    before: row.before_payload == null ? null : JSON.parse(row.before_payload),
    after: row.after_payload == null ? null : JSON.parse(row.after_payload)
  }));
  return json({ items, nextCursor: items.length === limit ? items.at(-1).id : null });
}

async function route(request, env) {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/auth/discord" && request.method === "GET") return startDiscord(request, env);
  if (pathname === "/api/auth/discord/callback" && request.method === "GET") return discordCallback(request, env);
  if (pathname === "/api/me" && request.method === "GET") return me(request, env);
  if (pathname === "/api/auth" && request.method === "DELETE") return logout(request, env);
  if (pathname === "/api/sessions" && request.method === "POST") return createSession(request, env);
  if (pathname === "/api/session/claim-legacy" && request.method === "POST") return claimLegacy(request, env);
  if (pathname === "/api/session/invite" && request.method === "POST") return createInvite(request, env);
  if (pathname === "/api/session/join" && request.method === "POST") return joinSession(request, env);
  if (pathname === "/api/session/members" && request.method === "GET") return listMembers(request, env);
  const member = pathname.match(/^\/api\/session\/members\/([^/]+)$/);
  if (member && request.method === "PATCH") return updateMember(request, env, decodeURIComponent(member[1]));
  if (member && request.method === "DELETE") return removeMember(request, env, decodeURIComponent(member[1]));
  if (pathname === "/api/session/membership" && request.method === "DELETE") return leaveSession(request, env);
  if (pathname === "/api/session" && request.method === "DELETE") return deleteSession(request, env);
  if (pathname === "/api/state" && request.method === "GET") return getState(request, env);
  if (pathname === "/api/state" && request.method === "PATCH") return patchState(request, env);
  if (pathname === "/api/state/reset-normal" && request.method === "POST") return resetNormal(request, env);
  if (pathname === "/api/audit" && request.method === "GET") return getAudit(request, env);
  if (pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      if (EXPECTED_UNIQUE_CONFLICT.test(error instanceof Error ? error.message : "")) return json({ error: "Conflict" }, 409);
      return json({ error: "Internal server error" }, 500);
    }
  },

  async scheduled(controller, env) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM boss_sessions WHERE last_write_at <= ?1").bind(controller.scheduledTime - FIVE_DAYS_MS),
      env.DB.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?1").bind(controller.scheduledTime)
    ]);
  }
};
