import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";
import worker from "./cloudflare/worker.js";
import { SESSION_COOKIE, hashToken } from "./cloudflare/auth-utils.js";

const origin = "https://tracker.example";
const files = ["0001_create_timers.sql", "0002_create_audit_log.sql", "0003_discord_sessions.sql", "0004_user_alias.sql", "0005_invite_expiry.sql", "0006_public_sessions.sql", "0007_location_suggestions.sql", "0008_public_guest_permissions.sql", "0009_public_guest_removed_at.sql", "0010_invite_code.sql", "0011_public_access_codes.sql", "0012_discord_notifications.sql"];

async function harness(t) {
  const mf = new Miniflare({
    scriptPath: resolve("cloudflare/worker.js"),
    modules: true,
    modulesRoot: resolve("."),
    modulesRules: [{ type: "ESModule", include: ["**/*.js"], fallthrough: true }],
    compatibilityDate: "2026-07-11",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"]
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  for (const file of files) {
    const migration = await readFile(new URL(`./migrations/${file}`, import.meta.url), "utf8");
    for (const statement of migration.split(";").map((sql) => sql.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
  return db;
}

const env = (DB) => ({
  DB,
  ASSETS: { fetch: () => new Response("asset") },
  APP_ORIGIN: origin,
  DISCORD_CLIENT_ID: "client",
  DISCORD_CLIENT_SECRET: "provider-secret",
  DISCORD_WEBHOOK_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "session-secret"
});

const apiRequest = (path, token, options = {}) => new Request(`${origin}${path}`, {
  method: options.method || "GET",
  headers: {
    Cookie: `${SESSION_COOKIE}=${token}`,
    ...(options.method && options.method !== "GET" ? { Origin: origin } : {}),
    ...(options.body === undefined ? {} : { "Content-Type": "application/json" })
  },
  body: options.body === undefined ? undefined : JSON.stringify(options.body)
});

const publicRequest = (path, token, options = {}) => new Request(`${origin}${path}`, {
  method: options.method || "GET",
  headers: {
    ...(token ? { Cookie: `tl_public_boss_session=${token}` } : {}),
    ...(options.method && options.method !== "GET" ? { Origin: origin } : {}),
    ...(options.body === undefined ? {} : { "Content-Type": "application/json" })
  },
  body: options.body === undefined ? undefined : JSON.stringify(options.body)
});

async function user(db, id, token = `token-${id}`) {
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO discord_users (id, username, updated_at) VALUES (?1, ?2, ?3)").bind(id, `user-${id}`, now),
    db.prepare("INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(hashToken(token), id, now, now + 60_000)
  ]);
  return token;
}

async function session(db, { id = "s1", owner = "100", invite = null, inviteExpires = Date.now() + 60_000, lastWrite = 1_000 } = {}) {
  await db.batch([
    db.prepare("INSERT INTO boss_sessions (id, name, owner_user_id, invite_hash, created_at, last_write_at, invite_expires_at) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)")
      .bind(id, id, owner, invite && hashToken(invite), lastWrite, invite ? inviteExpires : null),
    db.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES (?1, ?2, 1, 1)").bind(owner, id)
  ]);
}

const scalar = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).first()).value;

function raceDb(db, beforeBatch) {
  let pending = true;
  return {
    prepare: (sql) => db.prepare(sql),
    async batch(statements) {
      if (pending) {
        pending = false;
        await beforeBatch(db);
      }
      return db.batch(statements);
    }
  };
}

function raceReadDb(db, sqlPart, beforeAll) {
  let pending = true;
  return {
    prepare(sql) {
      let statement = db.prepare(sql);
      return {
        bind(...args) { statement = statement.bind(...args); return this; },
        first: (...args) => statement.first(...args),
        run: (...args) => statement.run(...args),
        async all(...args) {
          if (pending && sql.includes(sqlPart)) {
            pending = false;
            await beforeAll(db);
          }
          return statement.all(...args);
        }
      };
    },
    batch: (statements) => db.batch(statements)
  };
}

test("real D1 enforces one membership, cascades, and rolls back a failed batch", async (t) => {
  const db = await harness(t);
  await user(db, "100");
  await user(db, "200");
  await session(db);
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES ('200', 's1', 0, 1)"),
    db.prepare("INSERT INTO session_audit_log (session_id, action, created_at, ip_hash, country, colo, user_agent, ray_id) VALUES ('missing', 'x', 1, 'x', 'x', 'x', 'x', 'x')")
  ]));
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_members WHERE user_id='200'"), 0);

  await db.prepare("INSERT INTO boss_sessions (id, name, owner_user_id, created_at, last_write_at) VALUES ('s2', 's2', '200', 1, 1)").run();
  await db.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES ('200', 's1', 0, 1)").run();
  await assert.rejects(db.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES ('200', 's2', 0, 1)").run());
  await db.prepare("DELETE FROM boss_sessions WHERE id='s1'").run();
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_members WHERE session_id='s1'"), 0);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM discord_users"), 2);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM auth_sessions"), 2);
});

test("D1 stores Discord webhook credentials encrypted and cascades them with the session", async (t) => {
  const db = await harness(t);
  const token = await user(db, "100");
  await session(db);
  const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/secret-token";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ id: "123456789012345678", name: "Boss Tracker", channel_id: "987654321098765432" });
  try {
    const response = await worker.fetch(apiRequest("/api/session/discord", token, { method: "PUT", body: { webhookUrl } }), env(db));
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const stored = await db.prepare("SELECT * FROM session_discord_webhooks WHERE session_id='s1'").first();
  assert.equal(stored.webhook_id, "123456789012345678");
  assert.equal(stored.encrypted_url.includes("secret-token"), false);
  assert.equal(stored.iv.includes("secret-token"), false);
  await db.prepare("DELETE FROM boss_sessions WHERE id='s1'").run();
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_discord_webhooks"), 0);
});

test("invites expire after 24 hours and rotation invalidates the previous code", async (t) => {
  const db = await harness(t);
  const ownerToken = await user(db, "100");
  const memberToken = await user(db, "200");
  await session(db);

  let response = await worker.fetch(apiRequest("/api/session/invite", ownerToken, { method: "POST" }), env(db));
  const first = await response.json();
  assert.equal(first.generation, 1);
  assert.ok(first.expiresAt > Date.now() + 23 * 60 * 60 * 1000);
  response = await worker.fetch(apiRequest("/api/session/invite", ownerToken, { method: "POST" }), env(db));
  const second = await response.json();
  assert.equal(second.generation, 2);
  assert.equal((await worker.fetch(apiRequest("/api/session/join", memberToken, { method: "POST", body: { code: new URL(first.url).searchParams.get("join") } }), env(db))).status, 404);
  assert.equal((await worker.fetch(apiRequest("/api/session/join", memberToken, { method: "POST", body: { code: new URL(second.url).searchParams.get("join") } }), env(db))).status, 200);
});

test("invites overwrite current Discord sessions", async (t) => {
  const db = await harness(t);
  const ownerToken = await user(db, "100");
  const memberToken = await user(db, "200");
  await user(db, "300");
  await session(db);
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',0,1)").run();
  await session(db, { id: "s2", owner: "300", invite: "target" });

  let response = await worker.fetch(apiRequest("/api/session/join", memberToken, { method: "POST", body: { code: "target" } }), env(db));
  assert.equal(response.status, 200);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_members WHERE user_id='200' AND session_id='s2'"), 1);
  assert.equal((await worker.fetch(apiRequest("/api/session/join", memberToken, { method: "POST", body: { code: "target" } }), env(db))).status, 200);

  response = await worker.fetch(apiRequest("/api/session/join", ownerToken, { method: "POST", body: { code: "target" } }), env(db));
  assert.equal(response.status, 200);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_members WHERE user_id='100' AND session_id='s2'"), 1);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM boss_sessions WHERE id='s1'"), 0);
});

test("session members are visible after joining another session", async (t) => {
  const db = await harness(t);
  await user(db, "100");
  const memberToken = await user(db, "200");
  await user(db, "300");
  await session(db);
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',1,1)").run();
  await session(db, { id: "s2", owner: "300", invite: "target" });

  let response = await worker.fetch(apiRequest("/api/session/join", memberToken, { method: "POST", body: { code: "target" } }), env(db));
  assert.equal(response.status, 200);

  response = await worker.fetch(apiRequest("/api/session/members", memberToken), env(db));
  assert.equal(response.status, 200);
  const { members } = await response.json();
  assert.equal(members.length, 2);
  assert.equal(members.some(({ id, role }) => id === "300" && role === "owner"), true);
  assert.equal(members.some(({ id, role }) => id === "200" && role === "reader"), true);
});

test("public guests can read and suggest while owner resolves suggestions", async (t) => {
  const db = await harness(t);
  const ownerToken = await user(db, "100");
  let response = await worker.fetch(apiRequest("/api/sessions", ownerToken, { method: "POST", body: { accessMode: "public" } }), env(db));
  assert.equal(response.status, 201);
  assert.equal((await response.json()).accessMode, "public");
  response = await worker.fetch(apiRequest("/api/session", ownerToken, { method: "PATCH", body: { name: "ServerCommunityLong" } }), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).name, "ServerCommunityL");
  response = await worker.fetch(apiRequest("/api/session", ownerToken, { method: "PATCH", body: { name: "" } }), env(db));
  assert.equal(response.status, 400);
  response = await worker.fetch(apiRequest("/api/session/public-access", ownerToken, { method: "POST" }), env(db));
  assert.equal(response.status, 200);
  const access = await response.json();
  assert.equal(access.generation, 1);
  assert.match(access.pin, /^[A-Z0-9]{6}$/);
  const code = new URL(access.url).searchParams.get("public");
  const storedAccess = await db.prepare("SELECT public_link_code, public_pin FROM boss_sessions").first();
  assert.deepEqual(storedAccess, { public_link_code: code, public_pin: access.pin });
  response = await worker.fetch(apiRequest("/api/me", ownerToken), env(db));
  const ownerSession = (await response.json()).session;
  assert.equal(ownerSession.publicAccessUrl, access.url);
  assert.equal(ownerSession.publicAccessPin, access.pin);

  response = await worker.fetch(publicRequest("/api/public/session/join", null, { method: "POST", body: { code, displayName: "Scout" } }), env(db));
  assert.equal(response.status, 200);
  const cookie = /tl_public_boss_session=([^;]+)/.exec(response.headers.get("set-cookie"))?.[1];
  assert.ok(cookie);
  assert.match(response.headers.get("set-cookie"), /HttpOnly/i);
  const joined = await response.json();
  assert.equal(joined.session.role, "publicGuest");
  response = await worker.fetch(publicRequest("/api/public/session/join", cookie, { method: "POST", body: { code, displayName: "Scout" } }), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.id, joined.user.id);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM public_session_guests"), 1);
  response = await worker.fetch(publicRequest("/api/public/guest", cookie, { method: "PATCH", body: { displayName: "Scout Two" } }), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.displayName, "Scout Two");

  const currentRespawn = Date.now() + 60_000;
  const suggestedRespawn = currentRespawn + 60_000;
  await db.prepare("INSERT INTO session_timers (session_id,record_id,payload,updated_at) VALUES ((SELECT id FROM boss_sessions),'1',?1,1)")
    .bind(JSON.stringify({ id: 1, kind: "normal", respawnAt: currentRespawn, respawnMinutes: 150 })).run();
  response = await worker.fetch(publicRequest("/api/public/state", cookie), env(db));
  assert.deepEqual(await response.json(), { 1: { id: 1, kind: "normal", respawnAt: currentRespawn, respawnMinutes: 150 } });
  response = await worker.fetch(publicRequest("/api/state", cookie, { method: "PATCH", body: { id: 1, respawnAt: 1 } }), env(db));
  assert.equal(response.status, 403);
  response = await worker.fetch(apiRequest(`/api/session/members/${joined.user.id}`, ownerToken, { method: "PATCH", body: { canWrite: true } }), env(db));
  assert.equal(response.status, 200);
  response = await worker.fetch(publicRequest("/api/state", cookie, {
    method: "PATCH",
    body: { id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: currentRespawn, points: [{ x: 10, y: 20 }] }
  }), env(db));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse((await db.prepare("SELECT payload FROM session_timers WHERE record_id='next:1'").first()).payload).points.length, 1);
  response = await worker.fetch(new Request(`${origin}/api/public/state`, {
    method: "PATCH",
    headers: {
      Cookie: `${SESSION_COOKIE}=${ownerToken}; tl_public_boss_session=${cookie}`,
      Origin: origin,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ id: 1, kind: "normal", respawnAt: currentRespawn, respawnMinutes: 150 })
  }), env(db));
  assert.equal(response.status, 200);

  response = await worker.fetch(publicRequest("/api/public/suggestions", cookie, {
    method: "POST",
    body: { kind: "kill_time", recordId: "1", timerRespawnAt: currentRespawn, payload: { id: 1, kind: "normal", respawnAt: suggestedRespawn, respawnMinutes: 150, estimated: true } }
  }), env(db));
  assert.equal(response.status, 201);
  const suggestion = await response.json();
  response = await worker.fetch(apiRequest("/api/session/suggestions", ownerToken), env(db));
  const listedSuggestions = await response.json();
  assert.equal(listedSuggestions.items.length, 1);
  assert.equal(listedSuggestions.items[0].actor.displayName, "Scout Two");
  response = await worker.fetch(apiRequest(`/api/session/suggestions/${suggestion.id}/accept`, ownerToken, { method: "POST" }), env(db));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse((await db.prepare("SELECT payload FROM session_timers WHERE record_id='1'").first()).payload).respawnAt, suggestedRespawn);

  response = await worker.fetch(publicRequest("/api/public/suggestions", cookie, {
    method: "POST",
    body: { kind: "next_spawn", recordId: "1", timerRespawnAt: suggestedRespawn, payload: { id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: suggestedRespawn, points: [{ x: 10, y: 20 }] } }
  }), env(db));
  assert.equal(response.status, 201);
  const nextSuggestion = await response.json();
  response = await worker.fetch(apiRequest(`/api/session/suggestions/${nextSuggestion.id}/accept`, ownerToken, { method: "POST" }), env(db));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse((await db.prepare("SELECT payload FROM session_timers WHERE record_id='next:1'").first()).payload).points.length, 1);

  await db.prepare("INSERT INTO session_timers (session_id,record_id,payload,updated_at) VALUES ((SELECT id FROM boss_sessions),'elite:laslan',?1,1)")
    .bind(JSON.stringify({ id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: suggestedRespawn, respawnMinutes: 240, lastLocationId: 1 })).run();
  response = await worker.fetch(publicRequest("/api/public/suggestions", cookie, {
    method: "POST",
    body: { kind: "location", recordId: "elite:laslan", timerRespawnAt: suggestedRespawn, payload: { id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: suggestedRespawn, respawnMinutes: 240, lastLocationId: 2 } }
  }), env(db));
  assert.equal(response.status, 201);
  const locationSuggestion = await response.json();
  response = await worker.fetch(apiRequest(`/api/session/suggestions/${locationSuggestion.id}/accept`, ownerToken, { method: "POST" }), env(db));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse((await db.prepare("SELECT payload FROM session_timers WHERE record_id='elite:laslan'").first()).payload).lastLocationId, 2);

  response = await worker.fetch(publicRequest("/api/public/suggestions", cookie, {
    method: "POST",
    body: { kind: "kill_time", recordId: "101", timerRespawnAt: null, payload: { id: 101, kind: "normal", respawnAt: suggestedRespawn, respawnMinutes: 240 } }
  }), env(db));
  assert.equal(response.status, 201);
  const dungeonSuggestion = await response.json();
  response = await worker.fetch(apiRequest(`/api/session/suggestions/${dungeonSuggestion.id}/accept`, ownerToken, { method: "POST" }), env(db));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse((await db.prepare("SELECT payload FROM session_timers WHERE record_id='101'").first()).payload).respawnAt, suggestedRespawn);

  response = await worker.fetch(apiRequest(`/api/session/members/${joined.user.id}`, ownerToken, { method: "DELETE" }), env(db));
  assert.equal(response.status, 200);
  response = await worker.fetch(apiRequest("/api/session/members", ownerToken), env(db));
  assert.equal((await response.json()).members.some(({ id }) => id === joined.user.id), false);
  response = await worker.fetch(publicRequest("/api/public/state", cookie), env(db));
  assert.equal(response.status, 401);
  response = await worker.fetch(publicRequest("/api/public/session/join", cookie, { method: "POST", body: { code, displayName: "Scout" } }), env(db));
  assert.equal(response.status, 403);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM public_session_guests WHERE removed_at IS NOT NULL"), 1);

  response = await worker.fetch(apiRequest("/api/session/public-access", ownerToken, { method: "POST" }), env(db));
  const rotatedCode = new URL((await response.json()).url).searchParams.get("public");
  response = await worker.fetch(publicRequest("/api/public/session/join", cookie, { method: "POST", body: { code: rotatedCode, displayName: "Scout" } }), env(db));
  assert.equal(response.status, 200);
  assert.notEqual((await response.json()).user.id, joined.user.id);
});

test("a stale writer cannot mutate or audit after demotion", async (t) => {
  const db = await harness(t);
  await user(db, "100");
  const token = await user(db, "200");
  await session(db);
  await db.prepare("INSERT INTO session_members (user_id, session_id, can_write, joined_at) VALUES ('200', 's1', 1, 1)").run();
  const invalid = await worker.fetch(apiRequest("/api/state", token, { method: "PATCH", body: { id: 1, respawnAt: 1e308 } }), env(db));
  assert.equal(invalid.status, 400);
  const guarded = raceDb(db, (real) => real.prepare("UPDATE session_members SET can_write=0 WHERE user_id='200'").run());
  const response = await worker.fetch(apiRequest("/api/state", token, { method: "PATCH", body: { id: 1, respawnAt: 10 } }), env(guarded));
  assert.equal(response.status, 403);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_timers"), 0);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_audit_log"), 0);
  assert.equal(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='s1'"), 1_000);
});

test("a revoked invite cannot join from a stale lookup", async (t) => {
  const db = await harness(t);
  await user(db, "100");
  const token = await user(db, "200");
  await session(db, { invite: "invite" });
  const guarded = raceDb(db, (real) => real.prepare("UPDATE boss_sessions SET invite_hash=NULL WHERE id='s1'").run());
  const response = await worker.fetch(apiRequest("/api/session/join", token, { method: "POST", body: { code: "invite" } }), env(guarded));
  assert.equal(response.status, 404);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_members WHERE user_id='200'"), 0);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_audit_log"), 0);
  assert.equal(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='s1'"), 1_000);
});

test("revoked membership cannot read stale state or audit data", async (t) => {
  const db = await harness(t);
  await user(db, "100");
  const token = await user(db, "200");
  await session(db);
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',0,1)").run();
  await db.prepare("INSERT INTO session_timers (session_id,record_id,payload,updated_at) VALUES ('s1','1',?1,1)")
    .bind(JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 })).run();
  await db.prepare("INSERT INTO session_audit_log (session_id,actor_user_id,action,created_at,ip_hash,country,colo,user_agent,ray_id) VALUES ('s1','100','timer_updated',1,'x','ES','MAD','agent','ray')").run();

  let guarded = raceReadDb(db, "FROM session_timers", (real) => real.prepare("DELETE FROM session_members WHERE user_id='200'").run());
  let response = await worker.fetch(apiRequest("/api/state", token), env(guarded));
  assert.deepEqual(await response.json(), {});

  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',0,1)").run();
  guarded = raceReadDb(db, "FROM session_audit_log", (real) => real.prepare("DELETE FROM session_members WHERE user_id='200'").run());
  response = await worker.fetch(apiRequest("/api/audit", token), env(guarded));
  assert.deepEqual(await response.json(), { items: [], nextCursor: null });
});

test("a losing concurrent switch leaves no stale audit or activity writes", async (t) => {
  const db = await harness(t);
  await user(db, "100");
  const token = await user(db, "200");
  await user(db, "300");
  await session(db, { lastWrite: 1_000 });
  await session(db, { id: "s2", owner: "300", invite: "target", lastWrite: 2_000 });
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',0,1)").run();

  const guarded = raceDb(db, (real) => real.prepare("UPDATE session_members SET session_id='s2' WHERE user_id='200'").run());
  const response = await worker.fetch(apiRequest("/api/session/join", token, { method: "POST", body: { code: "target" } }), env(guarded));
  assert.equal(response.status, 404);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_audit_log"), 0);
  assert.equal(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='s1'"), 1_000);
  assert.equal(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='s2'"), 2_000);
});

test("legacy claim endpoint is removed", async (t) => {
  const db = await harness(t);
  const token = await user(db, "100");
  const response = await worker.fetch(apiRequest("/api/session/claim-legacy", token, { method: "POST" }), env(db));
  assert.equal(response.status, 404);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM boss_sessions"), 0);
});

test("users can edit their own in-game alias", async (t) => {
  const db = await harness(t);
  const token = await user(db, "100");
  let response = await worker.fetch(apiRequest("/api/me", token, { method: "PATCH", body: { inGameAlias: "Muraji" } }), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.inGameAlias, "Muraji");
  assert.equal(await scalar(db, "SELECT in_game_alias AS value FROM discord_users WHERE id='100'"), "Muraji");

  response = await worker.fetch(apiRequest("/api/me", token, { method: "PATCH", body: { inGameAlias: "x".repeat(41) } }), env(db));
  assert.equal(response.status, 400);
  assert.equal(await scalar(db, "SELECT in_game_alias AS value FROM discord_users WHERE id='100'"), "Muraji");
});

test("real audit is session-isolated, paginated, and excludes operational metadata", async (t) => {
  const db = await harness(t);
  const token = await user(db, "100");
  await user(db, "200");
  await session(db);
  await db.prepare("INSERT INTO boss_sessions (id,name,owner_user_id,created_at,last_write_at) VALUES ('s2','s2','200',1,1)").run();
  for (const [sessionId, createdAt] of [["s1", 1], ["s1", 2], ["s2", 3]]) {
    await db.prepare("INSERT INTO session_audit_log (session_id,actor_user_id,action,created_at,ip_hash,country,colo,user_agent,ray_id) VALUES (?1,'100','timer_updated',?2,'secret','ES','MAD','agent','ray')").bind(sessionId, createdAt).run();
  }
  const response = await worker.fetch(apiRequest("/api/audit?limit=1", token), env(db));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].timestamp, 2);
  assert.ok(body.nextCursor);
  assert.equal(JSON.stringify(body).includes("secret"), false);
  assert.equal(JSON.stringify(body).includes("agent"), false);
  const next = await worker.fetch(apiRequest(`/api/audit?cursor=${body.nextCursor}&limit=1`, token), env(db));
  assert.equal((await next.json()).items[0].timestamp, 1);
});

test("owner invitation and member writes recheck ownership in their batch", async (t) => {
  const db = await harness(t);
  const token = await user(db, "100");
  await user(db, "200");
  await session(db);
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',0,1)").run();
  let response = await worker.fetch(apiRequest("/api/session/members/200", token, { method: "PATCH", body: { canWrite: true } }), env(db));
  assert.equal(response.status, 200);
  assert.equal(await scalar(db, "SELECT can_write AS value FROM session_members WHERE user_id='200'"), 1);
  response = await worker.fetch(apiRequest("/api/session/members/missing", token, { method: "PATCH", body: { canWrite: true } }), env(db));
  assert.equal(response.status, 404);
  response = await worker.fetch(apiRequest("/api/session/invite", token, { method: "POST" }), env(db));
  assert.equal(response.status, 200);
  response = await worker.fetch(apiRequest("/api/session/members/200", token, { method: "DELETE" }), env(db));
  assert.equal(response.status, 200);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_members WHERE user_id='200'"), 0);
  assert.equal((await db.prepare("SELECT invite_hash FROM boss_sessions WHERE id='s1'").first()).invite_hash, null);
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s1',0,1)").run();

  const stale = raceDb(db, (real) => real.prepare("DELETE FROM boss_sessions WHERE id='s1'").run());
  response = await worker.fetch(apiRequest("/api/session/invite", token, { method: "POST" }), env(stale));
  assert.equal(response.status, 403);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_audit_log"), 0);

  await session(db, { id: "s2" });
  await db.prepare("INSERT INTO session_members (user_id,session_id,can_write,joined_at) VALUES ('200','s2',0,1)").run();
  const staleMember = raceDb(db, (real) => real.prepare("DELETE FROM boss_sessions WHERE id='s2'").run());
  response = await worker.fetch(apiRequest("/api/session/members/200", token, { method: "PATCH", body: { canWrite: true } }), env(staleMember));
  assert.equal(response.status, 403);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_audit_log"), 0);
});

test("a failed reset audit rolls back timer and activity changes", async (t) => {
  const db = await harness(t);
  const token = await user(db, "100");
  await session(db);
  await db.prepare("INSERT INTO session_timers (session_id,record_id,payload,updated_at) VALUES ('s1','1','{\"id\":1,\"kind\":\"normal\",\"respawnAt\":10}',1)").run();
  await db.prepare("CREATE TRIGGER fail_audit BEFORE INSERT ON session_audit_log BEGIN SELECT RAISE(ABORT, 'audit failed'); END").run();
  const originalError = console.error;
  console.error = () => {};
  let response;
  try {
    response = await worker.fetch(apiRequest("/api/state/reset-normal", token, { method: "POST" }), env(db));
  } finally {
    console.error = originalError;
  }
  assert.equal(response.status, 500);
  assert.equal(JSON.parse((await db.prepare("SELECT payload FROM session_timers WHERE session_id='s1'").first()).payload).respawnAt, 10);
  assert.equal(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='s1'"), 1_000);
});

test("expiry is strict, cascades session data, keeps auth users, reads do not touch, and writes do", async (t) => {
  const db = await harness(t);
  const scheduledTime = Date.now();
  const threshold = scheduledTime - 5 * 24 * 60 * 60 * 1000;
  const tokens = {};
  for (const [id, sessionId, lastWrite] of [["100", "old", threshold - 1], ["200", "equal", threshold], ["300", "new", threshold + 1]]) {
    tokens[id] = await user(db, id);
    await db.prepare("UPDATE auth_sessions SET expires_at=?1 WHERE user_id=?2").bind(scheduledTime + 60_000, id).run();
    await session(db, { id: sessionId, owner: id, lastWrite });
    await db.prepare("INSERT INTO session_timers (session_id,record_id,payload,updated_at) VALUES (?1,'1','{\"id\":1,\"respawnAt\":null}',1)").bind(sessionId).run();
  }
  await worker.scheduled({ scheduledTime }, env(db));
  assert.deepEqual((await db.prepare("SELECT id FROM boss_sessions ORDER BY id").all()).results.map(({ id }) => id), ["equal", "new"]);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM session_timers WHERE session_id='old'"), 0);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM discord_users"), 3);
  assert.equal(await scalar(db, "SELECT count(*) AS value FROM auth_sessions"), 3);
  await worker.fetch(apiRequest("/api/state", tokens["200"]), env(db));
  assert.equal(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='equal'"), threshold);
  const write = await worker.fetch(apiRequest("/api/state", tokens["200"], { method: "PATCH", body: { id: 1, respawnAt: 10 } }), env(db));
  assert.equal(write.status, 200);
  assert.ok(await scalar(db, "SELECT last_write_at AS value FROM boss_sessions WHERE id='equal'") > threshold);
});
