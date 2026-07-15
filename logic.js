export const ELITE_RESPAWN_MINUTES = 240;
export const LONG_ELITE_RESPAWN_MINUTES = 360;
export const DUNGEON_RESPAWN_MINUTES = 240;
export const SHARED_STATE_POLL_MS = 120_000;
export const MANUAL_REFRESH_COOLDOWN_MS = 15_000;
export const NORMAL_DEFAULT_MINUTES = 75;
export const NORMAL_MIN_MINUTES = 75;
export const NORMAL_MAX_MINUTES = 180;
export const READY_STALE_MS = 60 * 60 * 1000;
export const DEFAULT_NORMAL_MINUTES = NORMAL_DEFAULT_MINUTES;
export const DEFAULT_ELITE_MINUTES = ELITE_RESPAWN_MINUTES;
export const clampZoom = (scale) => Math.min(2.5, Math.max(0.75, scale));
export const canRefresh = (lastRefreshAt, now = Date.now()) => now - lastRefreshAt >= MANUAL_REFRESH_COOLDOWN_MS;
export const clampEliteMinutes = (value) => Math.min(1440, Math.max(
  1,
  Math.round(Number(value) || ELITE_RESPAWN_MINUTES)
));
export const getEliteRespawnMinutes = (region) => region === "talandre" || region === "nix" ? LONG_ELITE_RESPAWN_MINUTES : ELITE_RESPAWN_MINUTES;

export function createRequestGate() {
  let generation = 0;
  return {
    begin: () => ++generation,
    isCurrent: (request) => request === generation,
    invalidate: () => { generation += 1; }
  };
}

export async function reloadAfterRelease(release, reload) {
  release();
  return reload();
}

export const getRoleCapabilities = (mode, role) => ({
  canEdit: mode === "guest" || role === "owner" || role === "writer",
  ...(mode === "publicGuest" ? { canSuggest: role !== "writer" } : {}),
  isOwner: mode === "shared" && role === "owner",
  canLeave: mode === "shared" && (role === "reader" || role === "writer")
});

export const migrateAlertPreference = (value) => value === "on" ? "all" : ["all", "elite-dungeon"].includes(value) ? value : "off";
export const filterAlertRecords = (records, preference) => preference === "all"
  ? records
  : preference === "elite-dungeon"
    ? records.filter(({ kind, contentType }) => kind === "elite" || contentType === "dungeon")
    : [];
export const getSharedCacheKey = (userId, sessionId) => `tl-boss-tracker-cache-v1:${userId}:${sessionId}`;

export const clampNormalMinutes = (value) => Math.min(NORMAL_MAX_MINUTES, Math.max(
  NORMAL_MIN_MINUTES,
  Math.round(Number(value) || NORMAL_DEFAULT_MINUTES)
));

export const getRespawnAt = (killedAt, respawnMinutes) => killedAt + respawnMinutes * 60 * 1000;

export function normalizeNormalRecord(value = {}, fixedMinutes = null) {
  const legacyDefaultMinutes = value?.respawnAt == null && Number(value?.respawnMinutes) === 120 ? NORMAL_DEFAULT_MINUTES : value?.respawnMinutes;
  const record = {
    kind: "normal",
    respawnAt: value.respawnAt ?? null,
    respawnMinutes: fixedMinutes ?? clampNormalMinutes(legacyDefaultMinutes)
  };
  if (value.estimated === true) record.estimated = true;
  return record;
}

export function normalizeEliteRecord(region, value = {}) {
  const record = {
    id: `elite:${region}`,
    kind: "elite",
    region,
    respawnAt: value.respawnAt ?? null,
    lastLocationId: value.lastLocationId ?? null,
    respawnMinutes: clampEliteMinutes(value.respawnMinutes ?? getEliteRespawnMinutes(region))
  };
  if (value.estimated === true) record.estimated = true;
  return record;
}

export function normalizeNextSpawnRecord(bossId, value = {}) {
  return {
    id: `next:${bossId}`,
    kind: "next-spawn",
    bossId,
    respawnAt: Number.isInteger(value.respawnAt) ? value.respawnAt : null,
    points: (Array.isArray(value.points) ? value.points : [])
      .filter(({ x, y } = {}) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 100 && y >= 0 && y <= 100)
      .slice(0, 7)
      .map(({ x, y }) => ({ x, y }))
  };
}

export function canEditNextSpawn(boss, nextSpawn, now = Date.now()) {
  return getStatus(boss?.respawnAt, now).state === "cooldown" && boss.respawnAt === nextSpawn?.respawnAt;
}

export function migrateLegacyElites(items, remote = {}) {
  const regions = ["laslan", "stonegard", "talandre", "nix"];
  const legacy = items.filter((item) => {
    const value = remote[item.id];
    return value && value.respawnAt > 0 && (value.elite || (value.eliteType && value.eliteType !== "normal"));
  });
  const normalUpdates = legacy.map(({ id }) => ({ id, kind: "normal", respawnAt: null, respawnMinutes: NORMAL_DEFAULT_MINUTES }));
  const elites = Object.fromEntries(regions.map((region) => {
    const existing = remote[`elite:${region}`];
    if (existing) return [region, normalizeEliteRecord(region, existing)];
    const latest = legacy
      .filter((item) => item.region === region)
      .map((item) => {
        const value = remote[item.id];
        return { item, killedAt: value.respawnAt - (Number(value.respawnMinutes) || 180) * 60 * 1000 };
      })
      .sort((a, b) => b.killedAt - a.killedAt)[0];
    return [region, normalizeEliteRecord(region, latest ? {
      respawnAt: getRespawnAt(latest.killedAt, ELITE_RESPAWN_MINUTES),
      lastLocationId: latest.item.kind === "zone" || latest.item.contentType === "zone" ? latest.item.id : null
    } : {})];
  }));
  return { elites, normalUpdates };
}

export function resetRecord(record) {
  record.respawnAt = null;
  delete record.estimated;
}

export function resetNormalRecords(records) {
  records.filter(({ kind }) => kind === "normal").forEach(resetRecord);
}

export function getAllNotifications(records, now = Date.now()) {
  return records
    .filter(({ respawnAt }) => getStatus(respawnAt, now).state !== "unknown")
    .sort((a, b) => {
      const aReady = getStatus(a.respawnAt, now).ready;
      const bReady = getStatus(b.respawnAt, now).ready;
      return Number(bReady) - Number(aReady) || (aReady ? b.respawnAt - a.respawnAt : a.respawnAt - b.respawnAt);
    });
}

export function getImminentAlerts(records, alertedKeys = new Set(), now = Date.now(), threshold = 10 * 60 * 1000) {
  return records.filter(({ id, respawnAt }) => {
    const remaining = respawnAt == null ? 0 : respawnAt - now;
    return remaining > 0 && remaining <= threshold && !alertedKeys.has(`${id}:${respawnAt}`);
  });
}

export function getRegion(x, y) {
  if (y < 50) return x < 50 ? "laslan" : "talandre";
  return x < 55 ? "stonegard" : "nix";
}

export function getNextBosses(bosses, now = Date.now()) {
  return bosses
    .filter((boss) => getStatus(boss.respawnAt, now).state === "cooldown")
    .sort((a, b) => a.respawnAt - b.respawnAt)
    .slice(0, 3);
}

export function getNextBossesLabel(count) {
  if (count === 0) return "No upcoming bosses";
  return count === 1 ? "1 upcoming boss" : `${count} upcoming bosses`;
}

export function getItemsForMode(items, mode, region) {
  return items.filter((item) => item.kind === mode && (mode === "dungeon" || item.region === region));
}

export function getActiveRespawnCount(items, now = Date.now()) {
  return items.filter((item) => getStatus(item.respawnAt, now).state === "cooldown").length;
}

export function getStatus(respawnAt, now = Date.now()) {
  if (respawnAt == null) return { state: "unknown", ready: false, remaining: 0 };
  const remaining = Math.max(0, respawnAt - now);
  const ready = remaining === 0;
  if (!ready) return { state: "cooldown", ready, remaining };
  const elapsed = Math.max(0, now - respawnAt);
  return elapsed >= READY_STALE_MS ? { state: "unknown", ready: false, remaining: 0 } : { state: "ready", ready, remaining, elapsed };
}

export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

export function sortByRespawn(bosses, now = Date.now()) {
  return [...bosses].sort((a, b) => {
    const aState = getStatus(a.respawnAt, now).state;
    const bState = getStatus(b.respawnAt, now).state;
    const rank = { cooldown: 0, ready: 1, unknown: 2 };
    return rank[aState] - rank[bState] || (aState === "cooldown" ? a.respawnAt - b.respawnAt : a.id - b.id);
  });
}

// Legacy exports keep cached clients from failing while the new bundle rolls out.
export const getDefaultRespawnMinutes = (type) => type === "normal" ? NORMAL_DEFAULT_MINUTES : ELITE_RESPAWN_MINUTES;
export const normalizeRespawnMinutes = (value) => clampNormalMinutes(value);
export const normalizeTimerState = (value = {}) => ({ ...normalizeNormalRecord(value), elite: false, eliteType: "normal" });
export const resetRespawns = (records) => records.forEach(resetRecord);
export function setExclusiveEliteType(items, selectedId) {
  const selected = items.find(({ id }) => id === selectedId);
  return selected ? [selected] : [];
}
