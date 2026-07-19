import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "./cloudflare/worker.js";
import { AUTH_TTL_MS, SESSION_COOKIE, STATE_COOKIE, hashToken } from "./cloudflare/auth-utils.js";

function fakeDb({ auth = null, first = {}, all = {}, batchError = null, batchChanges = 1, batchRows = {} } = {}) {
  const history = [];
  const lookup = (values, sql, args) => {
    const entry = Object.entries(values).find(([part]) => sql.includes(part));
    const value = entry?.[1];
    return typeof value === "function" ? value(args) : value;
  };
  const DB = {
    history,
    prepare(sql) {
      const statement = {
        sql,
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          history.push({ kind: "first", sql, args: this.args });
          return sql.includes("FROM auth_sessions a") ? auth : lookup(first, sql, this.args) ?? null;
        },
        async all() {
          history.push({ kind: "all", sql, args: this.args });
          return { results: lookup(all, sql, this.args) ?? [] };
        },
        async run() {
          history.push({ kind: "run", sql, args: this.args });
          return { success: true, meta: { changes: typeof batchChanges === "function" ? batchChanges(sql, this.args, -1) : batchChanges } };
        }
      };
      return statement;
    },
    async batch(statements) {
      if (batchError) throw batchError;
      history.push({ kind: "batch", statements: statements.map(({ sql, args }) => ({ sql, args })) });
      return statements.map(({ sql, args }, index) => ({
        success: true,
        meta: { changes: typeof batchChanges === "function" ? batchChanges(sql, args, index) : batchChanges },
        results: lookup(batchRows, sql, args) ?? (sql.includes("RETURNING invite_generation") ? [{ invite_generation: 1 }] : sql.includes("SELECT b.id, b.name") ? [{ id: "s1", name: "Indomitable" }] : sql.includes(" AS authorized") ? [{ authorized: 1 }] : [])
      }));
    }
  };
  return DB;
}

const user = ({ id = "100", sessionId = null, ownerId = null, canWrite = 0, accessMode = "private" } = {}) => ({
  user_id: id,
  username: id === "100" ? "marc" : `user-${id}`,
  global_name: id === "100" ? "Marc" : null,
  avatar_hash: id === "100" ? "avatar" : null,
  in_game_alias: id === "100" ? "Muraji" : null,
  session_id: sessionId,
  session_name: sessionId ? "Indomitable" : null,
  owner_user_id: ownerId,
  can_write: canWrite,
  last_write_at: sessionId ? 1234 : null,
  invite_expires_at: sessionId ? Date.now() + 60_000 : null,
  invite_generation: sessionId ? 1 : null,
  invite_code: sessionId ? "saved-code" : null,
  access_mode: accessMode,
  public_generation: sessionId ? 2 : null,
  public_link_code: accessMode === "public" ? "guest-code" : null,
  public_pin: accessMode === "public" ? "ABC123" : null
});

const publicGuest = ({ id = "guest-1", sessionId = "s1", canWrite = 0 } = {}) => ({
  guest_id: id,
  display_name: "Guest One",
  session_id: sessionId,
  session_name: "Indomitable",
  owner_user_id: "100",
  can_write: canWrite,
  last_write_at: 1234,
  access_mode: "public",
  public_generation: 1
});

const envFor = (DB, extra = {}) => ({
  DB,
  ASSETS: { fetch: () => new Response("asset") },
  APP_ORIGIN: "https://tracker.example",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_WEBHOOK_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "session-secret",
  ...extra
});

function request(path, { method = "GET", body, cookie = "raw-session", origin, headers = {} } = {}) {
  const finalHeaders = new Headers(headers);
  if (cookie) finalHeaders.set("Cookie", `${SESSION_COOKIE}=${cookie}`);
  if (method !== "GET" && origin !== false) finalHeaders.set("Origin", origin || "https://tracker.example");
  if (body !== undefined) finalHeaders.set("Content-Type", "application/json");
  return new Request(`https://tracker.example${path}`, { method, headers: finalHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
}

const lastBatch = (DB) => DB.history.findLast(({ kind }) => kind === "batch")?.statements || [];

test("Discord OAuth validates its cookie and state, discards the provider token, and stores a 30-day app-token hash", async () => {
  const DB = fakeDb();
  const env = envFor(DB);
  const start = await worker.fetch(request("/api/auth/discord?returnTo=%2F%3Fjoin%3Dabc", { cookie: null }), env);
  assert.equal(start.status, 302);
  assert.equal(start.headers.get("X-Frame-Options"), "DENY");
  assert.match(start.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  const authorize = new URL(start.headers.get("location"));
  assert.equal(authorize.origin + authorize.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(authorize.searchParams.get("scope"), "identify");
  assert.equal(authorize.searchParams.get("redirect_uri"), "https://tracker.example/api/auth/discord/callback");
  const state = authorize.searchParams.get("state");
  const stateCookie = start.headers.get("set-cookie");
  const oauthCookie = new RegExp(`${STATE_COOKIE}=([^;]+)`).exec(stateCookie)[1];
  assert.equal(Buffer.from(state, "base64url").length, 32);
  assert.equal(authorize.toString().includes("join%3Dabc"), false);
  assert.notEqual(oauthCookie, state);
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.match(authorize.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
  assert.match(stateCookie, new RegExp(`${STATE_COOKIE}=`));
  assert.match(stateCookie, /HttpOnly/i);
  assert.match(stateCookie, /Secure/i);
  assert.match(stateCookie, /SameSite=Lax/i);

  const originalFetch = globalThis.fetch;
  let tokenParams;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("/oauth2/token")) {
      tokenParams = new URLSearchParams(options.body);
      return Response.json({ access_token: "provider-secret", token_type: "Bearer" });
    }
    return Response.json({ id: "100", username: "marc", global_name: "Marc", avatar: "avatar" });
  };
  try {
    const callback = await worker.fetch(request(`/api/auth/discord/callback?code=one-time&state=${encodeURIComponent(state)}`, {
      cookie: null,
      headers: { Cookie: `${STATE_COOKIE}=${oauthCookie}` }
    }), env);
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get("location"), "https://tracker.example/?join=abc");
    const appCookie = callback.headers.get("set-cookie").split(",").find((value) => value.includes(`${SESSION_COOKIE}=`));
    const raw = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(appCookie)[1];
    assert.equal(Buffer.from(raw, "base64url").length, 32);
    assert.match(appCookie, /HttpOnly/i);
    const args = lastBatch(DB).flatMap((statement) => statement.args);
    assert.ok(args.includes(hashToken(raw)));
    assert.equal(args.includes(raw), false);
    assert.equal(args.includes("provider-secret"), false);
    assert.equal(createHash("sha256").update(tokenParams.get("code_verifier")).digest("base64url"), authorize.searchParams.get("code_challenge"));
    assert.match(callback.headers.get("set-cookie"), new RegExp(`${STATE_COOKIE}=;[^,]*Max-Age=0`, "i"));
    const sessionInsert = lastBatch(DB).find(({ sql }) => sql.includes("INSERT INTO auth_sessions"));
    assert.equal(sessionInsert.args[3] - sessionInsert.args[2], AUTH_TTL_MS);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const badState = await worker.fetch(request("/api/auth/discord/callback?code=x&state=bad", { cookie: null, headers: { Cookie: `${STATE_COOKIE}=bad` } }), env);
  assert.equal(badState.status, 400);
  assert.deepEqual(await badState.json(), { error: "Invalid OAuth request" });
});

test("adds security headers to static assets and API responses", async () => {
  const env = envFor(fakeDb());
  env.ASSETS = { fetch: () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }) };

  for (const response of [
    await worker.fetch(request("/", { cookie: null }), env),
    await worker.fetch(request("/api/me", { cookie: null }), env)
  ]) {
    assert.equal(response.headers.get("X-Frame-Options"), "DENY");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
    assert.match(response.headers.get("Permissions-Policy"), /camera=\(\)/);
    assert.match(response.headers.get("Content-Security-Policy"), /default-src 'self'/);
    assert.match(response.headers.get("Content-Security-Policy"), /img-src 'self' https:\/\/cdn\.discordapp\.com data:/);
  }
});

test("rate limits API requests before touching D1", async () => {
  const DB = fakeDb({ auth: user() });
  const calls = [];
  const env = envFor(DB, {
    API_RATE_LIMITER: {
      async limit(input) {
        calls.push(input);
        return { success: false };
      }
    }
  });
  const logs = [];
  const originalWarn = console.warn;
  try {
    console.warn = (line) => logs.push(line);
    const response = await worker.fetch(request("/api/me"), env);
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), { error: "Too many requests" });
    assert.equal(response.headers.get("Retry-After"), "60");
    assert.equal(response.headers.get("X-Frame-Options"), "DENY");
  } finally {
    console.warn = originalWarn;
  }

  assert.match(calls[0].key, /^session:/);
  assert.equal(calls[0].key.includes("raw-session"), false);
  assert.equal(DB.history.length, 0);
  assert.deepEqual(JSON.parse(logs[0]), { event: "rate_limited", path: "/api/me", keyType: "session" });

  await worker.fetch(request("/", { cookie: null }), env);
  assert.equal(calls.length, 1);
});

test("Discord provider and configuration failures are generic", async () => {
  const missing = envFor(fakeDb());
  delete missing.DISCORD_CLIENT_SECRET;
  assert.equal((await worker.fetch(request("/api/auth/discord", { cookie: null }), missing)).status, 503);
  const invalid = envFor(fakeDb());
  invalid.APP_ORIGIN = "not a URL";
  assert.equal((await worker.fetch(request("/api/auth/discord", { cookie: null }), invalid)).status, 503);
  for (const appOrigin of [
    "javascript:alert(1)",
    "https://user:pass@tracker.example",
    "https://tracker.example/",
    "https://tracker.example/path",
    "https://tracker.example?query=1",
    "https://tracker.example#hash"
  ]) {
    const nonCanonical = envFor(fakeDb());
    nonCanonical.APP_ORIGIN = appOrigin;
    assert.equal((await worker.fetch(request("/api/auth/discord", { cookie: null }), nonCanonical)).status, 503, appOrigin);
  }

  const env = envFor(fakeDb());
  const start = await worker.fetch(request("/api/auth/discord", { cookie: null }), env);
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const oauthCookie = new RegExp(`${STATE_COOKIE}=([^;]+)`).exec(start.headers.get("set-cookie"))[1];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("provider body with secret", { status: 401 });
  try {
    const response = await worker.fetch(request(`/api/auth/discord/callback?code=x&state=${encodeURIComponent(state)}`, { cookie: null, headers: { Cookie: `${STATE_COOKIE}=${oauthCookie}` } }), env);
    assert.equal(response.status, 502);
    assert.equal(JSON.stringify(await response.json()).includes("provider body"), false);
    assert.match(response.headers.get("set-cookie"), /Max-Age=0/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("only expected membership/session UNIQUE failures are conflicts", async () => {
  const responseFor = (message) => worker.fetch(
    request("/api/sessions", { method: "POST" }),
    envFor(fakeDb({ auth: user(), batchError: new Error(message) }))
  );
  const logs = [];
  const originalError = console.error;
  console.error = (line) => logs.push(line);
  try {
    assert.equal((await responseFor("D1_ERROR: UNIQUE constraint failed: session_members.user_id: SQLITE_CONSTRAINT")).status, 409);
    assert.equal((await responseFor("D1_ERROR: UNIQUE constraint failed: auth_sessions.token_hash: SQLITE_CONSTRAINT")).status, 500);
    assert.equal((await responseFor("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT")).status, 500);
    assert.equal((await responseFor("D1_ERROR: CHECK constraint failed: can_write IN (0, 1): SQLITE_CONSTRAINT")).status, 500);
    assert.equal((await responseFor("D1_ERROR: NOT NULL constraint failed: boss_sessions.name: SQLITE_CONSTRAINT")).status, 500);
  } finally {
    console.error = originalError;
  }
  assert.equal(logs.length, 4);
  for (const line of logs) {
    assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["errorType", "event", "method", "path"]);
    assert.equal(line.includes("constraint"), false);
  }
});

test("OAuth database failures stay generic 500 errors rather than provider errors", async () => {
  const env = envFor(fakeDb({ batchError: new Error("D1 private failure") }));
  const start = await worker.fetch(request("/api/auth/discord", { cookie: null }), env);
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const oauthCookie = new RegExp(`${STATE_COOKIE}=([^;]+)`).exec(start.headers.get("set-cookie"))[1];
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = async (url) => String(url).includes("/oauth2/token")
    ? Response.json({ access_token: "provider-secret" })
    : Response.json({ id: "100", username: "marc" });
  try {
    console.error = () => {};
    const response = await worker.fetch(request(`/api/auth/discord/callback?code=x&state=${encodeURIComponent(state)}`, { cookie: null, headers: { Cookie: `${STATE_COOKIE}=${oauthCookie}` } }), env);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal server error" });
    assert.match(response.headers.get("set-cookie"), /Max-Age=0/i);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test("app sessions can be inspected and revoked but expired or missing sessions are unauthorized", async () => {
  const DB = fakeDb({ auth: user(), first: { "FROM app_meta": { can_claim: 1 } } });
  const me = await worker.fetch(request("/api/me"), envFor(DB));
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), {
    user: { id: "100", username: "marc", displayName: "Marc", inGameAlias: "Muraji", avatarUrl: "https://cdn.discordapp.com/avatars/100/avatar.png" },
    session: null
  });
  const authQuery = DB.history.find(({ sql }) => sql.includes("FROM auth_sessions a"));
  assert.ok(authQuery.sql.includes("expires_at >"));
  assert.equal(authQuery.args[0], hashToken("raw-session"));

  const logout = await worker.fetch(request("/api/auth", { method: "DELETE" }), envFor(DB));
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/i);
  assert.ok(DB.history.some(({ sql, args }) => sql?.includes("DELETE FROM auth_sessions") && args[0] === hashToken("raw-session")));
  assert.equal((await worker.fetch(request("/api/auth", { method: "DELETE", origin: false }), envFor(DB))).status, 403);
  assert.equal((await worker.fetch(request("/api/me"), envFor(fakeDb()))).status, 401);
});

test("users can update their own in-game alias", async () => {
  const DB = fakeDb({ auth: user() });
  const response = await worker.fetch(request("/api/me", { method: "PATCH", body: { inGameAlias: "Muraji TL" } }), envFor(DB));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).user, {
    id: "100",
    username: "marc",
    displayName: "Marc",
    inGameAlias: "Muraji TL",
    avatarUrl: "https://cdn.discordapp.com/avatars/100/avatar.png"
  });
  assert.ok(DB.history.some(({ kind, sql, args }) => kind === "run" && sql.includes("UPDATE discord_users SET in_game_alias") && args.includes("Muraji TL")));
  assert.equal((await worker.fetch(request("/api/me", { method: "PATCH", body: { inGameAlias: "x".repeat(41) } }), envFor(DB))).status, 400);
  assert.equal((await worker.fetch(request("/api/me", { method: "PATCH", body: { inGameAlias: "Nope" }, origin: false }), envFor(DB))).status, 403);
});

test("only owners can inspect, connect, and disconnect a per-session Discord webhook", async () => {
  const reader = fakeDb({ auth: user({ id: "200", sessionId: "s1", ownerId: "100" }) });
  assert.equal((await worker.fetch(request("/api/session/discord"), envFor(reader))).status, 403);
  assert.equal((await worker.fetch(request("/api/session/discord", { method: "PUT", body: { webhookUrl: "https://discord.com/api/webhooks/123/token" } }), envFor(reader))).status, 403);

  const owner = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }),
    first: { "FROM session_discord_webhooks": { webhook_name: "Boss Tracker", channel_id: "987654321098765432" } }
  });
  const status = await worker.fetch(request("/api/session/discord"), envFor(owner));
  assert.deepEqual(await status.json(), { connected: true, webhookName: "Boss Tracker", channelId: "987654321098765432" });

  const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/secret-token";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), webhookUrl);
    assert.equal(options, undefined);
    return Response.json({ id: "123456789012345678", name: "Boss Tracker", channel_id: "987654321098765432" });
  };
  try {
    const connected = await worker.fetch(request("/api/session/discord", { method: "PUT", body: { webhookUrl } }), envFor(owner));
    assert.equal(connected.status, 200);
    assert.deepEqual(await connected.json(), { connected: true, webhookName: "Boss Tracker", channelId: "987654321098765432" });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const stored = owner.history.find(({ sql }) => sql?.includes("INSERT INTO session_discord_webhooks"));
  assert.ok(stored);
  assert.equal(stored.args.includes(webhookUrl), false);
  assert.equal(stored.args.some((value) => String(value).includes("secret-token")), false);
  assert.ok(stored.args.includes("123456789012345678"));

  const removed = await worker.fetch(request("/api/session/discord", { method: "DELETE" }), envFor(owner));
  assert.deepEqual(await removed.json(), { connected: false });
  assert.ok(lastBatch(owner).some(({ sql }) => sql.includes("DELETE FROM session_discord_webhooks")));
  assert.ok(lastBatch(owner).some(({ sql }) => sql.includes("DELETE FROM discord_spawn_notifications")));
});

test("Discord webhook setup rejects non-canonical URLs before any external request", async () => {
  const DB = fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }) });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return Response.json({}); };
  try {
    for (const webhookUrl of [
      "http://discord.com/api/webhooks/123/token",
      "https://evil.example/api/webhooks/123/token",
      "https://discord.com/api/webhooks/123/token?wait=true",
      "https://discord.com/api/webhooks/123/token/extra",
      "https://user:pass@discord.com/api/webhooks/123/token"
    ]) {
      const response = await worker.fetch(request("/api/session/discord", { method: "PUT", body: { webhookUrl } }), envFor(DB));
      assert.equal(response.status, 400, webhookUrl);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls, 0);
});

test("confirmed timer updates post a mention-safe Discord message through waitUntil", async () => {
  const first = {};
  const DB = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }),
    first,
    batchRows: {
      "INSERT INTO session_audit_log": [{
        action: "timer_updated",
        record_id: "1",
        before_payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 }),
        after_payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: 2_000_000_000_000, respawnMinutes: 150 })
      }]
    }
  });
  const env = envFor(DB);
  const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/secret-token";
  const posts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (!options) return Response.json({ id: "123456789012345678", name: "Boss Tracker", channel_id: "987654321098765432" });
    posts.push({ url: String(url), options });
    return Response.json({ id: "message" });
  };
  try {
    assert.equal((await worker.fetch(request("/api/session/discord", { method: "PUT", body: { webhookUrl } }), env)).status, 200);
    const stored = DB.history.find(({ sql }) => sql?.includes("INSERT INTO session_discord_webhooks"));
    first["FROM session_discord_webhooks"] = {
      webhook_name: "Boss Tracker",
      channel_id: "987654321098765432",
      encrypted_url: stored.args[4],
      iv: stored.args[5]
    };
    const pending = [];
    const response = await worker.fetch(request("/api/state", {
      method: "PATCH",
      body: { id: 1, kind: "normal", respawnAt: 2_000_000_000_000, respawnMinutes: 150 }
    }), env, { waitUntil: (promise) => pending.push(promise) });
    assert.equal(response.status, 200);
    assert.equal(pending.length, 1);
    await Promise.all(pending);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `${webhookUrl}?wait=true`);
  const message = JSON.parse(posts[0].options.body);
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.match(message.content, /Fonos Basin/);
  assert.match(message.content, /<t:2000000000:R>/);
  assert.match(message.content, /Muraji/);
});

test("map and next-spawn state changes do not schedule Discord messages", async () => {
  const DB = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }),
    batchRows: { "INSERT INTO session_audit_log": [{
      action: "spawn_locations_updated",
      record_id: "overlay:laslan",
      before_payload: null,
      after_payload: JSON.stringify({ id: "overlay:laslan", kind: "overlay", region: "laslan", points: [] })
    }] }
  });
  const pending = [];
  const response = await worker.fetch(request("/api/state", {
    method: "PATCH",
    body: { id: "overlay:laslan", kind: "overlay", region: "laslan", points: [] }
  }), envFor(DB), { waitUntil: (promise) => pending.push(promise) });
  assert.equal(response.status, 200);
  assert.equal(pending.length, 0);
});

test("normal reset and accepted timer suggestions schedule Discord notifications", async () => {
  const DB = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }),
    first: {
      "FROM session_suggestions": {
        id: "suggestion-1", kind: "kill_time", status: "pending", record_id: "1", timer_respawn_at: null,
        payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: 2_000_000_000_000, respawnMinutes: 150 })
      },
      "SELECT payload FROM session_timers": { payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 }) }
    },
    batchRows: { "INSERT INTO session_audit_log": [{
      action: "normal_timers_reset", record_id: null, before_payload: "[]", after_payload: "[]"
    }] }
  });
  const pending = [];
  assert.equal((await worker.fetch(request("/api/state/reset-normal", { method: "POST" }), envFor(DB), {
    waitUntil: (promise) => pending.push(promise)
  })).status, 200);
  assert.equal(pending.length, 1);

  pending.length = 0;
  assert.equal((await worker.fetch(request("/api/session/suggestions/suggestion-1/accept", { method: "POST" }), envFor(DB), {
    waitUntil: (promise) => pending.push(promise)
  })).status, 200);
  assert.equal(pending.length, 1);
  const suggestionBatch = lastBatch(DB);
  assert.ok(suggestionBatch.some(({ sql, args }) => sql.includes("INSERT INTO session_audit_log") && args.includes("timer_updated")));
});

test("users create one session and join another only through a hashed invite", async () => {
  const createDb = fakeDb({ auth: user() });
  const created = await worker.fetch(request("/api/sessions", { method: "POST" }), envFor(createDb));
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.name, "Marc's session");
  assert.equal(createdBody.role, "owner");
  assert.equal(lastBatch(createDb).filter(({ sql }) => /INSERT INTO (boss_sessions|session_members|session_audit_log)/.test(sql)).length, 3);
  assert.equal((await worker.fetch(request("/api/sessions", { method: "POST" }), envFor(fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }) })))).status, 409);

  const ownerDb = fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }) });
  const invite = await worker.fetch(request("/api/session/invite", { method: "POST" }), envFor(ownerDb));
  const inviteBody = await invite.json();
  const inviteUrl = new URL(inviteBody.url);
  const code = inviteUrl.searchParams.get("join");
  assert.equal(inviteBody.generation, 1);
  assert.ok(inviteBody.expiresAt > Date.now() + 23 * 60 * 60 * 1000);
  assert.ok(Buffer.from(code, "base64url").length >= 16);
  const inviteUpdate = lastBatch(ownerDb).find(({ sql }) => sql.includes("invite_hash"));
  assert.ok(inviteUpdate.args.includes(hashToken(code)));
  assert.ok(inviteUpdate.args.includes(code));

  const joinDb = fakeDb({ auth: user({ id: "200" }), first: { "SELECT id, name FROM boss_sessions": { id: "s1", name: "Indomitable" } } });
  const joined = await worker.fetch(request("/api/session/join", { method: "POST", body: { code } }), envFor(joinDb));
  assert.equal(joined.status, 200);
  assert.equal((await joined.json()).role, "reader");
  assert.ok(joinDb.history.some(({ sql, args }) => sql.includes("WHERE invite_hash = ?1") && args[0] === hashToken(code)));
  assert.ok(lastBatch(joinDb).some(({ sql }) => sql.includes("INSERT INTO session_members") && sql.includes("invite_hash")));
  assert.equal((await worker.fetch(request("/api/session/join", { method: "POST", body: { code: "missing" } }), envFor(fakeDb({ auth: user({ id: "200" }), batchChanges: 0 })))).status, 404);
});

test("roles gate writes, state is session-scoped, and timer mutation/audit/touch share one batch", async () => {
  const readerDb = fakeDb({
    auth: user({ id: "200", sessionId: "s1", ownerId: "100", canWrite: 0 }),
    all: { "FROM session_timers": [{ payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 }) }] }
  });
  const state = await worker.fetch(request("/api/state"), envFor(readerDb));
  assert.deepEqual(await state.json(), { 1: { id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 } });
  const read = readerDb.history.find(({ sql }) => sql.includes("FROM session_timers"));
  assert.match(read.sql, /session_members current_member/);
  assert.deepEqual(read.args, ["s1", "200"]);
  assert.equal(readerDb.history.some(({ sql }) => /^UPDATE boss_sessions SET last_write_at/.test(sql || "")), false);
  assert.equal((await worker.fetch(request("/api/state", { method: "PATCH", body: { id: 1, kind: "normal", respawnAt: 10, respawnMinutes: 150 } }), envFor(readerDb))).status, 403);

  const writerDb = fakeDb({
    auth: user({ id: "200", sessionId: "s1", ownerId: "100", canWrite: 1 })
  });
  const updateRequest = request("/api/state", {
    method: "PATCH",
    body: { id: 1, kind: "normal", respawnAt: 10, respawnMinutes: 150 },
    headers: { "X-Tracker-Actor": "forged", "X-Tracker-Action": "forged", "CF-Connecting-IP": "203.0.113.9" }
  });
  const updated = await worker.fetch(updateRequest, envFor(writerDb));
  assert.equal(updated.status, 200);
  assert.equal(writerDb.history.some(({ kind, sql }) => kind === "first" && sql.includes("FROM session_timers")), false);
  const statements = lastBatch(writerDb);
  assert.match(statements[0].sql, /INSERT INTO session_audit_log/);
  assert.match(statements[0].sql, /CASE[\s\S]+json_extract/i);
  assert.match(statements[0].sql, /SELECT payload FROM session_timers/i);
  assert.match(statements[1].sql, /INSERT INTO session_timers/);
  assert.match(statements[2].sql, /last_write_at/);
  const auditArgs = statements[0].args;
  assert.ok(auditArgs.includes("200"));
  assert.ok(auditArgs.includes(JSON.stringify({ id: 1, kind: "normal", respawnAt: 10, respawnMinutes: 150 })));
  assert.equal(auditArgs.includes("timer_updated"), false);
  assert.equal(auditArgs.includes("forged"), false);
  assert.equal(auditArgs.includes("203.0.113.9"), false);
  assert.ok(statements[1].args.includes("s1"));
});

test("owner membership controls revoke permissions and invalidate invites atomically", async () => {
  const DB = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }),
    first: { "FROM session_members": { user_id: "200", can_write: 1 } }
  });
  const changed = await worker.fetch(request("/api/session/members/200", { method: "PATCH", body: { canWrite: false } }), envFor(DB));
  assert.equal(changed.status, 200);
  assert.ok(lastBatch(DB).some(({ sql }) => sql.includes("UPDATE session_members SET can_write")));

  DB.history.length = 0;
  const kicked = await worker.fetch(request("/api/session/members/200", { method: "DELETE" }), envFor(DB));
  assert.equal(kicked.status, 200);
  const statements = lastBatch(DB);
  assert.ok(statements.some(({ sql }) => sql.includes("DELETE FROM session_members")));
  assert.ok(statements.some(({ sql, args }) => sql.includes("invite_hash = NULL") && args.includes("s1")));
  assert.equal((await worker.fetch(request("/api/session/members/100", { method: "DELETE" }), envFor(DB))).status, 403);

  const readerLeave = fakeDb({ auth: user({ id: "200", sessionId: "s1", ownerId: "100" }) });
  assert.equal((await worker.fetch(request("/api/session/membership", { method: "DELETE" }), envFor(readerLeave))).status, 200);
  const owner = fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }) });
  assert.equal((await worker.fetch(request("/api/session/membership", { method: "DELETE" }), envFor(owner))).status, 403);
});

test("owners manage public guests and writer guests can update shared state", async () => {
  const ownerDb = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1, accessMode: "public" }),
    all: {
      "FROM session_members": [{ user_id: "100", username: "marc", global_name: "Marc", avatar_hash: "avatar", can_write: 1 }],
      "FROM public_session_guests": [{ id: "guest-1", display_name: "Guest One", can_write: 0, created_at: 10, last_seen_at: 20 }]
    }
  });
  const members = await worker.fetch(request("/api/session/members"), envFor(ownerDb));
  assert.equal(members.status, 200);
  assert.deepEqual((await members.json()).members.map(({ id, role, canWrite }) => ({ id, role, canWrite })), [
    { id: "100", role: "owner", canWrite: true },
    { id: "guest-1", role: "reader", canWrite: false }
  ]);

  ownerDb.history.length = 0;
  assert.equal((await worker.fetch(request("/api/session/members/guest-1", { method: "PATCH", body: { canWrite: true } }), envFor(ownerDb))).status, 200);
  assert.ok(lastBatch(ownerDb).some(({ sql }) => sql.includes("UPDATE public_session_guests SET can_write")));

  const publicAccess = await worker.fetch(request("/api/session/public-access", { method: "POST" }), envFor(ownerDb));
  const publicAccessBody = await publicAccess.json();
  const publicCode = new URL(publicAccessBody.url).searchParams.get("public");
  const publicAccessUpdate = lastBatch(ownerDb).find(({ sql }) => sql.includes("public_link_hash"));
  assert.ok(publicAccessUpdate.args.includes(publicCode));
  assert.ok(publicAccessUpdate.args.includes(publicAccessBody.pin));

  ownerDb.history.length = 0;
  assert.equal((await worker.fetch(request("/api/session/members/guest-1", { method: "DELETE" }), envFor(ownerDb))).status, 200);
  assert.ok(lastBatch(ownerDb).some(({ sql }) => sql.includes("UPDATE public_session_guests SET removed_at")));

  const writerDb = fakeDb({ first: { "FROM public_session_guests g": publicGuest({ canWrite: 1 }) } });
  const updated = await worker.fetch(request("/api/state", {
    method: "PATCH",
    cookie: null,
    headers: { Cookie: "tl_public_boss_session=public-raw" },
    body: { id: 1, kind: "normal", respawnAt: 10, respawnMinutes: 150 }
  }), envFor(writerDb));
  assert.equal(updated.status, 200);
  const statements = lastBatch(writerDb);
  assert.ok(statements.some(({ sql }) => sql.includes("INSERT INTO session_timers")));
  assert.ok(statements.some(({ sql }) => sql.includes("public_session_guests") && sql.includes("can_write = 1")));

  const dualSessionDb = fakeDb({
    auth: user({ id: "200", sessionId: "other", ownerId: "100", canWrite: 0 }),
    first: { "FROM public_session_guests g": publicGuest({ canWrite: 1 }) }
  });
  const dualSessionWrite = await worker.fetch(request("/api/public/state", {
    method: "PATCH",
    cookie: null,
    headers: { Cookie: `${SESSION_COOKIE}=raw-session; tl_public_boss_session=public-raw` },
    body: { id: 1, kind: "normal", respawnAt: 10, respawnMinutes: 150 }
  }), envFor(dualSessionDb));
  assert.equal(dualSessionWrite.status, 200);

  const readerDb = fakeDb({ first: { "FROM public_session_guests g": publicGuest({ canWrite: 0 }) } });
  assert.equal((await worker.fetch(request("/api/state", {
    method: "PATCH",
    cookie: null,
    headers: { Cookie: "tl_public_boss_session=public-raw" },
    body: { id: 1, kind: "normal", respawnAt: 10, respawnMinutes: 150 }
  }), envFor(readerDb))).status, 403);
});

test("owners recover current public guest access", async () => {
  const DB = fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1, accessMode: "public" }) });
  const response = await worker.fetch(request("/api/me"), envFor(DB));
  const body = await response.json();
  assert.equal(body.session.publicAccessUrl, "https://tracker.example/?public=guest-code");
  assert.equal(body.session.publicAccessPin, "ABC123");
});

test("an active public guest can resume its session without the invite link", async () => {
  const DB = fakeDb({ first: { "FROM public_session_guests g": publicGuest() } });
  const response = await worker.fetch(request("/api/public/session", {
    cookie: null,
    headers: { Cookie: "tl_public_boss_session=public-raw" }
  }), envFor(DB));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    user: { id: "guest-1", displayName: "Guest One" },
    session: { id: "s1", name: "Indomitable", role: "publicGuest", canWrite: false, canSuggest: true, isOwner: false, lastWriteAt: 1234, accessMode: "public" }
  });
});

test("a public guest can leave and clear its session cookie", async () => {
  const DB = fakeDb({ first: { "FROM public_session_guests g": publicGuest() } });
  const response = await worker.fetch(request("/api/public/session", {
    method: "DELETE",
    cookie: null,
    headers: { Cookie: "tl_public_boss_session=public-raw" }
  }), envFor(DB));

  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /tl_public_boss_session=;.*Max-Age=0/i);
  assert.ok(lastBatch(DB).some(({ sql }) => sql.includes("DELETE FROM public_session_guests")));
});

test("members see sanitized, cursor-paginated audit records", async () => {
  const DB = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }),
    all: { "FROM session_audit_log": [{
      id: 9, action: "timer_updated", record_id: "1", created_at: 99,
      before_payload: "{\"respawnAt\":null}", after_payload: "{\"respawnAt\":10}",
      actor_user_id: "100", username: "marc", global_name: "Marc", avatar_hash: "avatar",
      ip_hash: "secret-hash", user_agent: "secret-agent", country: "ES", colo: "MAD", ray_id: "secret-ray"
    }] }
  });
  const response = await worker.fetch(request("/api/audit?cursor=10&limit=1"), envFor(DB));
  assert.deepEqual(await response.json(), {
    items: [{ id: 9, actor: { id: "100", username: "marc", displayName: "Marc", inGameAlias: null, avatarUrl: "https://cdn.discordapp.com/avatars/100/avatar.png" }, action: "timer_updated", record: "1", timestamp: 99, before: { respawnAt: null }, after: { respawnAt: 10 } }],
    nextCursor: 9
  });
  const query = DB.history.find(({ sql }) => sql.includes("FROM session_audit_log"));
  assert.match(query.sql, /session_members current_member/);
  assert.deepEqual(query.args, ["s1", "100", 10, 1]);
});

test("legacy claim route is gone", async () => {
  const response = await worker.fetch(request("/api/session/claim-legacy", { method: "POST" }), envFor(fakeDb({ auth: user() })));
  assert.equal(response.status, 404);
});

test("normal resets batch every scoped timer and expiry is strictly older than five days", async () => {
  const DB = fakeDb({
    auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 })
  });
  assert.equal((await worker.fetch(request("/api/state/reset-normal", { method: "POST" }), envFor(DB))).status, 200);
  assert.equal(DB.history.some(({ kind, sql }) => kind === "all" && sql.includes("FROM session_timers")), false);
  const statements = lastBatch(DB);
  assert.equal(statements.filter(({ sql }) => sql.includes("UPDATE session_timers SET payload")).length, 1);
  const resetAudit = statements.find(({ sql }) => sql.includes("INSERT INTO session_audit_log"));
  assert.match(resetAudit.sql, /json_group_array/i);
  assert.match(resetAudit.sql, /FROM session_timers/i);
  const resetUpdate = statements.find(({ sql }) => sql.includes("UPDATE session_timers SET payload"));
  assert.match(resetUpdate.sql, /json_set/i);
  assert.match(resetUpdate.sql, /json_extract[\s\S]+kind/i);
  assert.ok(statements.some(({ sql }) => sql.includes("last_write_at")));

  const expiryDb = fakeDb();
  const scheduledTime = 2_000_000_000_000;
  await worker.scheduled({ scheduledTime }, envFor(expiryDb));
  const expiry = lastBatch(expiryDb);
  assert.match(expiry[0].sql, /last_write_at < \?1/);
  assert.doesNotMatch(expiry[0].sql, /last_write_at <=/);
  assert.equal(expiry[0].args[0], scheduledTime - 5 * 24 * 60 * 60 * 1000);
  assert.match(expiry[1].sql, /DELETE FROM auth_sessions/);
  assert.equal(expiry[1].args[0], scheduledTime);
});

test("minute cron reserves and sends deduplicated ten and one minute Discord reminders", async () => {
  const first = {};
  const all = {};
  const DB = fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }), first, all });
  const env = envFor(DB);
  const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/secret-token";
  const posts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (!options) return Response.json({ id: "123456789012345678", name: "Boss Tracker", channel_id: "987654321098765432" });
    posts.push({ url: String(url), body: JSON.parse(options.body) });
    return Response.json({ id: `message-${posts.length}` });
  };
  try {
    await worker.fetch(request("/api/session/discord", { method: "PUT", body: { webhookUrl } }), env);
    const stored = DB.history.find(({ sql }) => sql?.includes("INSERT INTO session_discord_webhooks"));
    const scheduledTime = 2_000_000_000_000;
    const timers = [
      { session_id: "s1", record_id: "1", payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: scheduledTime + 9 * 60_000, respawnMinutes: 150 }) },
      { session_id: "s1", record_id: "2", payload: JSON.stringify({ id: 2, kind: "normal", respawnAt: scheduledTime + 30_000, respawnMinutes: 150 }) }
    ];
    all["FROM session_discord_webhooks webhook"] = timers;
    all["FROM discord_spawn_notifications notification"] = timers.map((timer, index) => ({
      ...timer,
      respawn_at: JSON.parse(timer.payload).respawnAt,
      threshold_minutes: index === 0 ? 10 : 1,
      encrypted_url: stored.args[4],
      iv: stored.args[5]
    }));
    await worker.scheduled({ scheduledTime, cron: "* * * * *" }, env);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(posts.length, 2);
  assert.ok(posts.every(({ url }) => url === `${webhookUrl}?wait=true`));
  assert.ok(posts.every(({ body }) => body.allowed_mentions.parse.length === 0));
  assert.match(posts[0].body.content, /10-minute warning/);
  assert.match(posts[1].body.content, /1-minute warning/);
  const reservations = DB.history.filter(({ kind, sql }) => kind === "run" && sql.includes("INSERT OR IGNORE INTO discord_spawn_notifications"));
  assert.deepEqual(reservations.map(({ args }) => args[3]), [10, 1]);
  const claims = DB.history.filter(({ kind, sql }) => kind === "run" && sql.includes("SET last_attempt_at"));
  assert.equal(claims.length, 2);
  assert.ok(claims.every(({ sql }) => /last_attempt_at IS NULL OR last_attempt_at <=/i.test(sql)));
  const sent = DB.history.filter(({ kind, sql }) => kind === "run" && sql.includes("SET sent_at"));
  assert.equal(sent.length, 2);
});

test("failed Discord reminders remain pending and retry on the next minute cron", async () => {
  const all = { "FROM session_discord_webhooks webhook": [] };
  const DB = fakeDb({ auth: user({ sessionId: "s1", ownerId: "100", canWrite: 1 }), all });
  const env = envFor(DB);
  const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/secret-token";
  let posts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (!options) return Response.json({ id: "123456789012345678", name: "Boss Tracker", channel_id: "987654321098765432" });
    posts += 1;
    return posts === 1 ? new Response("failed", { status: 500 }) : Response.json({ id: "message" });
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(line);
  try {
    await worker.fetch(request("/api/session/discord", { method: "PUT", body: { webhookUrl } }), env);
    const stored = DB.history.find(({ sql }) => sql?.includes("INSERT INTO session_discord_webhooks"));
    const now = 2_000_000_000_000;
    all["FROM discord_spawn_notifications notification"] = [{
      session_id: "s1", record_id: "1", respawn_at: now + 5 * 60_000, threshold_minutes: 10,
      payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: now + 5 * 60_000, respawnMinutes: 150 }),
      encrypted_url: stored.args[4], iv: stored.args[5]
    }];
    await worker.scheduled({ scheduledTime: now, cron: "* * * * *" }, env);
    assert.equal(DB.history.filter(({ kind, sql }) => kind === "run" && sql.includes("SET sent_at")).length, 0);
    await worker.scheduled({ scheduledTime: now + 60_000, cron: "* * * * *" }, env);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
  assert.equal(posts, 2);
  assert.equal(DB.history.filter(({ kind, sql }) => kind === "run" && sql.includes("SET sent_at")).length, 1);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].includes("secret-token"), false);
});
