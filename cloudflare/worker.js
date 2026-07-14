import { createHmac, randomUUID } from "node:crypto";
import { validateStateUpdate } from "../state-schema.js";
import {
  AUTH_TTL_MS,
  SESSION_COOKIE,
  STATE_COOKIE,
  createOauthContext,
  hasSameOrigin,
  hashToken,
  parseCookie,
  randomToken,
  validReturnPath,
  verifyOauthContext
} from "./auth-utils.js";

const DISCORD_API = "https://discord.com/api/v10";
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_RETRY_AFTER_SECONDS = 60;
const EXPECTED_UNIQUE_CONFLICT = /UNIQUE constraint failed:\s*(?:session_members\.user_id|boss_sessions\.owner_user_id)(?::|$)/i;

class HttpError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
});
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://cdn.discordapp.com data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains"
};

function withSecurityHeaders(response) {
  const secured = new Response(response.body, response);
  Object.entries(securityHeaders).forEach(([name, value]) => secured.headers.set(name, value));
  return secured;
}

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
  inGameAlias: row.in_game_alias || null,
  avatarUrl: avatarUrl(row)
});

function cleanAlias(value) {
  if (value == null) return null;
  if (typeof value !== "string") throw new HttpError(400, "Invalid alias");
  const alias = value.trim();
  if (alias.length > 40) throw new HttpError(400, "Invalid alias");
  return alias || null;
}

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
    SELECT u.id AS user_id, u.username, u.global_name, u.avatar_hash, u.in_game_alias,
      b.id AS session_id, b.name AS session_name, b.owner_user_id, b.last_write_at,
      b.invite_expires_at, b.invite_generation, m.can_write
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

async function enforceApiRateLimit(request, env) {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/api/") || !env.API_RATE_LIMITER) return null;
  const token = parseCookie(request, SESSION_COOKIE);
  const key = token
    ? `session:${hashToken(token)}`
    : `anon:${request.headers.get("CF-Connecting-IP") || "unknown"}`;
  const { success } = await env.API_RATE_LIMITER.limit({ key });
  if (success) return null;
  console.warn(JSON.stringify({ event: "rate_limited", path: pathname, keyType: token ? "session" : "ip" }));
  return json({ error: "Too many requests" }, 429, { "Retry-After": String(RATE_LIMIT_RETRY_AFTER_SECONDS) });
}

const changeCount = (result) => Number(result?.meta?.changes || 0);
const batchRow = (result) => result?.results?.[0] || null;
const currentMember = `EXISTS (
  SELECT 1 FROM session_members current_member
  WHERE current_member.session_id = ?1 AND current_member.user_id = ?2
)`;
const currentWriter = `EXISTS (
  SELECT 1 FROM session_members current_member
  JOIN boss_sessions current_session ON current_session.id = current_member.session_id
  WHERE current_member.user_id = ?2 AND current_member.session_id = ?1
    AND (current_member.can_write = 1 OR current_session.owner_user_id = ?2)
)`;
const currentSwitch = `EXISTS (
  SELECT 1 FROM session_members current_member
  JOIN boss_sessions source_session ON source_session.id = current_member.session_id
  JOIN boss_sessions target_session ON target_session.invite_hash = ?4
  WHERE current_member.session_id = ?1 AND current_member.user_id = ?2
    AND source_session.owner_user_id != ?2 AND target_session.invite_expires_at > ?3
)`;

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
    WHERE ${currentWriter}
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
    WHERE ${currentWriter}
  `).bind(
    context.session_id, context.user_id, now,
    meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

const guardedTouchStatement = (env, sessionId, userId, now) => env.DB
  .prepare(`UPDATE boss_sessions SET last_write_at = ?3 WHERE id = ?1 AND ${currentWriter}`)
  .bind(sessionId, userId, now);

function sessionBody(context) {
  const owner = isOwner(context);
  return {
    id: context.session_id,
    name: context.session_name,
    role: owner ? "owner" : context.can_write === 1 ? "writer" : "reader",
    canWrite: owner || context.can_write === 1,
    isOwner: owner,
    lastWriteAt: context.last_write_at,
    ...(owner ? { inviteExpiresAt: context.invite_expires_at, inviteGeneration: context.invite_generation } : {})
  };
}

async function startDiscord(request, env) {
  if (!configured(env)) return json({ error: "Authentication unavailable" }, 503);
  const url = new URL(request.url);
  const returnPath = validReturnPath(url.searchParams.get("returnTo"), env.APP_ORIGIN);
  const oauth = createOauthContext(env.SESSION_SECRET, returnPath);
  const authorize = new URL("https://discord.com/oauth2/authorize");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", env.DISCORD_CLIENT_ID);
  authorize.searchParams.set("scope", "identify");
  authorize.searchParams.set("redirect_uri", oauthRedirectUri(env));
  authorize.searchParams.set("state", oauth.state);
  authorize.searchParams.set("code_challenge", oauth.codeChallenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  return new Response(null, { status: 302, headers: { Location: authorize.toString(), "Set-Cookie": cookie(STATE_COOKIE, oauth.cookieValue, 600), "Cache-Control": "no-store" } });
}

async function discordCallback(request, env) {
  if (!configured(env)) return json({ error: "Authentication unavailable" }, 503, { "Set-Cookie": clearCookie(STATE_COOKIE) });
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const stateCookie = parseCookie(request, STATE_COOKIE);
  const verified = state && stateCookie ? verifyOauthContext(stateCookie, state, env.SESSION_SECRET) : null;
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
        redirect_uri: oauthRedirectUri(env),
        code_verifier: verified.codeVerifier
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
  try {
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
  } catch (error) {
    console.error(JSON.stringify({ event: "worker_error", method: request.method, path: url.pathname, errorType: error?.name || typeof error }));
    return json({ error: "Internal server error" }, 500, { "Set-Cookie": clearCookie(STATE_COOKIE) });
  }

  const returnPath = validReturnPath(verified.returnPath, env.APP_ORIGIN);
  const headers = new Headers({ Location: new URL(returnPath, env.APP_ORIGIN).toString(), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", cookie(SESSION_COOKIE, appToken, AUTH_TTL_MS / 1000));
  headers.append("Set-Cookie", clearCookie(STATE_COOKIE));
  return new Response(null, { status: 302, headers });
}

async function me(request, env) {
  const context = requireAuth(await authContext(request, env));
  return json({ user: publicUser(context), session: context.session_id ? sessionBody(context) : null });
}

async function updateMe(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  const alias = cleanAlias((await readJson(request)).inGameAlias);
  await env.DB.prepare("UPDATE discord_users SET in_game_alias = ?1, updated_at = ?2 WHERE id = ?3")
    .bind(alias, Date.now(), context.user_id).run();
  return json({ user: publicUser({ ...context, in_game_alias: alias }), session: context.session_id ? sessionBody(context) : null });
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

async function createInvite(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  const raw = randomToken(16);
  const now = Date.now();
  const expiresAt = now + INVITE_TTL_MS;
  const inviteHash = hashToken(raw);
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE boss_sessions
      SET invite_hash = ?1, invite_expires_at = ?2, invite_generation = invite_generation + 1, last_write_at = ?3
      WHERE id = ?4 AND owner_user_id = ?5 RETURNING invite_generation`)
      .bind(inviteHash, expiresAt, now, context.session_id, context.user_id),
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, NULL, 'invite_created', NULL, NULL, NULL, ?3, ?4, ?5, ?6, ?7, ?8
      WHERE EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?2 AND invite_hash = ?9 AND invite_expires_at = ?10)
    `).bind(context.session_id, context.user_id, now, ...Object.values(operationMetadata(request, env)), inviteHash, expiresAt)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  const generation = batchRow(results[0])?.invite_generation;
  if (!Number.isInteger(generation)) throw new Error("Invite generation mismatch");
  const url = new URL(env.APP_ORIGIN);
  url.searchParams.set("join", raw);
  return json({ url: url.toString(), expiresAt, generation });
}

async function joinSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  const body = await readJson(request);
  if (typeof body.code !== "string" || !body.code || body.code.length > 256) throw new HttpError(400, "Invalid invite code");
  const inviteHash = hashToken(body.code);
  const now = Date.now();
  const target = await env.DB.prepare(`SELECT id, name FROM boss_sessions
    WHERE invite_hash = ?1 AND invite_expires_at > ?2`).bind(inviteHash, now).first();
  if (!target) throw new HttpError(404, "Invite not found");
  if (context.session_id === target.id) return json(sessionBody(context));
  const meta = operationMetadata(request, env);
  if (context.session_id && isOwner(context)) {
    const sourceId = context.session_id;
    const results = await env.DB.batch([
      env.DB.prepare(`
        DELETE FROM boss_sessions
        WHERE id = ?1 AND owner_user_id = ?2
          AND EXISTS (SELECT 1 FROM session_members WHERE user_id = ?2 AND session_id = ?1)
          AND EXISTS (SELECT 1 FROM boss_sessions WHERE invite_hash = ?3 AND invite_expires_at > ?4)
      `).bind(sourceId, context.user_id, inviteHash, now),
      env.DB.prepare(`
        INSERT INTO session_members (user_id, session_id, can_write, joined_at)
        SELECT ?1, id, 0, ?2 FROM boss_sessions
        WHERE invite_hash = ?3 AND invite_expires_at > ?2
          AND NOT EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?4 AND owner_user_id = ?1)
        RETURNING session_id
      `).bind(context.user_id, now, inviteHash, sourceId),
      env.DB.prepare(`
        INSERT INTO session_audit_log
          (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
        SELECT b.id, ?1, NULL, 'member_joined', ?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8
        FROM boss_sessions b JOIN session_members m ON m.session_id = b.id AND m.user_id = ?1
        WHERE b.invite_hash = ?9 AND b.invite_expires_at > ?3
      `).bind(context.user_id, JSON.stringify({ canWrite: false }), now,
        meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId, inviteHash),
      env.DB.prepare(`
        UPDATE boss_sessions SET last_write_at = ?2
        WHERE invite_hash = ?3 AND invite_expires_at > ?2 AND EXISTS (
          SELECT 1 FROM session_members WHERE user_id = ?1 AND session_id = boss_sessions.id
        )
      `).bind(context.user_id, now, inviteHash),
      env.DB.prepare(`
        SELECT b.id, b.name FROM boss_sessions b JOIN session_members m ON m.session_id = b.id
        WHERE m.user_id = ?1 AND b.invite_hash = ?2 AND b.invite_expires_at > ?3
      `).bind(context.user_id, inviteHash, now)
    ]);
    if (changeCount(results[0]) === 0 || changeCount(results[1]) === 0) throw new HttpError(404, "Invite not found");
    const joined = batchRow(results[4]);
    if (!joined) throw new Error("Owned session overwrite guard mismatch");
    return json({ id: joined.id, name: joined.name, role: "reader", canWrite: false, isOwner: false, lastWriteAt: now });
  }
  if (context.session_id) {
    const sourceId = context.session_id;
    const results = await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO session_audit_log
          (session_id, actor_user_id, action, record_id, created_at, ip_hash, country, colo, user_agent, ray_id)
        SELECT ?1, ?2, 'member_left', ?2, ?3, ?5, ?6, ?7, ?8, ?9
        WHERE ${currentSwitch}
      `).bind(sourceId, context.user_id, now, inviteHash, meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
      env.DB.prepare(`
        INSERT INTO session_audit_log
          (session_id, actor_user_id, action, record_id, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
        SELECT target_session.id, ?2, 'member_joined', ?2, json_object('canWrite', false), ?3, ?5, ?6, ?7, ?8, ?9
        FROM boss_sessions target_session
        WHERE target_session.invite_hash = ?4 AND target_session.invite_expires_at > ?3 AND ${currentSwitch}
      `).bind(sourceId, context.user_id, now, inviteHash, meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
      env.DB.prepare(`UPDATE boss_sessions SET last_write_at=?3
        WHERE id IN (?1, (SELECT id FROM boss_sessions WHERE invite_hash=?4 AND invite_expires_at>?3))
          AND ${currentSwitch}`).bind(sourceId, context.user_id, now, inviteHash),
      env.DB.prepare(`
        UPDATE session_members SET
          session_id = (SELECT id FROM boss_sessions WHERE invite_hash = ?4 AND invite_expires_at > ?3),
          can_write = 0, joined_at = ?3
        WHERE user_id = ?2 AND session_id = ?1 AND ${currentSwitch}
        RETURNING session_id
      `).bind(sourceId, context.user_id, now, inviteHash),
      env.DB.prepare(`SELECT b.id, b.name FROM boss_sessions b JOIN session_members m ON m.session_id=b.id
        WHERE m.user_id=?1 AND b.invite_hash=?2 AND b.invite_expires_at>?3`).bind(context.user_id, inviteHash, now)
    ]);
    if (changeCount(results[3]) === 0) throw new HttpError(404, "Invite not found");
    const joined = batchRow(results[4]);
    if (!joined) throw new Error("Atomic switch guard mismatch");
    return json({ id: joined.id, name: joined.name, role: "reader", canWrite: false, isOwner: false, lastWriteAt: now });
  }
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO session_members (user_id, session_id, can_write, joined_at)
      SELECT ?1, id, 0, ?2 FROM boss_sessions WHERE invite_hash = ?3 AND invite_expires_at > ?2
      RETURNING session_id
    `).bind(context.user_id, now, inviteHash),
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT b.id, ?1, NULL, 'member_joined', ?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8
      FROM boss_sessions b JOIN session_members m ON m.session_id = b.id AND m.user_id = ?1
      WHERE b.invite_hash = ?9 AND b.invite_expires_at > ?3
    `).bind(context.user_id, JSON.stringify({ canWrite: false }), now,
      meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId, inviteHash),
    env.DB.prepare(`
      UPDATE boss_sessions SET last_write_at = ?2
      WHERE invite_hash = ?3 AND invite_expires_at > ?2 AND EXISTS (
        SELECT 1 FROM session_members WHERE user_id = ?1 AND session_id = boss_sessions.id
      )
    `).bind(context.user_id, now, inviteHash),
    env.DB.prepare(`
      SELECT b.id, b.name FROM boss_sessions b JOIN session_members m ON m.session_id = b.id
      WHERE m.user_id = ?1 AND b.invite_hash = ?2 AND b.invite_expires_at > ?3
    `).bind(context.user_id, inviteHash, now)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(404, "Invite not found");
  const joined = batchRow(results[3]);
  if (!joined) throw new Error("Atomic join guard mismatch");
  return json({ id: joined.id, name: joined.name, role: "reader", canWrite: false, isOwner: false, lastWriteAt: now });
}

async function listMembers(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireMember(context);
  const { results } = await env.DB.prepare(`
    SELECT u.id AS user_id, u.username, u.global_name, u.avatar_hash, u.in_game_alias, m.can_write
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
  const now = Date.now();
  const meta = operationMetadata(request, env);
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, NULL, ?4, ?3, json_object('canWrite', m.can_write = 1), ?5, ?6, ?7, ?8, ?9, ?10, ?11
      FROM session_members m JOIN boss_sessions b ON b.id = m.session_id
      WHERE m.session_id = ?1 AND m.user_id = ?3 AND b.owner_user_id = ?2 AND m.user_id != b.owner_user_id
    `).bind(context.session_id, context.user_id, userId,
      body.canWrite ? "member_write_granted" : "member_write_revoked", JSON.stringify({ canWrite: body.canWrite }), now,
      meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare(`
      UPDATE session_members SET can_write = ?1 WHERE session_id = ?2 AND user_id = ?3
        AND EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?2 AND owner_user_id = ?4 AND owner_user_id != ?3)
    `).bind(body.canWrite ? 1 : 0, context.session_id, userId, context.user_id),
    env.DB.prepare(`
      UPDATE boss_sessions SET last_write_at = ?1 WHERE id = ?2 AND owner_user_id = ?3
        AND EXISTS (SELECT 1 FROM session_members WHERE session_id = ?2 AND user_id = ?4)
    `).bind(now, context.session_id, context.user_id, userId),
    env.DB.prepare(`SELECT
      EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?2) AS authorized
    `).bind(context.session_id, context.user_id)
  ]);
  if (changeCount(results[0]) === 0) {
    if (batchRow(results[3])?.authorized !== 1) throw new HttpError(403, "Forbidden");
    throw new HttpError(404, "Member not found");
  }
  return json({ userId, canWrite: body.canWrite, role: body.canWrite ? "writer" : "reader" });
}

async function removeMember(request, env, userId) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  if (userId === context.owner_user_id) throw new HttpError(403, "Cannot remove owner");
  const now = Date.now();
  const meta = operationMetadata(request, env);
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, NULL, 'member_removed', ?3, json_object('canWrite', m.can_write = 1), NULL, ?4, ?5, ?6, ?7, ?8, ?9
      FROM session_members m JOIN boss_sessions b ON b.id = m.session_id
      WHERE m.session_id = ?1 AND m.user_id = ?3 AND b.owner_user_id = ?2 AND m.user_id != b.owner_user_id
    `).bind(context.session_id, context.user_id, userId, now,
      meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare(`
      UPDATE boss_sessions SET invite_hash = NULL, invite_expires_at = NULL,
        invite_generation = invite_generation + 1, last_write_at = ?1
      WHERE id = ?2 AND owner_user_id = ?3
        AND EXISTS (SELECT 1 FROM session_members WHERE session_id = ?2 AND user_id = ?4)
    `).bind(now, context.session_id, context.user_id, userId),
    env.DB.prepare(`
      DELETE FROM session_members WHERE session_id = ?1 AND user_id = ?2
        AND EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?3 AND owner_user_id != ?2)
    `).bind(context.session_id, userId, context.user_id),
    env.DB.prepare("SELECT EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?2) AS authorized")
      .bind(context.session_id, context.user_id)
  ]);
  if (changeCount(results[0]) === 0) {
    if (batchRow(results[3])?.authorized !== 1) throw new HttpError(403, "Forbidden");
    throw new HttpError(404, "Member not found");
  }
  return json({ removed: true });
}

async function leaveSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireMember(context);
  if (isOwner(context)) throw new HttpError(403, "Owner cannot leave");
  const now = Date.now();
  const meta = operationMetadata(request, env);
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, action, record_id, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, 'member_left', ?2, ?3, ?4, ?5, ?6, ?7, ?8
      WHERE EXISTS (
        SELECT 1 FROM session_members m JOIN boss_sessions b ON b.id=m.session_id
        WHERE m.session_id=?1 AND m.user_id=?2 AND b.owner_user_id != ?2
      )
    `).bind(context.session_id, context.user_id, now, meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare(`UPDATE boss_sessions SET last_write_at=?1 WHERE id=?2 AND owner_user_id != ?3
      AND EXISTS (SELECT 1 FROM session_members WHERE session_id=?2 AND user_id=?3)`)
      .bind(now, context.session_id, context.user_id),
    env.DB.prepare(`DELETE FROM session_members WHERE user_id=?1 AND session_id=?2
      AND EXISTS (SELECT 1 FROM boss_sessions WHERE id=?2 AND owner_user_id != ?1)`)
      .bind(context.user_id, context.session_id)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  return json({ left: true });
}

async function deleteSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  const now = Date.now();
  const meta = operationMetadata(request, env);
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, action, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, 'session_deleted', ?3, ?4, ?5, ?6, ?7, ?8
      WHERE EXISTS (SELECT 1 FROM boss_sessions WHERE id=?1 AND owner_user_id=?2)
    `).bind(context.session_id, context.user_id, now, meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare("DELETE FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?2").bind(context.session_id, context.user_id)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  return json({ deleted: true });
}

async function getState(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireMember(context);
  const { results } = await env.DB.prepare(`SELECT payload FROM session_timers
    WHERE session_id = ?1 AND ${currentMember}`)
    .bind(context.session_id, context.user_id).all();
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
  const results = await env.DB.batch([
    stateAuditStatement(env, request, context, update, now),
    env.DB.prepare(`
      INSERT INTO session_timers (session_id, record_id, payload, updated_at)
      SELECT ?1, ?3, ?4, ?5 WHERE ${currentWriter}
      ON CONFLICT(session_id, record_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).bind(context.session_id, context.user_id, String(update.id), JSON.stringify(update), now),
    guardedTouchStatement(env, context.session_id, context.user_id, now)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  return json(update);
}

async function resetNormal(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireMember(context);
  if (!canWrite(context)) throw new HttpError(403, "Forbidden");
  const now = Date.now();
  const results = await env.DB.batch([
    normalResetAuditStatement(env, request, context, now),
    env.DB.prepare(`
      UPDATE session_timers SET payload = json_set(payload, '$.respawnAt', json('null')), updated_at = ?1
      WHERE session_id = ?2 AND json_extract(payload, '$.kind') = 'normal' AND EXISTS (
        SELECT 1 FROM session_members current_member
        JOIN boss_sessions current_session ON current_session.id = current_member.session_id
        WHERE current_member.user_id = ?3 AND current_member.session_id = ?2
          AND (current_member.can_write = 1 OR current_session.owner_user_id = ?3)
      )
    `).bind(now, context.session_id, context.user_id),
    guardedTouchStatement(env, context.session_id, context.user_id, now)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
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
      u.id AS actor_user_id, u.username, u.global_name, u.avatar_hash, u.in_game_alias
    FROM session_audit_log a LEFT JOIN discord_users u ON u.id = a.actor_user_id
    WHERE a.session_id = ?1 AND ${currentMember}`;
  const statement = cursor == null
    ? env.DB.prepare(`${base} ORDER BY a.id DESC LIMIT ?3`).bind(context.session_id, context.user_id, limit)
    : env.DB.prepare(`${base} AND a.id < ?3 ORDER BY a.id DESC LIMIT ?4`).bind(context.session_id, context.user_id, cursor, limit);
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
  if (pathname === "/api/me" && request.method === "PATCH") return updateMe(request, env);
  if (pathname === "/api/auth" && request.method === "DELETE") return logout(request, env);
  if (pathname === "/api/sessions" && request.method === "POST") return createSession(request, env);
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
      const rateLimited = await enforceApiRateLimit(request, env);
      if (rateLimited) return withSecurityHeaders(rateLimited);
      return withSecurityHeaders(await route(request, env));
    } catch (error) {
      if (error instanceof HttpError) return withSecurityHeaders(json({ error: error.message, ...error.details }, error.status));
      if (EXPECTED_UNIQUE_CONFLICT.test(error instanceof Error ? error.message : "")) return withSecurityHeaders(json({ error: "Conflict" }, 409));
      const path = new URL(request.url).pathname;
      console.error(JSON.stringify({ event: "worker_error", method: request.method, path, errorType: error?.name || typeof error }));
      return withSecurityHeaders(json({ error: "Internal server error" }, 500));
    }
  },

  async scheduled(controller, env) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM boss_sessions WHERE last_write_at < ?1").bind(controller.scheduledTime - FIVE_DAYS_MS),
      env.DB.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?1").bind(controller.scheduledTime),
      env.DB.prepare("UPDATE boss_sessions SET invite_hash=NULL, invite_expires_at=NULL WHERE invite_expires_at <= ?1").bind(controller.scheduledTime)
    ]);
  }
};
