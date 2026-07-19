import test from "node:test";
import assert from "node:assert/strict";
import { DUNGEON_RESPAWN_MINUTES, ELITE_RESPAWN_MINUTES, MANUAL_REFRESH_COOLDOWN_MS, NORMAL_DEFAULT_MINUTES, SHARED_STATE_POLL_MS, canEditNextSpawn, canRefresh, clampNormalMinutes, clampZoom, createRequestGate, filterAlertRecords, formatDuration, getActiveRespawnCount, getAllNotifications, getImminentAlerts, getItemsForMode, getNextBosses, getNextBossesLabel, getRegion, getRespawnAt, getRoleCapabilities, getSharedCacheKey, getStatus, getEliteRespawnMinutes, migrateAlertPreference, migrateLegacyElites, normalizeEliteRecord, normalizeNextSpawnRecord, normalizeNormalRecord, reloadAfterRelease, resetNormalRecords, resetRecord, sortByRespawn } from "./logic.js";

test("rejects responses superseded by a newer request or invalidation", () => {
  const gate = createRequestGate();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(second), true);
  assert.equal(gate.isCurrent(first), false);
  gate.invalidate();
  assert.equal(gate.isCurrent(second), false);
});

test("releases shared mutation state before reloading after failure", async () => {
  const order = [];
  const result = await reloadAfterRelease(
    () => order.push("released"),
    async () => { order.push("reloaded"); return true; }
  );
  assert.equal(result, true);
  assert.deepEqual(order, ["released", "reloaded"]);
});

test("derives editing and session actions from guest and member roles", () => {
  assert.deepEqual(getRoleCapabilities("guest"), { canEdit: true, isOwner: false, canLeave: false });
  assert.deepEqual(getRoleCapabilities("shared", "owner"), { canEdit: true, isOwner: true, canLeave: false });
  assert.deepEqual(getRoleCapabilities("shared", "writer"), { canEdit: true, isOwner: false, canLeave: true });
  assert.deepEqual(getRoleCapabilities("shared", "reader"), { canEdit: false, isOwner: false, canLeave: true });
  assert.deepEqual(getRoleCapabilities("publicGuest"), { canEdit: false, canSuggest: true, isOwner: false, canLeave: false });
});

test("normalizes next-spawn pins and only allows editing during matching cooldown", () => {
  assert.deepEqual(normalizeNextSpawnRecord(1, { respawnAt: 123, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }), {
    id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: 123, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }]
  });
  assert.deepEqual(normalizeNextSpawnRecord(1, { respawnAt: 123, points: Array.from({ length: 8 }, () => ({ x: 1, y: 1 })) }).points, Array.from({ length: 7 }, () => ({ x: 1, y: 1 })));
  assert.equal(canEditNextSpawn({ respawnAt: 9_000 }, { respawnAt: 9_000 }, 6_000), true);
  assert.equal(canEditNextSpawn({ respawnAt: 9_000 }, { respawnAt: 8_000 }, 6_000), false);
  assert.equal(canEditNextSpawn({ respawnAt: null }, { respawnAt: null }, 6_000), false);
  assert.equal(canEditNextSpawn({ respawnAt: 5_000 }, { respawnAt: 5_000 }, 6_000), false);
});

test("migrates alert preferences and scopes alerts to all or Elite and dungeon records", () => {
  const records = [
    { id: "elite:laslan", kind: "elite" },
    { id: 1, kind: "normal", contentType: "zone" },
    { id: 101, kind: "normal", contentType: "dungeon" }
  ];
  assert.equal(migrateAlertPreference("on"), "all");
  assert.equal(migrateAlertPreference("all"), "all");
  assert.equal(migrateAlertPreference("elite-dungeon"), "elite-dungeon");
  assert.equal(migrateAlertPreference("off"), "off");
  assert.deepEqual(filterAlertRecords(records, "off"), []);
  assert.deepEqual(filterAlertRecords(records, "all").map(({ id }) => id), ["elite:laslan", 1, 101]);
  assert.deepEqual(filterAlertRecords(records, "elite-dungeon").map(({ id }) => id), ["elite:laslan", 101]);
});

test("isolates shared cache keys by both Discord user and session", () => {
  const first = getSharedCacheKey("100", "session-a");
  assert.notEqual(first, getSharedCacheKey("200", "session-a"));
  assert.notEqual(first, getSharedCacheKey("100", "session-b"));
  assert.equal(first, getSharedCacheKey("100", "session-a"));
});

test("uses regional Elite defaults and a 75-minute normal default", () => {
  assert.equal(ELITE_RESPAWN_MINUTES, 240);
  assert.equal(DUNGEON_RESPAWN_MINUTES, 360);
  assert.equal(getEliteRespawnMinutes("laslan"), 240);
  assert.equal(getEliteRespawnMinutes("stonegard"), 240);
  assert.equal(getEliteRespawnMinutes("talandre"), 360);
  assert.equal(getEliteRespawnMinutes("nix"), 360);
  assert.equal(NORMAL_DEFAULT_MINUTES, 75);
  assert.equal(getRespawnAt(1_000, ELITE_RESPAWN_MINUTES), 14_401_000);
  assert.equal(normalizeEliteRecord("laslan").respawnMinutes, 240);
  assert.equal(normalizeEliteRecord("stonegard").respawnMinutes, 240);
  assert.equal(normalizeEliteRecord("talandre").respawnMinutes, 360);
  assert.equal(normalizeEliteRecord("nix").respawnMinutes, 360);
});

test("keeps normal estimates between 75 minutes and three hours", () => {
  assert.equal(clampNormalMinutes("60"), 75);
  assert.equal(clampNormalMinutes("165"), 165);
  assert.equal(clampNormalMinutes("240"), 180);
  assert.equal(clampNormalMinutes(""), 75);
  assert.deepEqual(normalizeNormalRecord({ respawnAt: 9_000, respawnMinutes: 210 }), {
    kind: "normal", respawnAt: 9_000, respawnMinutes: 180
  });
});

test("drops the legacy 120 minute default back to 75 when the boss is unknown", () => {
  assert.deepEqual(normalizeNormalRecord({ respawnAt: null, respawnMinutes: 120 }), {
    kind: "normal", respawnAt: null, respawnMinutes: 75
  });
});

test("normalizes a territory Elite record with an editable respawn estimate", () => {
  assert.deepEqual(normalizeEliteRecord("laslan", { respawnAt: 9_000, lastLocationId: 2 }), {
    id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 9_000, lastLocationId: 2, respawnMinutes: 240
  });
  assert.deepEqual(normalizeEliteRecord("laslan", { respawnAt: 9_000, lastLocationId: 2, estimated: true }), {
    id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 9_000, lastLocationId: 2, respawnMinutes: 240, estimated: true
  });
  assert.deepEqual(normalizeEliteRecord("talandre", { respawnAt: 9_000, lastLocationId: 20, respawnMinutes: 315 }), {
    id: "elite:talandre", kind: "elite", region: "talandre", respawnAt: 9_000, lastLocationId: 20, respawnMinutes: 315
  });
  assert.equal(normalizeEliteRecord("talandre").respawnMinutes, 360);
});

test("normalizes caller-defined timer defaults", () => {
  assert.deepEqual(normalizeNormalRecord({ respawnAt: 9_000, respawnMinutes: 150 }, 240), {
    kind: "normal", respawnAt: 9_000, respawnMinutes: 240
  });
  assert.deepEqual(normalizeNormalRecord({ respawnAt: 9_000, respawnMinutes: 150, estimated: true }, 240), {
    kind: "normal", respawnAt: 9_000, respawnMinutes: 240, estimated: true
  });
});

test("limits shared-state polling and manual refreshes", () => {
  assert.equal(SHARED_STATE_POLL_MS, 120_000);
  assert.equal(MANUAL_REFRESH_COOLDOWN_MS, 15_000);
  assert.equal(canRefresh(10_000, 24_999), false);
  assert.equal(canRefresh(10_000, 25_000), true);
});

test("migrates the most recent legacy Elite death into its territory", () => {
  const items = [
    { id: 1, kind: "zone", region: "laslan" },
    { id: 2, kind: "zone", region: "laslan" },
    { id: 11, kind: "zone", region: "stonegard" }
  ];
  const remote = {
    1: { id: 1, elite: true, respawnAt: 1_000 + 180 * 60_000, respawnMinutes: 180 },
    2: { id: 2, elite: true, respawnAt: 2_000 + 180 * 60_000, respawnMinutes: 180 }
  };
  const migrated = migrateLegacyElites(items, remote);
  assert.equal(migrated.elites.laslan.respawnAt, 2_000 + 240 * 60_000);
  assert.equal(migrated.elites.laslan.lastLocationId, 2);
  assert.deepEqual(migrated.normalUpdates.map(({ id }) => id), [1, 2]);
  assert.equal(migrated.elites.stonegard.respawnAt, null);
});

test("keeps the Elite map location when migrating the new content type", () => {
  const items = [{ id: 12, region: "laslan", kind: "normal", contentType: "zone" }];
  const remote = { 12: { id: 12, elite: true, respawnAt: 10_000, respawnMinutes: 180 } };
  const migrated = migrateLegacyElites(items, remote);

  assert.equal(migrated.elites.laslan.lastLocationId, 12);
});

test("does not overwrite an existing territory Elite during migration", () => {
  const existing = { id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 99_000, lastLocationId: 1, respawnMinutes: 240 };
  const migrated = migrateLegacyElites([{ id: 1, kind: "zone", region: "laslan" }], {
    "elite:laslan": existing,
    1: { id: 1, elite: true, respawnAt: 50_000, respawnMinutes: 180 }
  });
  assert.deepEqual(migrated.elites.laslan, existing);
});

test("reports ready bosses and clamps their timer to zero", () => {
  assert.deepEqual(getStatus(5_000, 6_000), { state: "ready", ready: true, remaining: 0, elapsed: 1_000 });
});

test("expires ready bosses back to unknown after one hour", () => {
  assert.deepEqual(getStatus(5_000, 3_605_000), { state: "unknown", ready: false, remaining: 0 });
});

test("reports bosses without a timestamp as unknown", () => {
  assert.deepEqual(getStatus(null, 6_000), { state: "unknown", ready: false, remaining: 0 });
});

test("reports future respawns as cooldown", () => {
  assert.deepEqual(getStatus(9_000, 6_000), { state: "cooldown", ready: false, remaining: 3_000 });
});

test("formats a remaining duration as HH:MM:SS", () => {
  assert.equal(formatDuration(13_338_000), "03:42:18");
});

test("orders respawning, ready, then unknown bosses", () => {
  const bosses = [
    { id: 1, respawnAt: null },
    { id: 2, respawnAt: 9_000 },
    { id: 3, respawnAt: 7_000 },
    { id: 4, respawnAt: 0 }
  ];
  assert.deepEqual(sortByRespawn(bosses, 5_000).map(({ id }) => id), [3, 2, 4, 1]);
});

test("keeps map zoom between 75% and 250%", () => {
  assert.equal(clampZoom(0.5), 0.75);
  assert.equal(clampZoom(3), 2.5);
});

test("assigns bosses to the four map regions", () => {
  assert.equal(getRegion(20, 20), "laslan");
  assert.equal(getRegion(30, 70), "stonegard");
  assert.equal(getRegion(75, 25), "talandre");
  assert.equal(getRegion(75, 75), "nix");
});

test("resets one record or all normal records without touching Elites", () => {
  const records = [
    { id: 1, kind: "normal", respawnAt: 123 },
    { id: 2, kind: "normal", respawnAt: 456 },
    { id: "elite:laslan", kind: "elite", respawnAt: 789 }
  ];
  resetRecord(records[0]);
  assert.equal(records[0].respawnAt, null);
  resetNormalRecords(records);
  assert.equal(records[1].respawnAt, null);
  assert.equal(records[2].respawnAt, 789);
});

test("returns only the three closest active respawns", () => {
  const bosses = [
    { id: 1, respawnAt: null }, { id: 2, respawnAt: 9_000 },
    { id: 3, respawnAt: 7_000 }, { id: 4, respawnAt: 8_000 },
    { id: 5, respawnAt: 6_000 }, { id: 6, respawnAt: 0 }
  ];
  assert.deepEqual(getNextBosses(bosses, 5_000).map(({ id }) => id), [5, 3, 4]);
});

test("does not claim three upcoming bosses when no timer is active", () => {
  assert.equal(getNextBossesLabel(0), "No upcoming bosses");
  assert.equal(getNextBossesLabel(1), "1 upcoming boss");
  assert.equal(getNextBossesLabel(3), "3 upcoming bosses");
});

test("shows every dungeon together while open-world zones stay regional", () => {
  const items = [
    { id: 1, kind: "zone", region: "laslan" },
    { id: 2, kind: "zone", region: "stonegard" },
    { id: 101, kind: "dungeon", region: "laslan" },
    { id: 102, kind: "dungeon", region: "stonegard" }
  ];
  assert.deepEqual(getItemsForMode(items, "dungeon", "laslan").map(({ id }) => id), [101, 102]);
  assert.deepEqual(getItemsForMode(items, "zone", "laslan").map(({ id }) => id), [1]);
});

test("counts active respawns globally for notifications", () => {
  const items = [{ respawnAt: 8_000 }, { respawnAt: 9_000 }, { respawnAt: 0 }, { respawnAt: null }];
  assert.equal(getActiveRespawnCount(items, 5_000), 2);
});

test("returns every known notification with available records first", () => {
  const records = [
    { id: 1, respawnAt: 9_000 },
    { id: 2, respawnAt: null },
    { id: 3, respawnAt: 0 },
    { id: 4, respawnAt: 8_000 },
    { id: 5, respawnAt: 10_000 },
    { id: 6, respawnAt: 11_000 }
  ];
  assert.deepEqual(getAllNotifications(records, 5_000).map(({ id }) => id), [3, 4, 1, 5, 6]);
});

test("omits stale ready bosses from notifications once they become unknown", () => {
  const now = 60 * 60_000 + 5_000;
  const records = [
    { id: 1, respawnAt: 1_000 },
    { id: 2, respawnAt: now + 5_000 }
  ];
  assert.deepEqual(getAllNotifications(records, now).map(({ id }) => id), [2]);
});

test("alerts once when a boss enters the final ten minute window", () => {
  const now = 1_000_000;
  const records = [
    { id: 1, respawnAt: now + 10 * 60_000 },
    { id: 2, respawnAt: now + 10 * 60_000 + 1 },
    { id: 3, respawnAt: now - 1 },
    { id: 4, respawnAt: null }
  ];

  assert.deepEqual(getImminentAlerts(records, new Set(), now).map(({ id }) => id), [1]);
  assert.deepEqual(getImminentAlerts(records, new Set([`1:${records[0].respawnAt}`]), now), []);
});
