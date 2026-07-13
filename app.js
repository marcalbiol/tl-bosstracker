import {
  DUNGEON_RESPAWN_MINUTES,
  ELITE_RESPAWN_MINUTES,
  MANUAL_REFRESH_COOLDOWN_MS,
  NORMAL_DEFAULT_MINUTES,
  SHARED_STATE_POLL_MS,
  canRefresh,
  clampNormalMinutes,
  clampZoom,
  formatDuration,
  getAllNotifications,
  getImminentAlerts,
  getNextBosses,
  getNextBossesLabel,
  getRespawnAt,
  getStatus,
  migrateLegacyElites,
  normalizeEliteRecord,
  normalizeNormalRecord,
  resetNormalRecords,
  resetRecord,
  sortByRespawn
} from "./logic.js";
import { DUNGEONS, REGIONS, SPAWN_OVERLAYS, ZONES } from "./zones.js";

const serverStorageKey = "tl-boss-tracker-v3";
const guestStorageKey = "tl-boss-tracker-guest-v1";
const guestModeKey = "tl-boss-tracker-session-mode";
const actorKey = "tl-boss-tracker-actor";
const overlayPreferenceKey = "tl-boss-tracker-spawn-overlay";
const pendingKey = "tl-boss-tracker-pending-v3";
const legacyStorageKey = "respawn-atlas-zones-v2";
const alertPreferenceKey = "tl-boss-tracker-alerts";
const alertedSpawnKey = "tl-boss-tracker-alerted-spawns";
const regionKeys = Object.keys(REGIONS);
const readStorage = (key) => {
  try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; }
};
let sessionMode = localStorage.getItem(guestModeKey) === "guest" ? "guest" : "server";
const saved = readStorage(sessionMode === "guest" ? guestStorageKey : serverStorageKey);
const legacySaved = readStorage(legacyStorageKey);
const pending = readStorage(pendingKey);
const actorId = localStorage.getItem(actorKey) || crypto.randomUUID();
localStorage.setItem(actorKey, actorId);
let spawnOverlayVisible = localStorage.getItem(overlayPreferenceKey) !== "off";
const normalizedBossRecord = (boss, value) => normalizeNormalRecord(value, boss.contentType === "dungeon" ? DUNGEON_RESPAWN_MINUTES : null);
const normalizeOverlayRecord = (region, value) => ({
  id: `overlay:${region}`,
  kind: "overlay",
  region,
  points: (Array.isArray(value?.points) ? value.points : (SPAWN_OVERLAYS[region] || []))
    .filter(({ x, y } = {}) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 100 && y >= 0 && y <= 100)
    .slice(0, 200)
    .map(({ x, y }) => ({ x, y }))
});

const normalBosses = [
  ...ZONES.map((item) => ({ ...item, contentType: "zone" })),
  ...DUNGEONS.map((item) => ({ ...item, contentType: "dungeon" }))
].map((item) => ({ ...item, ...normalizedBossRecord(item, saved[item.id] ?? legacySaved[item.id]) }));

const eliteTerritories = regionKeys.map((region) => ({
  name: `${REGIONS[region].label} Elite`,
  ...normalizeEliteRecord(region, saved[`elite:${region}`])
}));
const spawnOverlays = regionKeys.map((region) => normalizeOverlayRecord(region, saved[`overlay:${region}`]));

let trackerMode = "elite";
let contentMode = "zone";
let regionFilter = "laslan";
let normalFilter = "all";
let selectedNormalId = 1;
let hoveredId = null;
let authorized = false;
let initialized = false;
let toastTimer;
let renderTimer;
let pollTimer;
let timeTarget;
let lastSharedSyncAt = 0;
let lastManualRefreshAt = 0;
let loadingSharedState = false;
let spawnAlertsEnabled = localStorage.getItem(alertPreferenceKey) === "on";
let alertedSpawns = new Set(Object.keys(readStorage(alertedSpawnKey)));
let audioContext;
let view = { scale: 1, x: 0, y: 0 };
let overlayEditing = false;

const $ = (selector) => document.querySelector(selector);
const elements = {
  authGate: $("#authGate"), authForm: $("#authForm"), guestLogin: $("#guestLogin"), pinInput: $("#pinInput"), authError: $("#authError"), appRoot: $("#appRoot"),
  markers: $("#markers"), spawnOverlay: $("#spawnOverlay"), toggleSpawnOverlay: $("#toggleSpawnOverlay"), editSpawnOverlay: $("#editSpawnOverlay"), restoreSpawnOverlay: $("#restoreSpawnOverlay"), overlayEditor: $("#overlayEditor"), mapImage: $("#mapImage"), mapStage: $("#mapStage"), mapViewport: $("#mapViewport"),
  dungeonBoard: $("#dungeonBoard"), zoomControls: $("#zoomControls"), mapLegend: $("#mapLegend"),
  eliteView: $("#eliteView"), normalView: $("#normalView"), eliteCards: $("#eliteCards"), eliteName: $("#eliteName"),
  eliteStatus: $("#eliteStatus"), eliteCountdown: $("#eliteCountdown"), eliteLocation: $("#eliteLocation"), eliteRespawnTime: $("#eliteRespawnTime"),
  bossName: $("#bossName"), bossStatus: $("#bossStatus"), countdown: $("#countdown"), normalMinutes: $("#normalMinutes"),
  normalSelectionLabel: $("#normalSelectionLabel"), respawnTime: $("#respawnTime"), regionNav: $("#regionNav"),
  nextTitle: $("#nextTitle"), nextBosses: $("#nextBosses"), listTitle: $("#listTitle"), bossCount: $("#bossCount"), bossList: $("#bossList"),
  notificationToggle: $("#notificationToggle"), notificationPanel: $("#notificationPanel"), notificationCount: $("#notificationCount"), notificationList: $("#notificationList"),
  spawnAlertToggle: $("#spawnAlertToggle"),
  manualRefresh: $("#manualRefresh"), sessionLabel: $("#sessionLabel"), switchSession: $("#switchSession"), timeDialog: $("#timeDialog"), timeDialogTitle: $("#timeDialogTitle"), timeDialogText: $("#timeDialogText"),
  respawnInput: $("#respawnInput"), toast: $("#toast")
};

const normalPayload = ({ id, respawnAt, respawnMinutes }) => ({ id, kind: "normal", respawnAt, respawnMinutes });
const elitePayload = ({ id, region, respawnAt, lastLocationId }) => ({ id, kind: "elite", region, respawnAt, lastLocationId });
const overlayPayload = ({ id, region, points }) => ({ id, kind: "overlay", region, points });
const payloadFor = (record) => record.kind === "elite" ? elitePayload(record) : record.kind === "overlay" ? overlayPayload(record) : normalPayload(record);

function applyStoredState(values = {}) {
  normalBosses.forEach((boss) => Object.assign(boss, normalizedBossRecord(boss, values[boss.id])));
  eliteTerritories.forEach((elite) => {
    Object.assign(elite, normalizeEliteRecord(elite.region, values[elite.id]));
    elite.name = `${REGIONS[elite.region].label} Elite`;
  });
  spawnOverlays.forEach((overlay) => Object.assign(overlay, normalizeOverlayRecord(overlay.region, values[overlay.id])));
}

function persistLocal() {
  const records = [...normalBosses, ...eliteTerritories, ...spawnOverlays];
  localStorage.setItem(sessionMode === "guest" ? guestStorageKey : serverStorageKey, JSON.stringify(Object.fromEntries(records.map((record) => [record.id, payloadFor(record)]))));
}

function savePending() {
  localStorage.setItem(pendingKey, JSON.stringify(pending));
}

function setSyncState(state) {
  if (!elements.syncState) return;
  const labels = { synced: "Synced for everyone", syncing: "Syncing changes", offline: "Saved locally — sync pending" };
  elements.syncState.className = `save-state ${state}`;
  elements.syncState.innerHTML = `<span></span> ${labels[state]}`;
}

function recordLabel(record) {
  return record.kind === "elite" ? `${REGIONS[record.region].label} Elite` : record.name;
}

function renderSpawnAlertToggle() {
  elements.spawnAlertToggle.setAttribute("aria-pressed", String(spawnAlertsEnabled));
  elements.spawnAlertToggle.title = `${spawnAlertsEnabled ? "Disable" : "Enable"} 10 minute spawn alerts`;
  elements.spawnAlertToggle.querySelector("small").textContent = spawnAlertsEnabled ? "On" : "Off";
}

function playSpawnSound() {
  const AudioEngine = window.AudioContext || window.webkitAudioContext;
  if (!AudioEngine) return;
  audioContext ||= new AudioEngine();
  if (audioContext.state === "suspended") audioContext.resume();
  const start = audioContext.currentTime;
  [0, 0.18].forEach((offset, index) => {
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = index ? 880 : 660;
    gain.gain.setValueAtTime(0.0001, start + offset);
    gain.gain.exponentialRampToValueAtTime(0.16, start + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.14);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start(start + offset);
    oscillator.stop(start + offset + 0.15);
  });
}

function checkSpawnAlerts(now = Date.now()) {
  if (!spawnAlertsEnabled || !authorized) return;
  const due = getImminentAlerts([...eliteTerritories, ...normalBosses], alertedSpawns, now);
  due.forEach((record) => {
    const key = `${record.id}:${record.respawnAt}`;
    alertedSpawns.add(key);
    const message = `${recordLabel(record)} spawns in ${formatDuration(record.respawnAt - now)}`;
    playSpawnSound();
    notify(message);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("Boss spawning soon", { body: message, tag: `boss-${key}` });
    }
  });
  if (due.length) {
    const recent = [...alertedSpawns].slice(-200);
    alertedSpawns = new Set(recent);
    localStorage.setItem(alertedSpawnKey, JSON.stringify(Object.fromEntries(recent.map((key) => [key, true]))));
  }
}

function lockTracker(message = "") {
  authorized = false;
  clearInterval(renderTimer);
  clearInterval(pollTimer);
  initialized = false;
  elements.appRoot.hidden = true;
  elements.authGate.hidden = false;
  elements.authError.textContent = message;
  elements.pinInput.value = "";
  elements.pinInput.focus();
}

async function syncUpdate(id) {
  const payload = pending[id];
  if (!payload || !authorized || sessionMode === "guest") return;
  setSyncState("syncing");
  try {
    const response = await fetch("/api/state", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Tracker-Actor": actorId, "X-Tracker-Action": payload.auditAction || "update" },
      body: JSON.stringify(payload)
    });
    if (response.status === 401) return lockTracker("Session expired. Enter the PIN again.");
    if (!response.ok) throw new Error("Sync failed");
    if (JSON.stringify(pending[id]) === JSON.stringify(payload)) delete pending[id];
    savePending();
    setSyncState(Object.keys(pending).length ? "syncing" : "synced");
  } catch {
    setSyncState("offline");
  }
}

function persist(record, auditAction = "update") {
  persistLocal();
  if (sessionMode === "guest") return;
  pending[record.id] = { ...payloadFor(record), auditAction };
  savePending();
  syncUpdate(record.id);
}

function queueMigration(record) {
  pending[record.id] = { ...payloadFor(record), auditAction: "migration" };
}

async function loadSharedState() {
  if (!authorized || loadingSharedState || sessionMode === "guest") return false;
  loadingSharedState = true;
  setSyncState("syncing");
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    if (response.status === 401) return lockTracker("Session expired. Enter the PIN again.");
    if (!response.ok) throw new Error("Shared state failed");
    const remote = await response.json();
    const serverLocal = readStorage(serverStorageKey);
    const combined = { ...legacySaved, ...serverLocal, ...remote };
    const migration = migrateLegacyElites(normalBosses, combined);
    const migratedNormals = new Map(migration.normalUpdates.map((record) => [record.id, record]));

    normalBosses.forEach((boss) => {
      if (pending[boss.id]) Object.assign(boss, normalizedBossRecord(boss, pending[boss.id]));
      else if (migratedNormals.has(boss.id)) {
        Object.assign(boss, normalizedBossRecord(boss, migratedNormals.get(boss.id)));
        queueMigration(boss);
      } else if (combined[boss.id]) Object.assign(boss, normalizedBossRecord(boss, combined[boss.id]));
      if (!remote[boss.id] && (serverLocal[boss.id] || legacySaved[boss.id]) && !pending[boss.id]) queueMigration(boss);
    });

    eliteTerritories.forEach((elite) => {
      const value = pending[elite.id] ?? migration.elites[elite.region];
      Object.assign(elite, normalizeEliteRecord(elite.region, value));
      elite.name = `${REGIONS[elite.region].label} Elite`;
      if (!remote[elite.id] && !pending[elite.id]) queueMigration(elite);
    });

    spawnOverlays.forEach((overlay) => {
      const value = pending[overlay.id] ?? remote[overlay.id] ?? serverLocal[overlay.id];
      Object.assign(overlay, normalizeOverlayRecord(overlay.region, value));
    });

    persistLocal();
    savePending();
    lastSharedSyncAt = Date.now();
    render();
    const queued = Object.keys(pending);
    if (queued.length) queued.forEach(syncUpdate);
    else setSyncState("synced");
    return true;
  } catch {
    setSyncState("offline");
    render();
    return false;
  } finally {
    loadingSharedState = false;
  }
}

function notify(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.add("is-visible");
  toastTimer = setTimeout(() => elements.toast.classList.remove("is-visible"), 2400);
}

const selectedElite = () => eliteTerritories.find(({ region }) => region === regionFilter);
const selectedBoss = () => normalBosses.find(({ id }) => id === selectedNormalId);
const selectedOverlay = () => spawnOverlays.find(({ region }) => region === regionFilter);
const currentNormalBosses = () => normalBosses.filter((boss) => boss.contentType === contentMode && (contentMode === "dungeon" || boss.region === regionFilter));
const visibleNormalBosses = (now) => currentNormalBosses().filter((boss) => normalFilter === "all" || getStatus(boss.respawnAt, now).state === normalFilter);

function formatClock(timestamp) {
  return new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit" }).format(timestamp);
}

function statusLabel(status) {
  return status.state === "unknown" ? "Unknown" : status.ready ? `Available for ${formatDuration(status.elapsed)}` : "Respawning";
}

const statusTime = (status) => status.state === "unknown" ? "--:--:--" : formatDuration(status.ready ? status.elapsed : status.remaining);

function setRegionMap(focusLocation = false) {
  const region = REGIONS[regionFilter];
  elements.mapImage.src = new URL(region.map, import.meta.url).href;
  elements.mapImage.alt = `${region.label} boss map`;
  view = { scale: focusLocation ? 1.15 : 1, x: 0, y: 0 };
  fitMap();
  applyView();
}

function fitMap() {
  const region = REGIONS[regionFilter];
  const maxWidth = elements.mapViewport.clientWidth * .96;
  const maxHeight = elements.mapViewport.clientHeight * .96;
  const ratio = region.width / region.height;
  let width = maxWidth;
  let height = width / ratio;
  if (height > maxHeight) {
    height = maxHeight;
    width = height * ratio;
  }
  elements.mapStage.style.width = `${width}px`;
  elements.mapStage.style.height = `${height}px`;
}

function applyView() {
  elements.mapStage.style.transform = `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px)) scale(${view.scale})`;
}

function setMapSurface() {
  const showDungeons = trackerMode === "dungeon";
  if (showDungeons) overlayEditing = false;
  elements.mapStage.hidden = showDungeons;
  elements.dungeonBoard.hidden = !showDungeons;
  elements.zoomControls.hidden = showDungeons;
  elements.overlayEditor.hidden = showDungeons;
  elements.mapLegend.hidden = showDungeons;
  if (!showDungeons) setRegionMap(trackerMode === "elite" && selectedElite().lastLocationId !== null);
  renderSpawnOverlay();
}

function renderSpawnOverlay() {
  const overlay = selectedOverlay();
  elements.spawnOverlay.hidden = !spawnOverlayVisible;
  elements.spawnOverlay.innerHTML = (overlay?.points || []).map(({ x, y }, index) => `<button type="button" class="spawn-point" data-overlay-index="${index}" style="left:${x}%;top:${y}%" aria-label="Remove approximate boss location">☠</button>`).join("");
  elements.spawnOverlay.setAttribute("aria-hidden", String(!overlayEditing));
  elements.mapStage.classList.toggle("is-editing", overlayEditing);
  elements.toggleSpawnOverlay.setAttribute("aria-pressed", String(spawnOverlayVisible));
  elements.toggleSpawnOverlay.setAttribute("aria-label", `${spawnOverlayVisible ? "Hide" : "Show"} approximate boss locations`);
  elements.editSpawnOverlay.setAttribute("aria-pressed", String(overlayEditing));
  elements.editSpawnOverlay.textContent = overlayEditing ? "Done editing" : "Edit locations";
  elements.restoreSpawnOverlay.hidden = !overlayEditing;
}

function renderMarkers(now) {
  if (trackerMode === "elite") {
    const elite = selectedElite();
    elements.markers.innerHTML = ZONES.filter(({ region }) => region === regionFilter).map((zone) => {
      const location = zone.id === elite.lastLocationId ? " is-elite-location" : "";
      return `<button class="boss-marker unknown${location}" style="left:${zone.x}%;top:${zone.y}%" data-id="${zone.id}" aria-label="${zone.name}${location ? ", last Elite location" : ""}"><span></span></button>`;
    }).join("");
    return;
  }
  elements.markers.innerHTML = contentMode === "zone" ? currentNormalBosses().map((boss) => {
    const status = getStatus(boss.respawnAt, now);
    const selected = boss.id === selectedNormalId ? " is-selected" : "";
    const hidden = normalFilter === "all" || normalFilter === status.state ? "" : " is-hidden";
    const label = status.state === "unknown" ? "unknown" : status.ready ? "available" : formatDuration(status.remaining);
    return `<button class="boss-marker ${status.state}${selected}${hidden}" style="left:${boss.x}%;top:${boss.y}%" data-id="${boss.id}" aria-label="${boss.name}, ${label}"><span></span></button>`;
  }).join("") : "";
}

function renderElite(now) {
  elements.eliteCards.innerHTML = eliteTerritories.map((elite) => {
    const status = getStatus(elite.respawnAt, now);
    const lastLocation = ZONES.find(({ id }) => id === elite.lastLocationId)?.name ?? "No location recorded";
    return `<button class="elite-card ${status.state}${elite.region === regionFilter ? " is-active" : ""}" data-region="${elite.region}"><header><h3>${REGIONS[elite.region].label}</h3><span class="elite-state">${statusLabel(status)}</span></header><time>${statusTime(status)}</time><small>${lastLocation}</small></button>`;
  }).join("");

  const elite = selectedElite();
  const status = getStatus(elite.respawnAt, now);
  elements.eliteName.textContent = elite.name;
  elements.eliteStatus.textContent = statusLabel(status);
  elements.eliteStatus.className = `status ${status.state}`;
  elements.eliteCountdown.textContent = statusTime(status);
  elements.eliteRespawnTime.textContent = status.state === "unknown" ? "No kill time recorded" : status.ready ? `Spawned ${formatDuration(status.elapsed)} ago — may already be defeated` : `Expected at ${formatClock(elite.respawnAt)}`;
  const options = ZONES.filter(({ region }) => region === regionFilter);
  elements.eliteLocation.innerHTML = `<option value="">Choose a boss location</option>` + options.map(({ id, name }) => `<option value="${id}">${name}</option>`).join("");
  elements.eliteLocation.value = elite.lastLocationId ?? "";
  renderMarkers(now);
}

function renderDungeonBoard(now) {
  if (trackerMode !== "dungeon") return;
  const cards = visibleNormalBosses(now);
  elements.dungeonBoard.innerHTML = `<header><div><p class="eyebrow">Confirmed 4 hour cycle</p><h2>Dungeons</h2></div><span>${cards.length} shown</span></header><div class="dungeon-grid">` + cards.map((boss) => {
    const status = getStatus(boss.respawnAt, now);
    const stateText = status.state === "unknown" ? "Unknown" : status.ready ? `Available for ${formatDuration(status.elapsed)}` : formatDuration(status.remaining);
    return `<button data-id="${boss.id}" class="dungeon-card ${status.state}${boss.id === selectedNormalId ? " is-selected" : ""}"><small>${REGIONS[boss.region].label} · Dungeon</small><strong>${boss.name}</strong><time>${stateText}</time></button>`;
  }).join("") + "</div>";
}

function renderNormal(now) {
  let boss = selectedBoss();
  const available = currentNormalBosses();
  if (!boss || !available.some(({ id }) => id === boss.id)) {
    selectedNormalId = available[0]?.id;
    boss = selectedBoss();
  }
  if (!boss) return;
  const status = getStatus(boss.respawnAt, now);
  elements.bossName.textContent = boss.name;
  elements.bossStatus.textContent = statusLabel(status);
  elements.bossStatus.className = `status ${status.state}`;
  elements.normalSelectionLabel.textContent = contentMode === "zone" ? "Selected boss" : "Selected dungeon";
  elements.countdown.textContent = statusTime(status);
  if (document.activeElement !== elements.normalMinutes) elements.normalMinutes.value = boss.respawnMinutes;
  elements.normalMinutes.disabled = boss.contentType === "dungeon";
  elements.respawnTime.textContent = status.state === "unknown" ? "No kill time recorded" : status.ready ? `Spawned ${formatDuration(status.elapsed)} ago — may already be defeated` : `Estimated at ${formatClock(boss.respawnAt)}`;
  elements.listTitle.textContent = contentMode === "zone" ? "Boss locations" : "Dungeons";

  const visible = visibleNormalBosses(now);
  const ordered = sortByRespawn(visible, now);
  elements.bossCount.textContent = `${ordered.length} / ${available.length}`;
  elements.bossList.innerHTML = `<li class="region-heading">${contentMode === "dungeon" ? "All dungeons" : REGIONS[regionFilter].label}</li>` + ordered.map((item, index) => {
    const itemStatus = getStatus(item.respawnAt, now);
    const stateText = itemStatus.state === "unknown" ? "Unknown" : itemStatus.ready ? `Available for ${formatDuration(itemStatus.elapsed)}` : formatDuration(itemStatus.remaining);
    return `<li><button data-id="${item.id}" class="${item.id === selectedNormalId ? "is-selected" : ""}"><span class="rank">${index + 1}</span><span class="list-state ${itemStatus.state}"></span><strong>${item.name}</strong><time>${stateText}</time></button></li>`;
  }).join("");

  const next = getNextBosses(available, now);
  elements.nextTitle.textContent = getNextBossesLabel(next.length);
  elements.nextBosses.innerHTML = next.length ? next.map((item) => `<button data-id="${item.id}"><strong>${item.name}</strong><small>${REGIONS[item.region].label}</small><time>${formatDuration(getStatus(item.respawnAt, now).remaining)}</time></button>`).join("") : "<p>Start a normal timer to see upcoming bosses.</p>";
  renderMarkers(now);
  renderDungeonBoard(now);
}

function renderNotifications(now) {
  const records = getAllNotifications([...eliteTerritories, ...normalBosses], now);
  elements.notificationCount.textContent = records.length;
  elements.notificationList.innerHTML = records.length ? records.map((record) => {
    const status = getStatus(record.respawnAt, now);
    const isElite = record.kind === "elite";
    const title = recordLabel(record);
    const context = isElite ? "Elite territory · confirmed 4h" : record.contentType === "dungeon" ? "Dungeon · confirmed 4h" : `${REGIONS[record.region].label} · normal estimate`;
    return `<button class="notification-record" data-record-id="${record.id}"><span class="list-state ${status.state}"></span><span><strong>${title}</strong><small>${context}</small></span><time>${status.ready ? `AVAILABLE +${formatDuration(status.elapsed)}` : formatDuration(status.remaining)}</time></button>`;
  }).join("") : "<p>No records yet.</p>";
}

function render(now = Date.now()) {
  if (!authorized) return;
  document.querySelectorAll(".tracker-tab").forEach((button) => button.classList.toggle("is-active", button.dataset.tracker === trackerMode));
  elements.eliteView.hidden = trackerMode !== "elite";
  elements.normalView.hidden = trackerMode === "elite";
  elements.regionNav.hidden = trackerMode === "dungeon";
  document.querySelectorAll(".region-button").forEach((button) => button.classList.toggle("is-active", button.dataset.region === regionFilter));
  if (trackerMode === "elite") renderElite(now);
  else renderNormal(now);
  renderNotifications(now);
  renderSpawnAlertToggle();
  checkSpawnAlerts(now);
}

async function showTracker() {
  authorized = true;
  elements.authGate.hidden = true;
  elements.appRoot.hidden = false;
  elements.authError.textContent = "";
  elements.sessionLabel.textContent = sessionMode === "guest" ? "Guest · This browser" : "Server: Indomitable";
  elements.manualRefresh.hidden = sessionMode === "guest";
  setMapSurface();
  if (!initialized) {
    initialized = true;
    renderTimer = setInterval(() => render(), 1000);
    pollTimer = setInterval(() => {
      if (!document.hidden) loadSharedState();
    }, SHARED_STATE_POLL_MS);
  }
  render();
  await loadSharedState();
}

async function checkAuth() {
  if (sessionMode === "guest") return showTracker();
  try {
    const response = await fetch("/api/auth", { cache: "no-store" });
    const result = await response.json();
    if (result.authorized) return showTracker();
  } catch { /* Gate remains visible. */ }
  lockTracker();
}

elements.authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  elements.authError.textContent = "Checking PIN…";
  try {
    const response = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: elements.pinInput.value })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Access failed");
    sessionMode = "server";
    localStorage.removeItem(guestModeKey);
    applyStoredState(readStorage(serverStorageKey));
    await showTracker();
  } catch (error) {
    elements.authError.textContent = error instanceof Error ? error.message : "Access failed";
    elements.pinInput.select();
  }
});

elements.guestLogin.addEventListener("click", async () => {
  sessionMode = "guest";
  localStorage.setItem(guestModeKey, "guest");
  applyStoredState(readStorage(guestStorageKey));
  await showTracker();
});

elements.switchSession.addEventListener("click", () => {
  localStorage.removeItem(guestModeKey);
  sessionMode = "server";
  lockTracker();
});

document.querySelectorAll(".tracker-tab").forEach((button) => button.addEventListener("click", () => {
  trackerMode = button.dataset.tracker;
  contentMode = trackerMode === "dungeon" ? "dungeon" : "zone";
  if (trackerMode !== "elite") selectedNormalId = currentNormalBosses()[0]?.id;
  setMapSurface();
  render();
}));

elements.eliteCards.addEventListener("click", (event) => {
  const card = event.target.closest("[data-region]");
  if (!card) return;
  regionFilter = card.dataset.region;
  setMapSurface();
  render();
});

elements.regionNav.addEventListener("click", (event) => {
  const button = event.target.closest("[data-region]");
  if (!button) return;
  regionFilter = button.dataset.region;
  if (contentMode === "zone") selectedNormalId = currentNormalBosses()[0]?.id;
  setMapSurface();
  render();
});

$("#normalFilter").addEventListener("change", (event) => {
  normalFilter = event.target.value;
  render();
});

function selectNormal(event) {
  const item = event.target.closest("[data-id]");
  if (!item) return;
  selectedNormalId = Number(item.dataset.id);
  render();
}

[elements.bossList, elements.nextBosses, elements.dungeonBoard].forEach((container) => container.addEventListener("click", selectNormal));

elements.markers.addEventListener("click", (event) => {
  const marker = event.target.closest("[data-id]");
  if (!marker) return;
  const id = Number(marker.dataset.id);
  if (trackerMode === "elite") {
    const elite = selectedElite();
    elite.lastLocationId = id;
    persist(elite, "set-elite-location");
    notify(`${ZONES.find((zone) => zone.id === id)?.name}: saved as last Elite location`);
  } else selectedNormalId = id;
  render();
});

elements.eliteLocation.addEventListener("change", (event) => {
  const elite = selectedElite();
  elite.lastLocationId = event.target.value ? Number(event.target.value) : null;
  persist(elite, "set-elite-location");
  render();
});

$("#killElite").addEventListener("click", () => {
  const elite = selectedElite();
  if (!elite.lastLocationId) {
    notify("Choose the defeated Elite location first.");
    elements.eliteLocation.focus();
    return;
  }
  if (elite.respawnAt !== null && !confirm(`Restart the ${REGIONS[elite.region].label} Elite timer from now?`)) return;
  elite.respawnAt = getRespawnAt(Date.now(), ELITE_RESPAWN_MINUTES);
  persist(elite, "start-elite-timer");
  render();
  notify(`${REGIONS[elite.region].label} Elite: confirmed 4 hour timer started`);
});

$("#killBoss").addEventListener("click", () => {
  const boss = selectedBoss();
  if (boss.respawnAt !== null && !confirm(`Restart the ${boss.name} estimate from now?`)) return;
  boss.respawnAt = getRespawnAt(Date.now(), boss.respawnMinutes);
  persist(boss, "start-boss-timer");
  render();
  notify(`${boss.name}: ${boss.respawnMinutes} minute estimate started`);
});

elements.normalMinutes.addEventListener("input", (event) => {
  selectedBoss().respawnMinutes = clampNormalMinutes(event.target.value);
  render();
});
elements.normalMinutes.addEventListener("change", () => persist(selectedBoss(), "change-respawn-estimate"));

$("#resetElite").addEventListener("click", () => {
  const elite = selectedElite();
  if (!confirm(`Reset only the ${REGIONS[elite.region].label} Elite timer to Unknown?`)) return;
  resetRecord(elite);
  persist(elite, "reset-elite");
  render();
  notify(`${REGIONS[elite.region].label} Elite reset`);
});

$("#resetBoss").addEventListener("click", () => {
  const boss = selectedBoss();
  if (!confirm(`Reset only ${boss.name} to Unknown?`)) return;
  resetRecord(boss);
  persist(boss, "reset-boss");
  render();
  notify(`${boss.name} reset`);
});

$("#resetNormalTimers").addEventListener("click", () => {
  if (!confirm("Reset every normal boss and dungeon timer to Unknown? Elite timers will not change.")) return;
  resetNormalRecords(normalBosses);
  normalBosses.forEach((record) => persist(record, "reset-all-normal"));
  render();
  notify("All normal timers reset");
});

function openTimeDialog(type) {
  const record = type === "elite" ? selectedElite() : selectedBoss();
  if (type === "elite" && !record.lastLocationId) {
    notify("Choose the defeated Elite location first.");
    elements.eliteLocation.focus();
    return;
  }
  const minutes = type === "elite" ? ELITE_RESPAWN_MINUTES : record.respawnMinutes;
  const killedAt = record.respawnAt !== null ? record.respawnAt - minutes * 60 * 1000 : Date.now();
  elements.respawnInput.value = new Date(killedAt - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  elements.timeDialogTitle.textContent = type === "elite" ? "Enter Elite kill time" : record.contentType === "dungeon" ? "Enter dungeon boss kill time" : "Enter normal boss kill time";
  elements.timeDialogText.textContent = type === "elite" ? "The fixed 4 hour Elite respawn will be calculated from this time." : record.contentType === "dungeon" ? "The fixed 4 hour dungeon respawn will be calculated from this time." : `The ${record.respawnMinutes} minute estimate will be calculated from this time.`;
  timeTarget = { type, id: record.id };
  elements.timeDialog.showModal();
}

$("#editEliteTime").addEventListener("click", () => openTimeDialog("elite"));
$("#editTime").addEventListener("click", () => openTimeDialog("normal"));
$("#saveTime").addEventListener("click", (event) => {
  if (!elements.respawnInput.value || !timeTarget) return;
  event.preventDefault();
  const record = timeTarget.type === "elite" ? eliteTerritories.find(({ id }) => id === timeTarget.id) : normalBosses.find(({ id }) => id === timeTarget.id);
  const minutes = timeTarget.type === "elite" ? ELITE_RESPAWN_MINUTES : record.respawnMinutes;
  record.respawnAt = getRespawnAt(new Date(elements.respawnInput.value).getTime(), minutes);
  persist(record, "set-manual-kill-time");
  elements.timeDialog.close();
  render();
  notify("Kill time saved");
});

elements.notificationToggle.addEventListener("click", () => {
  const open = elements.notificationPanel.hidden;
  elements.notificationPanel.hidden = !open;
  elements.notificationToggle.setAttribute("aria-expanded", String(open));
});

elements.manualRefresh.addEventListener("click", async () => {
  const now = Date.now();
  if (!canRefresh(lastManualRefreshAt, now)) return;
  lastManualRefreshAt = now;
  elements.manualRefresh.disabled = true;
  elements.manualRefresh.querySelector("span").textContent = "Refreshing…";
  const refreshed = await loadSharedState();
  notify(refreshed ? "Shared timers refreshed" : "Could not refresh shared timers");
  setTimeout(() => {
    elements.manualRefresh.disabled = false;
    elements.manualRefresh.querySelector("span").textContent = "Refresh";
  }, Math.max(0, MANUAL_REFRESH_COOLDOWN_MS - (Date.now() - now)));
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastSharedSyncAt >= SHARED_STATE_POLL_MS) loadSharedState();
});

elements.spawnAlertToggle.addEventListener("click", async () => {
  spawnAlertsEnabled = !spawnAlertsEnabled;
  localStorage.setItem(alertPreferenceKey, spawnAlertsEnabled ? "on" : "off");
  if (spawnAlertsEnabled) {
    const AudioEngine = window.AudioContext || window.webkitAudioContext;
    if (AudioEngine) {
      audioContext ||= new AudioEngine();
      await audioContext.resume();
    }
    if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
    notify("10 minute spawn alerts enabled");
    checkSpawnAlerts();
  } else notify("Spawn alerts disabled");
  renderSpawnAlertToggle();
});

elements.notificationList.addEventListener("click", (event) => {
  const item = event.target.closest("[data-record-id]");
  if (!item) return;
  const id = item.dataset.recordId;
  if (id.startsWith("elite:")) {
    trackerMode = "elite";
    regionFilter = id.slice(6);
    contentMode = "zone";
  } else {
    const boss = normalBosses.find((record) => record.id === Number(id));
    trackerMode = boss.contentType === "dungeon" ? "dungeon" : "normal";
    contentMode = boss.contentType;
    regionFilter = boss.region;
    selectedNormalId = boss.id;
  }
  elements.notificationPanel.hidden = true;
  elements.notificationToggle.setAttribute("aria-expanded", "false");
  setMapSurface();
  render();
});

document.addEventListener("click", (event) => {
  if (event.target.closest(".notifications")) return;
  elements.notificationPanel.hidden = true;
  elements.notificationToggle.setAttribute("aria-expanded", "false");
});

function zoom(delta) {
  view.scale = clampZoom(view.scale + delta);
  if (view.scale <= 1) view.x = view.y = 0;
  applyView();
}
$("#zoomIn").addEventListener("click", () => zoom(.25));
$("#zoomOut").addEventListener("click", () => zoom(-.25));
$("#resetView").addEventListener("click", () => { view = { scale: 1, x: 0, y: 0 }; applyView(); });
elements.toggleSpawnOverlay.addEventListener("click", () => {
  spawnOverlayVisible = !spawnOverlayVisible;
  localStorage.setItem(overlayPreferenceKey, spawnOverlayVisible ? "on" : "off");
  renderSpawnOverlay();
});
elements.editSpawnOverlay.addEventListener("click", () => {
  overlayEditing = !overlayEditing;
  if (overlayEditing) {
    spawnOverlayVisible = true;
    localStorage.setItem(overlayPreferenceKey, "on");
  }
  renderSpawnOverlay();
});
elements.restoreSpawnOverlay.addEventListener("click", () => {
  const overlay = selectedOverlay();
  overlay.points = (SPAWN_OVERLAYS[regionFilter] || []).map(({ x, y }) => ({ x, y }));
  persist(overlay, "restore-spawn-locations");
  renderSpawnOverlay();
  notify(`${REGIONS[regionFilter].label} locations restored`);
});
elements.mapStage.addEventListener("click", (event) => {
  if (!overlayEditing) return;
  const overlay = selectedOverlay();
  const point = event.target.closest(".spawn-point");
  if (point) {
    overlay.points.splice(Number(point.dataset.overlayIndex), 1);
    persist(overlay, "remove-spawn-location");
  } else {
    if (overlay.points.length >= 200) return notify("Location limit reached");
    const rect = elements.mapStage.getBoundingClientRect();
    const x = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100));
    const y = Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100));
    overlay.points.push({ x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 });
    persist(overlay, "add-spawn-location");
  }
  renderSpawnOverlay();
});
elements.mapViewport.addEventListener("wheel", (event) => { event.preventDefault(); zoom(event.deltaY < 0 ? .15 : -.15); }, { passive: false });

let drag;
elements.mapViewport.addEventListener("pointerdown", (event) => {
  if (overlayEditing || event.target.closest("button")) return;
  drag = { x: event.clientX - view.x, y: event.clientY - view.y };
  elements.mapViewport.setPointerCapture(event.pointerId);
});
elements.mapViewport.addEventListener("pointermove", (event) => {
  if (!drag || view.scale <= 1) return;
  view.x = event.clientX - drag.x;
  view.y = event.clientY - drag.y;
  applyView();
});
elements.mapViewport.addEventListener("pointerup", () => { drag = null; });
window.addEventListener("resize", () => { if (!elements.mapStage.hidden) fitMap(); applyView(); });

checkAuth();
