import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

test("the Discord multi-session migration is additive and enforces ownership boundaries", () => {
  const path = new URL("./migrations/0003_discord_sessions.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0003 Discord session migration must exist");
  const sql = readFileSync(path, "utf8");
  for (const table of ["discord_users", "auth_sessions", "boss_sessions", "session_members", "session_timers", "session_audit_log", "app_meta"]) {
    assert.match(sql, new RegExp(`CREATE TABLE ${table}\\b`, "i"));
  }
  assert.match(sql, /owner_user_id TEXT NOT NULL UNIQUE/i);
  assert.match(sql, /session_members\s*\(\s*user_id TEXT PRIMARY KEY/is);
  assert.match(sql, /CHECK\s*\(can_write IN \(0,\s*1\)\)/i);
  assert.match(sql, /ON DELETE CASCADE/i);
  assert.match(sql, /ON DELETE SET NULL/i);
  assert.match(sql, /session_audit_log_session_id_id/i);
});

test("the profile alias migration keeps Discord identity separate from the in-game name", () => {
  const path = new URL("./migrations/0004_user_alias.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0004 user alias migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE discord_users ADD COLUMN in_game_alias TEXT/i);
});

test("invite expiry migration adds revocable 24 hour invite metadata", () => {
  const path = new URL("./migrations/0005_invite_expiry.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0005 invite expiry migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE boss_sessions ADD COLUMN invite_expires_at INTEGER/i);
  assert.match(sql, /ALTER TABLE boss_sessions ADD COLUMN invite_generation INTEGER NOT NULL DEFAULT 0/i);
});

test("public session migration adds anonymous access and suggestions", () => {
  const path = new URL("./migrations/0006_public_sessions.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0006 public sessions migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE boss_sessions ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'private'/i);
  assert.match(sql, /CHECK\s*\(access_mode IN \('private',\s*'public'\)\)/i);
  assert.match(sql, /public_link_hash TEXT/i);
  assert.match(sql, /public_pin_hash TEXT/i);
  assert.match(sql, /CREATE UNIQUE INDEX boss_sessions_public_link_hash/i);
  assert.match(sql, /CREATE UNIQUE INDEX boss_sessions_public_pin_hash/i);
  assert.match(sql, /CREATE TABLE public_session_guests/i);
  assert.match(sql, /CREATE TABLE session_suggestions/i);
  assert.match(sql, /UNIQUE\s*\(session_id,\s*guest_id,\s*record_id,\s*timer_respawn_at,\s*kind,\s*status\)/i);
});

test("location suggestion migration separates timer and pin suggestions", () => {
  const path = new URL("./migrations/0007_location_suggestions.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0007 location suggestions migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /CHECK\s*\(kind IN \('kill_time',\s*'next_spawn',\s*'location'\)\)/i);
  assert.match(sql, /INSERT INTO session_suggestions_new SELECT \* FROM session_suggestions/i);
});

test("public guest permission migration adds writer access for anonymous invitees", () => {
  const path = new URL("./migrations/0008_public_guest_permissions.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0008 public guest permission migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE public_session_guests ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0/i);
  assert.match(sql, /CHECK\s*\(can_write IN \(0,\s*1\)\)/i);
});

test("public guest removal migration keeps revoked guest tokens blocked", () => {
  const path = new URL("./migrations/0009_public_guest_removed_at.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0009 public guest removal migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE public_session_guests ADD COLUMN removed_at INTEGER/i);
});

test("invite code migration lets owners recover the current join link", () => {
  const path = new URL("./migrations/0010_invite_code.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0010 invite code migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE boss_sessions ADD COLUMN invite_code TEXT/i);
});

test("public access migration lets owners recover the guest link and PIN", () => {
  const path = new URL("./migrations/0011_public_access_codes.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0011 public access code migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /ALTER TABLE boss_sessions ADD COLUMN public_link_code TEXT/i);
  assert.match(sql, /ALTER TABLE boss_sessions ADD COLUMN public_pin TEXT/i);
});

test("Discord notification migration encrypts per-session webhooks and deduplicates spawn alerts", () => {
  const path = new URL("./migrations/0012_discord_notifications.sql", import.meta.url);
  assert.equal(existsSync(path), true, "0012 Discord notification migration must exist");
  const sql = readFileSync(path, "utf8");
  assert.match(sql, /CREATE TABLE session_discord_webhooks/i);
  assert.match(sql, /encrypted_url TEXT NOT NULL/i);
  assert.match(sql, /iv TEXT NOT NULL/i);
  assert.match(sql, /session_id TEXT PRIMARY KEY REFERENCES boss_sessions\(id\) ON DELETE CASCADE/i);
  assert.match(sql, /CREATE TABLE discord_spawn_notifications/i);
  assert.match(sql, /CHECK\s*\(threshold_minutes IN \(1,\s*10\)\)/i);
  assert.match(sql, /PRIMARY KEY\s*\(session_id,\s*record_id,\s*respawn_at,\s*threshold_minutes\)/i);
  assert.match(sql, /sent_at INTEGER/i);
  assert.match(sql, /last_attempt_at INTEGER/i);
  assert.match(sql, /attempt_count INTEGER NOT NULL DEFAULT 0/i);
  assert.doesNotMatch(sql, /webhook_url/i);
});

test("Wrangler schedules minute alerts plus daily expiry cleanup and contains no secret values", () => {
  const config = readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8");
  assert.match(config, /"crons"\s*:\s*\[\s*"\* \* \* \* \*"\s*,\s*"0 0 \* \* \*"\s*\]/);
  assert.match(config, /"APP_ORIGIN"\s*:\s*"https:\/\/tnlbosstracker\.com"/);
  assert.match(config, /"run_worker_first"\s*:\s*true/);
  assert.doesNotMatch(config, /DISCORD_CLIENT_SECRET|SESSION_SECRET/);
});

test("legacy redirects stay aligned with the canonical Worker origin", () => {
  const config = readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8");
  const origin = config.match(/"APP_ORIGIN"\s*:\s*"([^"]+)"/)?.[1];
  assert.ok(origin, "Wrangler must define APP_ORIGIN");

  const netlify = readFileSync(new URL("./netlify.toml", import.meta.url), "utf8");
  const fallback = readFileSync(new URL("./netlify-redirect/index.html", import.meta.url), "utf8");
  assert.ok(netlify.includes(`to = "${origin}/:splat"`));
  assert.ok(fallback.includes(`href="${origin}/"`));
  assert.doesNotMatch(`${netlify}\n${fallback}`, /tl-boss-tracker\.mvrk-dev\.workers\.dev/);
});
