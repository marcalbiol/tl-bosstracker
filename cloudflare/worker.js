import { createHmac, randomInt, randomUUID } from "node:crypto";
import { validateStateUpdate } from "../state-schema.js";
import { DUNGEONS, REGIONS, ZONES } from "../zones.js";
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
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_MINUTE_MS = 60 * 1000;
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_RETRY_AFTER_SECONDS = 60;
const EXPECTED_UNIQUE_CONFLICT = /UNIQUE constraint failed:\s*(?:session_members\.user_id|boss_sessions\.owner_user_id)(?::|$)/i;
const PUBLIC_SESSION_COOKIE = "tl_public_boss_session";
const PUBLIC_PIN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DISCORD_WEBHOOK_PATH = /^\/api(?:\/v10)?\/webhooks\/(\d{17,20})\/([A-Za-z0-9._-]{10,200})$/;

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

async function readOptionalJson(request) {
  if (!request.headers.get("Content-Type")?.includes("application/json")) return {};
  return readJson(request);
}

const bytesFromBase64 = (value) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
const bytesToBase64 = (value) => btoa(String.fromCharCode(...new Uint8Array(value)));

async function webhookEncryptionKey(env) {
  let raw;
  try { raw = bytesFromBase64(env.DISCORD_WEBHOOK_ENCRYPTION_KEY); } catch { /* handled below */ }
  if (raw?.byteLength !== 32) throw new HttpError(503, "Discord notifications are not configured");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptWebhookUrl(value, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await webhookEncryptionKey(env), new TextEncoder().encode(value));
  return { encryptedUrl: bytesToBase64(encrypted), iv: bytesToBase64(iv) };
}

async function decryptWebhookUrl(encryptedUrl, iv, env) {
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytesFromBase64(iv) },
    await webhookEncryptionKey(env),
    bytesFromBase64(encryptedUrl)
  );
  return new TextDecoder().decode(decrypted);
}

const discordText = (value) => String(value).replace(/[\\*_~`>|]/g, "\\$&");

function timerLabel(record) {
  if (record.kind === "elite") return `${REGIONS[record.region]?.label || record.region} Elite`;
  return [...ZONES, ...DUNGEONS].find(({ id }) => id === record.id)?.name || `Boss ${record.id}`;
}

function timerChangeMessage(audit, context) {
  if (audit?.action === "normal_timers_reset") {
    const actor = discordText(context.in_game_alias || context.global_name || context.username || context.display_name || "Guest");
    return `↩️ **All normal boss timers** reset by ${actor}.`;
  }
  if (!["timer_updated", "timer_reset", "respawn_estimate_updated"].includes(audit?.action)) return null;
  const after = audit.after_payload == null ? null : JSON.parse(audit.after_payload);
  if (!after || !["normal", "elite"].includes(after.kind)) return null;
  const actor = discordText(context.in_game_alias || context.global_name || context.username || context.display_name || "Guest");
  const label = discordText(timerLabel(after));
  if (audit.action === "timer_reset" || after.respawnAt == null) return `↩️ **${label}** timer reset by ${actor}.`;
  if (audit.action === "respawn_estimate_updated") return `⏱️ **${label}** respawn estimate changed to ${after.respawnMinutes} minutes by ${actor}.`;
  return `⏱️ **${label}** updated by ${actor} — spawns <t:${Math.floor(after.respawnAt / 1000)}:R>.`;
}

function timerAuditAction(before, after) {
  if (before?.respawnAt != null && after.respawnAt == null) return "timer_reset";
  if (before && before.respawnMinutes !== after.respawnMinutes) return "respawn_estimate_updated";
  return "timer_updated";
}

async function postDiscordWebhook(env, sessionId, type, content, webhook) {
  try {
    const url = await decryptWebhookUrl(webhook.encrypted_url, webhook.iv, env);
    const response = await fetch(`${url}?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } })
    });
    if (!response.ok) {
      console.warn(JSON.stringify({ event: "discord_notification_failed", sessionId, type, status: response.status }));
      return false;
    }
    return true;
  } catch (error) {
    console.warn(JSON.stringify({ event: "discord_notification_failed", sessionId, type, errorType: error?.name || typeof error }));
    return false;
  }
}

async function sendDiscordMessage(env, sessionId, type, content) {
  const webhook = await env.DB.prepare(`SELECT encrypted_url, iv FROM session_discord_webhooks
    WHERE session_id = ?1`).bind(sessionId).first();
  return webhook ? postDiscordWebhook(env, sessionId, type, content, webhook) : false;
}

function spawnReminderMessage(record, threshold) {
  return `⚠️ **${discordText(timerLabel(record))}** spawns <t:${Math.floor(record.respawnAt / 1000)}:R> (${threshold}-minute warning).`;
}

async function sendSpawnNotifications(controller, env) {
  const now = controller.scheduledTime;
  const { results: due } = await env.DB.prepare(`
    SELECT webhook.session_id, timer.record_id, timer.payload
    FROM session_discord_webhooks webhook
    JOIN session_timers timer ON timer.session_id = webhook.session_id
    WHERE CAST(json_extract(timer.payload, '$.respawnAt') AS INTEGER) > ?1
      AND CAST(json_extract(timer.payload, '$.respawnAt') AS INTEGER) <= ?2
      AND json_extract(timer.payload, '$.kind') IN ('normal', 'elite')
  `).bind(now, now + TEN_MINUTES_MS).all();
  for (const row of due) {
    let record;
    try { record = validateStateUpdate(JSON.parse(row.payload)); } catch { continue; }
    const threshold = record.respawnAt - now <= ONE_MINUTE_MS ? 1 : 10;
    await env.DB.prepare(`
      INSERT OR IGNORE INTO discord_spawn_notifications
        (session_id, record_id, respawn_at, threshold_minutes)
      VALUES (?1, ?2, ?3, ?4)
    `).bind(row.session_id, row.record_id, record.respawnAt, threshold).run();
    if (threshold === 1) await env.DB.prepare(`DELETE FROM discord_spawn_notifications
      WHERE session_id=?1 AND record_id=?2 AND respawn_at=?3 AND threshold_minutes=10 AND sent_at IS NULL`)
      .bind(row.session_id, row.record_id, record.respawnAt).run();
  }

  const { results: pending } = await env.DB.prepare(`
    SELECT notification.session_id, notification.record_id, notification.respawn_at,
      notification.threshold_minutes, timer.payload, webhook.encrypted_url, webhook.iv
    FROM discord_spawn_notifications notification
    JOIN session_discord_webhooks webhook ON webhook.session_id = notification.session_id
    JOIN session_timers timer ON timer.session_id = notification.session_id AND timer.record_id = notification.record_id
    WHERE notification.sent_at IS NULL AND notification.respawn_at > ?1
      AND (notification.last_attempt_at IS NULL OR notification.last_attempt_at <= ?2)
    ORDER BY notification.respawn_at
  `).bind(now, now - ONE_MINUTE_MS).all();
  for (const row of pending) {
    let record;
    try { record = validateStateUpdate(JSON.parse(row.payload)); } catch { continue; }
    if (record.respawnAt !== row.respawn_at) continue;
    const claim = await env.DB.prepare(`UPDATE discord_spawn_notifications
      SET last_attempt_at=?5, attempt_count=attempt_count+1
      WHERE session_id=?1 AND record_id=?2 AND respawn_at=?3 AND threshold_minutes=?4 AND sent_at IS NULL
        AND (last_attempt_at IS NULL OR last_attempt_at <= ?6)`)
      .bind(row.session_id, row.record_id, row.respawn_at, row.threshold_minutes, now, now - ONE_MINUTE_MS).run();
    if (changeCount(claim) === 0) continue;
    if (await postDiscordWebhook(env, row.session_id, `spawn_${row.threshold_minutes}m`, spawnReminderMessage(record, row.threshold_minutes), row)) {
      await env.DB.prepare(`UPDATE discord_spawn_notifications SET sent_at=?5
        WHERE session_id=?1 AND record_id=?2 AND respawn_at=?3 AND threshold_minutes=?4 AND sent_at IS NULL`)
        .bind(row.session_id, row.record_id, row.respawn_at, row.threshold_minutes, now).run();
    }
  }
}

function parseDiscordWebhookUrl(value) {
  if (typeof value !== "string" || value.length > 400) throw new HttpError(400, "Invalid Discord webhook");
  let url;
  try { url = new URL(value); } catch { throw new HttpError(400, "Invalid Discord webhook"); }
  const match = DISCORD_WEBHOOK_PATH.exec(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "discord.com" || url.port || url.username || url.password || url.search || url.hash || !match) {
    throw new HttpError(400, "Invalid Discord webhook");
  }
  return { url: url.toString(), webhookId: match[1] };
}

const publicPin = () => Array.from({ length: 6 }, () => PUBLIC_PIN_ALPHABET[randomInt(PUBLIC_PIN_ALPHABET.length)]).join("");

async function authContext(request, env) {
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;
  return env.DB.prepare(`
    SELECT u.id AS user_id, u.username, u.global_name, u.avatar_hash, u.in_game_alias,
      b.id AS session_id, b.name AS session_name, b.owner_user_id, b.last_write_at,
      b.invite_expires_at, b.invite_generation, b.invite_code, b.access_mode,
      b.public_generation, b.public_link_code, b.public_pin, m.can_write
    FROM auth_sessions a
    JOIN discord_users u ON u.id = a.user_id
    LEFT JOIN session_members m ON m.user_id = u.id
    LEFT JOIN boss_sessions b ON b.id = m.session_id
    WHERE a.token_hash = ?1 AND a.expires_at > ?2
  `).bind(hashToken(token), Date.now()).first();
}

async function publicGuestContext(request, env) {
  const token = parseCookie(request, PUBLIC_SESSION_COOKIE);
  if (!token) return null;
  return env.DB.prepare(`
    SELECT g.id AS guest_id, g.display_name, g.can_write,
      b.id AS session_id, b.name AS session_name, b.owner_user_id, b.last_write_at,
      b.access_mode, b.public_generation
    FROM public_session_guests g
    JOIN boss_sessions b ON b.id = g.session_id
    WHERE g.token_hash = ?1 AND g.removed_at IS NULL AND b.access_mode = 'public'
  `).bind(hashToken(token)).first();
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

function requirePublicGuest(context) {
  if (!context?.session_id || !context.guest_id) throw new HttpError(401, "Unauthorized");
  return context;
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
const currentPublicWriter = `EXISTS (
  SELECT 1 FROM public_session_guests current_guest
  WHERE current_guest.session_id = ?1 AND current_guest.id = ?2 AND current_guest.can_write = 1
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
    RETURNING action, record_id, before_payload, after_payload
  `).bind(
    context.session_id, context.user_id, payload, String(update.id), now,
    meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

function publicStateAuditStatement(env, request, context, update, now) {
  const meta = operationMetadata(request, env);
  const payload = JSON.stringify(update);
  return env.DB.prepare(`
    INSERT INTO session_audit_log
      (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
    SELECT ?1, NULL, ?2,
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
    WHERE ${currentPublicWriter}
  `).bind(
    context.session_id, context.guest_id, payload, String(update.id), now,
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
    RETURNING action, record_id, before_payload, after_payload
  `).bind(
    context.session_id, context.user_id, now,
    meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

function publicNormalResetAuditStatement(env, request, context, now) {
  const meta = operationMetadata(request, env);
  return env.DB.prepare(`
    INSERT INTO session_audit_log
      (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
    SELECT ?1, NULL, ?2, 'normal_timers_reset', NULL,
      (SELECT json_group_array(json(payload)) FROM session_timers
        WHERE session_id = ?1 AND json_extract(payload, '$.kind') = 'normal'),
      (SELECT json_group_array(json(json_set(payload, '$.respawnAt', json('null')))) FROM session_timers
        WHERE session_id = ?1 AND json_extract(payload, '$.kind') = 'normal'),
      ?3, ?4, ?5, ?6, ?7, ?8
    WHERE ${currentPublicWriter}
  `).bind(
    context.session_id, context.guest_id, now,
    meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId
  );
}

const guardedTouchStatement = (env, sessionId, userId, now) => env.DB
  .prepare(`UPDATE boss_sessions SET last_write_at = ?3 WHERE id = ?1 AND ${currentWriter}`)
  .bind(sessionId, userId, now);
const publicGuardedTouchStatement = (env, sessionId, guestId, now) => env.DB
  .prepare(`UPDATE boss_sessions SET last_write_at = ?3 WHERE id = ?1 AND ${currentPublicWriter}`)
  .bind(sessionId, guestId, now);

function inviteUrl(env, code) {
  if (!code) return null;
  const url = new URL(env.APP_ORIGIN);
  url.searchParams.set("join", code);
  return url.toString();
}

function publicAccessUrl(env, code) {
  if (!code) return null;
  const url = new URL(env.APP_ORIGIN);
  url.searchParams.set("public", code);
  return url.toString();
}

function sessionBody(context, env) {
  const owner = isOwner(context);
  const currentInvite = owner && context.invite_code && context.invite_expires_at > Date.now()
    ? { inviteUrl: inviteUrl(env, context.invite_code) }
    : {};
  return {
    id: context.session_id,
    name: context.session_name,
    role: owner ? "owner" : context.can_write === 1 ? "writer" : "reader",
    canWrite: owner || context.can_write === 1,
    isOwner: owner,
    lastWriteAt: context.last_write_at,
    accessMode: context.access_mode || "private",
    ...(owner ? {
      inviteExpiresAt: context.invite_expires_at,
      inviteGeneration: context.invite_generation,
      publicGeneration: context.public_generation,
      ...(context.public_link_code && context.public_pin ? {
        publicAccessUrl: publicAccessUrl(env, context.public_link_code),
        publicAccessPin: context.public_pin
      } : {}),
      ...currentInvite
    } : {})
  };
}

function publicSessionBody(context) {
  const writer = context.can_write === 1;
  return {
    id: context.session_id,
    name: context.session_name,
    role: writer ? "writer" : "publicGuest",
    canWrite: writer,
    canSuggest: !writer,
    isOwner: false,
    lastWriteAt: context.last_write_at,
    accessMode: "public"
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
  return json({ user: publicUser(context), session: context.session_id ? sessionBody(context, env) : null });
}

async function updateMe(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  const alias = cleanAlias((await readJson(request)).inGameAlias);
  await env.DB.prepare("UPDATE discord_users SET in_game_alias = ?1, updated_at = ?2 WHERE id = ?3")
    .bind(alias, Date.now(), context.user_id).run();
  return json({ user: publicUser({ ...context, in_game_alias: alias }), session: context.session_id ? sessionBody(context, env) : null });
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
  const body = await readOptionalJson(request);
  const accessMode = body.accessMode === "public" ? "public" : "private";
  const now = Date.now();
  const sessionId = randomUUID();
  const requestedName = typeof body.name === "string" ? body.name.trim().slice(0, accessMode === "public" ? 16 : 120) : "";
  const name = requestedName || `${context.global_name || context.username}'s session`.slice(0, accessMode === "public" ? 16 : 120);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO boss_sessions (id, name, owner_user_id, invite_hash, created_at, last_write_at, access_mode) VALUES (?1, ?2, ?3, NULL, ?4, ?4, ?5)")
      .bind(sessionId, name, context.user_id, now, accessMode),
    env.DB.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES (?1, ?2, 1, ?3)")
      .bind(context.user_id, sessionId, now),
    auditStatement(env, request, context, sessionId, "session_created", null, null, { name, accessMode }, now)
  ]);
  return json({ id: sessionId, name, role: "owner", canWrite: true, isOwner: true, lastWriteAt: now, accessMode }, 201);
}

async function updateSession(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  if ((context.access_mode || "private") !== "public") throw new HttpError(409, "Session is private");
  const body = await readJson(request);
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 16) : "";
  if (!name) throw new HttpError(400, "Invalid session name");
  const now = Date.now();
  const result = await env.DB.prepare("UPDATE boss_sessions SET name = ?1, last_write_at = ?2 WHERE id = ?3 AND owner_user_id = ?4 RETURNING id, name, access_mode")
    .bind(name, now, context.session_id, context.user_id).first();
  if (!result) throw new HttpError(403, "Forbidden");
  return json({ id: result.id, name: result.name, accessMode: result.access_mode, lastWriteAt: now });
}

async function getDiscordIntegration(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOwner(context);
  const webhook = await env.DB.prepare(`SELECT webhook_name, channel_id FROM session_discord_webhooks
    WHERE session_id = ?1`).bind(context.session_id).first();
  return json(webhook ? { connected: true, webhookName: webhook.webhook_name, channelId: webhook.channel_id } : { connected: false });
}

async function connectDiscordIntegration(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  const { url, webhookId } = parseDiscordWebhookUrl((await readJson(request)).webhookUrl);
  let response;
  try { response = await fetch(url); } catch { throw new HttpError(400, "Invalid Discord webhook"); }
  if (!response.ok) throw new HttpError(400, "Invalid Discord webhook");
  let webhook;
  try { webhook = await response.json(); } catch { throw new HttpError(400, "Invalid Discord webhook"); }
  if (String(webhook?.id) !== webhookId || !/^\d{17,20}$/.test(String(webhook?.channel_id || ""))) throw new HttpError(400, "Invalid Discord webhook");
  const name = typeof webhook.name === "string" && webhook.name.trim() ? webhook.name.trim().slice(0, 80) : "Boss Tracker";
  const encrypted = await encryptWebhookUrl(url, env);
  const now = Date.now();
  await env.DB.prepare(`
    INSERT INTO session_discord_webhooks
      (session_id, webhook_id, webhook_name, channel_id, encrypted_url, iv, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
    ON CONFLICT(session_id) DO UPDATE SET webhook_id=excluded.webhook_id, webhook_name=excluded.webhook_name,
      channel_id=excluded.channel_id, encrypted_url=excluded.encrypted_url, iv=excluded.iv, updated_at=excluded.updated_at
  `).bind(context.session_id, webhookId, name, String(webhook.channel_id), encrypted.encryptedUrl, encrypted.iv, now).run();
  return json({ connected: true, webhookName: name, channelId: String(webhook.channel_id) });
}

async function disconnectDiscordIntegration(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM session_discord_webhooks WHERE session_id = ?1").bind(context.session_id),
    env.DB.prepare("DELETE FROM discord_spawn_notifications WHERE session_id = ?1").bind(context.session_id)
  ]);
  return json({ connected: false });
}

async function createPublicAccess(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  if ((context.access_mode || "private") !== "public") throw new HttpError(409, "Session is private");
  const raw = randomToken(16);
  const pin = publicPin();
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE boss_sessions
      SET public_link_hash = ?1, public_pin_hash = ?2, public_generation = public_generation + 1,
        last_write_at = ?3, public_link_code = ?4, public_pin = ?5
      WHERE id = ?6 AND owner_user_id = ?7 AND access_mode = 'public' RETURNING public_generation`)
      .bind(hashToken(raw), hashToken(pin), now, raw, pin, context.session_id, context.user_id),
    env.DB.prepare("DELETE FROM public_session_guests WHERE session_id = ?1 AND removed_at IS NOT NULL")
      .bind(context.session_id),
    auditStatement(env, request, context, context.session_id, "public_access_rotated", null, null, null, now)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  const url = new URL(env.APP_ORIGIN);
  url.searchParams.set("public", raw);
  return json({ url: url.toString(), pin, generation: batchRow(results[0])?.public_generation });
}

async function joinPublicSession(request, env) {
  requireOrigin(request);
  const body = await readJson(request);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code || code.length > 256) throw new HttpError(400, "Invalid public code");
  const displayName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 40) || null : null;
  const hashes = [hashToken(code), hashToken(code.toUpperCase())];
  const target = await env.DB.prepare(`
    SELECT id, name, owner_user_id, last_write_at, access_mode, public_generation
    FROM boss_sessions
    WHERE access_mode = 'public' AND (public_link_hash = ?1 OR public_pin_hash IN (?1, ?2))
  `).bind(hashes[0], hashes[1]).first();
  if (!target) throw new HttpError(404, "Public session not found");
  const existingToken = parseCookie(request, PUBLIC_SESSION_COOKIE);
  const existing = existingToken ? await env.DB.prepare(`
    SELECT g.id AS guest_id, g.display_name, g.can_write, g.removed_at,
      b.id AS session_id, b.name AS session_name, b.owner_user_id, b.last_write_at,
      b.access_mode, b.public_generation
    FROM public_session_guests g
    JOIN boss_sessions b ON b.id = g.session_id
    WHERE g.token_hash = ?1 AND b.access_mode = 'public'
  `).bind(hashToken(existingToken)).first() : null;
  if (existing?.session_id === target.id && existing.removed_at !== null) throw new HttpError(403, "Guest removed");
  if (existing?.session_id === target.id) {
    const now = Date.now();
    const nextName = displayName ?? existing.display_name;
    await env.DB.prepare("UPDATE public_session_guests SET display_name = ?1, last_seen_at = ?2 WHERE id = ?3 AND session_id = ?4")
      .bind(nextName, now, existing.guest_id, existing.session_id).run();
    return json({
      user: { id: existing.guest_id, displayName: nextName || "Guest" },
      session: publicSessionBody({ ...existing, display_name: nextName, last_write_at: target.last_write_at, session_name: target.name })
    });
  }
  const token = randomToken(32);
  const now = Date.now();
  const guestId = randomUUID();
  await env.DB.prepare(`
    INSERT INTO public_session_guests (id, session_id, token_hash, display_name, created_at, last_seen_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?5)
  `).bind(guestId, target.id, hashToken(token), displayName, now).run();
  return json({
    user: { id: guestId, displayName: displayName || "Guest" },
    session: publicSessionBody({ ...target, session_id: target.id, session_name: target.name, guest_id: guestId })
  }, 200, { "Set-Cookie": cookie(PUBLIC_SESSION_COOKIE, token, AUTH_TTL_MS / 1000) });
}

async function updatePublicGuest(request, env) {
  const context = requirePublicGuest(await publicGuestContext(request, env));
  requireOrigin(request);
  const body = await readJson(request);
  const displayName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 40) || "Guest" : "Guest";
  const now = Date.now();
  await env.DB.prepare("UPDATE public_session_guests SET display_name = ?1, last_seen_at = ?2 WHERE id = ?3 AND session_id = ?4")
    .bind(displayName, now, context.guest_id, context.session_id).run();
  return json({ user: { id: context.guest_id, displayName } });
}

async function getPublicSession(request, env) {
  const context = requirePublicGuest(await publicGuestContext(request, env));
  return json({
    user: { id: context.guest_id, displayName: context.display_name || "Guest" },
    session: publicSessionBody(context)
  });
}

async function leavePublicSession(request, env) {
  const context = requirePublicGuest(await publicGuestContext(request, env));
  requireOrigin(request);
  const now = Date.now();
  const meta = operationMetadata(request, env);
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, NULL, ?2, 'member_left', ?2, ?3, ?4, ?5, ?6, ?7, ?8
      WHERE EXISTS (SELECT 1 FROM public_session_guests WHERE session_id = ?1 AND id = ?2 AND removed_at IS NULL)
    `).bind(context.session_id, context.guest_id, now, meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare("UPDATE boss_sessions SET last_write_at = ?1 WHERE id = ?2")
      .bind(now, context.session_id),
    env.DB.prepare("DELETE FROM public_session_guests WHERE session_id = ?1 AND id = ?2 AND removed_at IS NULL")
      .bind(context.session_id, context.guest_id)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  return json({ left: true }, 200, { "Set-Cookie": clearCookie(PUBLIC_SESSION_COOKIE) });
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
      SET invite_hash = ?1, invite_expires_at = ?2, invite_generation = invite_generation + 1, last_write_at = ?3, invite_code = ?4
      WHERE id = ?5 AND owner_user_id = ?6 RETURNING invite_generation`)
      .bind(inviteHash, expiresAt, now, raw, context.session_id, context.user_id),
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
  if (context.session_id === target.id) return json(sessionBody(context, env));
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
  const members = await env.DB.prepare(`
    SELECT u.id AS user_id, u.username, u.global_name, u.avatar_hash, u.in_game_alias, m.can_write
    FROM session_members m JOIN discord_users u ON u.id = m.user_id
    WHERE m.session_id = ?1 ORDER BY m.joined_at
  `).bind(context.session_id).all();
  const guests = await env.DB.prepare(`
    SELECT id, display_name, can_write
    FROM public_session_guests
    WHERE session_id = ?1 AND removed_at IS NULL ORDER BY created_at
  `).bind(context.session_id).all();
  return json({ members: [
    ...members.results.map((row) => ({ ...publicUser(row), role: row.user_id === context.owner_user_id ? "owner" : row.can_write === 1 ? "writer" : "reader", canWrite: row.user_id === context.owner_user_id || row.can_write === 1 })),
    ...guests.results.map((row) => ({ id: row.id, displayName: row.display_name || "Guest", role: row.can_write === 1 ? "writer" : "reader", canWrite: row.can_write === 1, publicGuest: true }))
  ] });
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
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, NULL, ?4, ?3, json_object('canWrite', g.can_write = 1), ?5, ?6, ?7, ?8, ?9, ?10, ?11
      FROM public_session_guests g JOIN boss_sessions b ON b.id = g.session_id
      WHERE g.session_id = ?1 AND g.id = ?3 AND b.owner_user_id = ?2
    `).bind(context.session_id, context.user_id, userId,
      body.canWrite ? "member_write_granted" : "member_write_revoked", JSON.stringify({ canWrite: body.canWrite }), now,
      meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare(`
      UPDATE session_members SET can_write = ?1 WHERE session_id = ?2 AND user_id = ?3
        AND EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?2 AND owner_user_id = ?4 AND owner_user_id != ?3)
    `).bind(body.canWrite ? 1 : 0, context.session_id, userId, context.user_id),
    env.DB.prepare(`
      UPDATE public_session_guests SET can_write = ?1 WHERE session_id = ?2 AND id = ?3
        AND EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?2 AND owner_user_id = ?4)
    `).bind(body.canWrite ? 1 : 0, context.session_id, userId, context.user_id),
    env.DB.prepare(`
      UPDATE boss_sessions SET last_write_at = ?1 WHERE id = ?2 AND owner_user_id = ?3
        AND (EXISTS (SELECT 1 FROM session_members WHERE session_id = ?2 AND user_id = ?4)
          OR EXISTS (SELECT 1 FROM public_session_guests WHERE session_id = ?2 AND id = ?4))
    `).bind(now, context.session_id, context.user_id, userId),
    env.DB.prepare(`SELECT
      EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?2) AS authorized
    `).bind(context.session_id, context.user_id)
  ]);
  if (changeCount(results[0]) + changeCount(results[1]) === 0) {
    if (batchRow(results[5])?.authorized !== 1) throw new HttpError(403, "Forbidden");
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
      INSERT INTO session_audit_log
        (session_id, actor_user_id, legacy_actor_id, action, record_id, before_payload, after_payload, created_at, ip_hash, country, colo, user_agent, ray_id)
      SELECT ?1, ?2, NULL, 'member_removed', ?3, json_object('canWrite', g.can_write = 1), NULL, ?4, ?5, ?6, ?7, ?8, ?9
      FROM public_session_guests g JOIN boss_sessions b ON b.id = g.session_id
      WHERE g.session_id = ?1 AND g.id = ?3 AND b.owner_user_id = ?2
    `).bind(context.session_id, context.user_id, userId, now,
      meta.ipHash, meta.country, meta.colo, meta.userAgent, meta.rayId),
    env.DB.prepare(`
      UPDATE boss_sessions SET invite_hash = NULL, invite_expires_at = NULL, invite_code = NULL,
        invite_generation = invite_generation + 1, last_write_at = ?1
      WHERE id = ?2 AND owner_user_id = ?3
        AND (EXISTS (SELECT 1 FROM session_members WHERE session_id = ?2 AND user_id = ?4)
          OR EXISTS (SELECT 1 FROM public_session_guests WHERE session_id = ?2 AND id = ?4))
    `).bind(now, context.session_id, context.user_id, userId),
    env.DB.prepare(`
      DELETE FROM session_members WHERE session_id = ?1 AND user_id = ?2
        AND EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?3 AND owner_user_id != ?2)
    `).bind(context.session_id, userId, context.user_id),
    env.DB.prepare(`
      UPDATE public_session_guests SET removed_at = ?4, can_write = 0 WHERE session_id = ?1 AND id = ?2 AND removed_at IS NULL
        AND EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?3)
    `).bind(context.session_id, userId, context.user_id, now),
    env.DB.prepare("SELECT EXISTS (SELECT 1 FROM boss_sessions WHERE id = ?1 AND owner_user_id = ?2) AS authorized")
      .bind(context.session_id, context.user_id)
  ]);
  if (changeCount(results[0]) + changeCount(results[1]) === 0) {
    if (batchRow(results[5])?.authorized !== 1) throw new HttpError(403, "Forbidden");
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

async function getPublicState(request, env) {
  const context = requirePublicGuest(await publicGuestContext(request, env));
  const { results } = await env.DB.prepare(`
    SELECT payload FROM session_timers
    WHERE session_id = ?1 AND EXISTS (SELECT 1 FROM public_session_guests WHERE id = ?2 AND session_id = ?1)
  `).bind(context.session_id, context.guest_id).all();
  const now = Date.now();
  await env.DB.prepare("UPDATE public_session_guests SET last_seen_at = ?1 WHERE id = ?2").bind(now, context.guest_id).run();
  const records = results.map(({ payload }) => validateStateUpdate(JSON.parse(payload)));
  return json(Object.fromEntries(records.map((record) => [record.id, record])));
}

async function patchState(request, env, ctx, publicOnly = false) {
  const context = publicOnly
    ? requirePublicGuest(await publicGuestContext(request, env))
    : await authContext(request, env) || requirePublicGuest(await publicGuestContext(request, env));
  requireOrigin(request);
  if (context.guest_id ? context.can_write !== 1 : (requireMember(context), !canWrite(context))) throw new HttpError(403, "Forbidden");
  let update;
  try { update = validateStateUpdate(await readJson(request)); } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, error instanceof Error ? error.message : "Invalid data");
  }
  const now = Date.now();
  const results = context.guest_id ? await env.DB.batch([
    publicStateAuditStatement(env, request, context, update, now),
    env.DB.prepare(`
      INSERT INTO session_timers (session_id, record_id, payload, updated_at)
      SELECT ?1, ?3, ?4, ?5 WHERE ${currentPublicWriter}
      ON CONFLICT(session_id, record_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).bind(context.session_id, context.guest_id, String(update.id), JSON.stringify(update), now),
    publicGuardedTouchStatement(env, context.session_id, context.guest_id, now)
  ]) : await env.DB.batch([
    stateAuditStatement(env, request, context, update, now),
    env.DB.prepare(`
      INSERT INTO session_timers (session_id, record_id, payload, updated_at)
      SELECT ?1, ?3, ?4, ?5 WHERE ${currentWriter}
      ON CONFLICT(session_id, record_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).bind(context.session_id, context.user_id, String(update.id), JSON.stringify(update), now),
    guardedTouchStatement(env, context.session_id, context.user_id, now)
  ]);
  if (changeCount(results[0]) === 0) throw new HttpError(403, "Forbidden");
  const message = timerChangeMessage(batchRow(results[0]), context);
  if (message) ctx?.waitUntil(sendDiscordMessage(env, context.session_id, "timer_change", message));
  return json(update);
}

async function resetNormal(request, env, ctx, publicOnly = false) {
  const context = publicOnly
    ? requirePublicGuest(await publicGuestContext(request, env))
    : await authContext(request, env) || requirePublicGuest(await publicGuestContext(request, env));
  requireOrigin(request);
  if (context.guest_id ? context.can_write !== 1 : (requireMember(context), !canWrite(context))) throw new HttpError(403, "Forbidden");
  const now = Date.now();
  const results = context.guest_id ? await env.DB.batch([
    publicNormalResetAuditStatement(env, request, context, now),
    env.DB.prepare(`
      UPDATE session_timers SET payload = json_set(payload, '$.respawnAt', json('null')), updated_at = ?1
      WHERE session_id = ?2 AND json_extract(payload, '$.kind') = 'normal' AND ${currentPublicWriter}
    `).bind(now, context.session_id, context.guest_id),
    publicGuardedTouchStatement(env, context.session_id, context.guest_id, now)
  ]) : await env.DB.batch([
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
  const message = timerChangeMessage(batchRow(results[0]), context);
  if (message) ctx?.waitUntil(sendDiscordMessage(env, context.session_id, "timer_reset", message));
  return json({ reset: true });
}

function validateSuggestionBody(body) {
  if (!["kill_time", "next_spawn", "location"].includes(body.kind)) throw new HttpError(400, "Invalid suggestion");
  if (typeof body.recordId !== "string" || !body.recordId) throw new HttpError(400, "Invalid suggestion target");
  const timerRespawnAt = body.timerRespawnAt ?? null;
  if (timerRespawnAt !== null && !Number.isInteger(timerRespawnAt)) throw new HttpError(400, "Invalid suggestion timer");
  let payload;
  try { payload = validateStateUpdate(body.payload); } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : "Invalid suggestion payload");
  }
  if (body.kind === "next_spawn" && payload.kind !== "next-spawn") throw new HttpError(400, "Invalid suggestion payload");
  if (body.kind === "location" && payload.kind !== "elite") throw new HttpError(400, "Invalid suggestion payload");
  if (body.kind === "kill_time" && (payload.kind === "overlay" || payload.kind === "next-spawn")) throw new HttpError(400, "Invalid suggestion payload");
  if (String(payload.id) !== body.recordId && String(payload.bossId) !== body.recordId) throw new HttpError(400, "Invalid suggestion target");
  return { kind: body.kind, recordId: body.recordId, timerRespawnAt, payload };
}

async function createPublicSuggestion(request, env) {
  const context = requirePublicGuest(await publicGuestContext(request, env));
  requireOrigin(request);
  const suggestion = validateSuggestionBody(await readJson(request));
  const id = randomUUID();
  const now = Date.now();
  const result = await env.DB.prepare(`
    INSERT INTO session_suggestions
      (id, session_id, guest_id, kind, status, record_id, timer_respawn_at, payload, created_at)
    VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8)
    ON CONFLICT(session_id, guest_id, record_id, timer_respawn_at, kind, status)
    DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at
    RETURNING id
  `).bind(
    id, context.session_id, context.guest_id, suggestion.kind, suggestion.recordId,
    suggestion.timerRespawnAt, JSON.stringify(suggestion.payload), now
  ).first();
  return json({ id: result?.id || id, status: "pending" }, 201);
}

async function listSuggestions(request, env) {
  const context = requireAuth(await authContext(request, env));
  requireOwner(context);
  const { results } = await env.DB.prepare(`
    SELECT s.id, s.kind, s.status, s.record_id, s.timer_respawn_at, s.payload, s.created_at,
      g.display_name, u.id AS actor_user_id, u.username, u.global_name, u.avatar_hash, u.in_game_alias
    FROM session_suggestions s
    LEFT JOIN public_session_guests g ON g.id = s.guest_id
    LEFT JOIN discord_users u ON u.id = s.actor_user_id
    WHERE s.session_id = ?1 AND s.status = 'pending'
    ORDER BY s.created_at
  `).bind(context.session_id).all();
  return json({ items: results.map((row) => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    recordId: row.record_id,
    timerRespawnAt: row.timer_respawn_at,
    payload: JSON.parse(row.payload),
    createdAt: row.created_at,
    actor: row.actor_user_id ? publicUser(row) : { displayName: row.display_name || "Guest" }
  })) });
}

async function resolveSuggestion(request, env, id, action, ctx) {
  const context = requireAuth(await authContext(request, env));
  requireOrigin(request);
  requireOwner(context);
  const suggestion = await env.DB.prepare(`
    SELECT * FROM session_suggestions
    WHERE id = ?1 AND session_id = ?2
  `).bind(id, context.session_id).first();
  if (!suggestion) throw new HttpError(404, "Suggestion not found");
  if (suggestion.status !== "pending") throw new HttpError(409, "Suggestion already resolved");
  const now = Date.now();
  if (action === "reject") {
    await env.DB.prepare("UPDATE session_suggestions SET status = 'rejected', resolved_at = ?1, resolved_by_user_id = ?2 WHERE id = ?3 AND status = 'pending'")
      .bind(now, context.user_id, id).run();
    return json({ id, status: "rejected" });
  }

  const payload = validateStateUpdate(JSON.parse(suggestion.payload));
  const current = await env.DB.prepare("SELECT payload FROM session_timers WHERE session_id = ?1 AND record_id = ?2")
    .bind(context.session_id, suggestion.record_id).first();
  const currentPayload = current ? validateStateUpdate(JSON.parse(current.payload)) : null;
  if ((currentPayload?.respawnAt ?? null) !== (suggestion.timer_respawn_at ?? null)) throw new HttpError(409, "Suggestion is stale");
  if (suggestion.kind === "next_spawn" && (!currentPayload || payload.respawnAt !== currentPayload.respawnAt || currentPayload.respawnAt <= now)) throw new HttpError(409, "Suggestion is stale");

  const timerSuggestion = suggestion.kind === "kill_time";
  const auditAction = timerSuggestion ? timerAuditAction(currentPayload, payload) : null;
  await env.DB.batch([
    ...(timerSuggestion ? [auditStatement(env, request, context, context.session_id, auditAction, String(payload.id), currentPayload, payload, now)] : []),
    env.DB.prepare(`
      INSERT INTO session_timers (session_id, record_id, payload, updated_at)
      VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(session_id, record_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).bind(context.session_id, String(payload.id), JSON.stringify(payload), now),
    env.DB.prepare("UPDATE session_suggestions SET status = 'accepted', resolved_at = ?1, resolved_by_user_id = ?2 WHERE id = ?3 AND status = 'pending'")
      .bind(now, context.user_id, id),
    env.DB.prepare("UPDATE boss_sessions SET last_write_at = ?1 WHERE id = ?2 AND owner_user_id = ?3")
      .bind(now, context.session_id, context.user_id)
  ]);
  if (timerSuggestion) {
    const message = timerChangeMessage({ action: auditAction, after_payload: JSON.stringify(payload) }, context);
    if (message) ctx?.waitUntil(sendDiscordMessage(env, context.session_id, "timer_change", message));
  }
  return json({ id, status: "accepted", payload });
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

async function route(request, env, ctx) {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/auth/discord" && request.method === "GET") return startDiscord(request, env);
  if (pathname === "/api/auth/discord/callback" && request.method === "GET") return discordCallback(request, env);
  if (pathname === "/api/me" && request.method === "GET") return me(request, env);
  if (pathname === "/api/me" && request.method === "PATCH") return updateMe(request, env);
  if (pathname === "/api/auth" && request.method === "DELETE") return logout(request, env);
  if (pathname === "/api/sessions" && request.method === "POST") return createSession(request, env);
  if (pathname === "/api/session/invite" && request.method === "POST") return createInvite(request, env);
  if (pathname === "/api/session/public-access" && request.method === "POST") return createPublicAccess(request, env);
  if (pathname === "/api/session/discord" && request.method === "GET") return getDiscordIntegration(request, env);
  if (pathname === "/api/session/discord" && request.method === "PUT") return connectDiscordIntegration(request, env);
  if (pathname === "/api/session/discord" && request.method === "DELETE") return disconnectDiscordIntegration(request, env);
  if (pathname === "/api/session" && request.method === "PATCH") return updateSession(request, env);
  if (pathname === "/api/session/join" && request.method === "POST") return joinSession(request, env);
  if (pathname === "/api/public/session/join" && request.method === "POST") return joinPublicSession(request, env);
  if (pathname === "/api/public/session" && request.method === "GET") return getPublicSession(request, env);
  if (pathname === "/api/public/session" && request.method === "DELETE") return leavePublicSession(request, env);
  if (pathname === "/api/public/guest" && request.method === "PATCH") return updatePublicGuest(request, env);
  if (pathname === "/api/public/state" && request.method === "GET") return getPublicState(request, env);
  if (pathname === "/api/public/state" && request.method === "PATCH") return patchState(request, env, ctx, true);
  if (pathname === "/api/public/state/reset-normal" && request.method === "POST") return resetNormal(request, env, ctx, true);
  if (pathname === "/api/public/suggestions" && request.method === "POST") return createPublicSuggestion(request, env);
  if (pathname === "/api/session/suggestions" && request.method === "GET") return listSuggestions(request, env);
  const suggestion = pathname.match(/^\/api\/session\/suggestions\/([^/]+)\/(accept|reject)$/);
  if (suggestion && request.method === "POST") return resolveSuggestion(request, env, decodeURIComponent(suggestion[1]), suggestion[2], ctx);
  if (pathname === "/api/session/members" && request.method === "GET") return listMembers(request, env);
  const member = pathname.match(/^\/api\/session\/members\/([^/]+)$/);
  if (member && request.method === "PATCH") return updateMember(request, env, decodeURIComponent(member[1]));
  if (member && request.method === "DELETE") return removeMember(request, env, decodeURIComponent(member[1]));
  if (pathname === "/api/session/membership" && request.method === "DELETE") return leaveSession(request, env);
  if (pathname === "/api/session" && request.method === "DELETE") return deleteSession(request, env);
  if (pathname === "/api/state" && request.method === "GET") return getState(request, env);
  if (pathname === "/api/state" && request.method === "PATCH") return patchState(request, env, ctx);
  if (pathname === "/api/state/reset-normal" && request.method === "POST") return resetNormal(request, env, ctx);
  if (pathname === "/api/audit" && request.method === "GET") return getAudit(request, env);
  if (pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    try {
      const rateLimited = await enforceApiRateLimit(request, env);
      if (rateLimited) return withSecurityHeaders(rateLimited);
      return withSecurityHeaders(await route(request, env, ctx));
    } catch (error) {
      if (error instanceof HttpError) return withSecurityHeaders(json({ error: error.message, ...error.details }, error.status));
      if (EXPECTED_UNIQUE_CONFLICT.test(error instanceof Error ? error.message : "")) return withSecurityHeaders(json({ error: "Conflict" }, 409));
      const path = new URL(request.url).pathname;
      console.error(JSON.stringify({ event: "worker_error", method: request.method, path, errorType: error?.name || typeof error }));
      return withSecurityHeaders(json({ error: "Internal server error" }, 500));
    }
  },

  async scheduled(controller, env) {
    if (controller.cron === "* * * * *") return sendSpawnNotifications(controller, env);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM boss_sessions WHERE last_write_at < ?1").bind(controller.scheduledTime - FIVE_DAYS_MS),
      env.DB.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?1").bind(controller.scheduledTime),
      env.DB.prepare("UPDATE boss_sessions SET invite_hash=NULL, invite_expires_at=NULL, invite_code=NULL WHERE invite_expires_at <= ?1").bind(controller.scheduledTime),
      env.DB.prepare("DELETE FROM discord_spawn_notifications WHERE sent_at < ?1 OR respawn_at <= ?2")
        .bind(controller.scheduledTime - SEVEN_DAYS_MS, controller.scheduledTime - ONE_MINUTE_MS)
    ]);
  }
};
