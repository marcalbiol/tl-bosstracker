import {
  DUNGEON_RESPAWN_MINUTES,
  ELITE_RESPAWN_MINUTES,
  MANUAL_REFRESH_COOLDOWN_MS,
  NORMAL_DEFAULT_MINUTES,
  SHARED_STATE_POLL_MS,
  canRefresh,
  clampEliteMinutes,
  clampNormalMinutes,
  clampZoom,
  createRequestGate,
  filterAlertRecords,
  formatDuration,
  getAllNotifications,
  getImminentAlerts,
  getNextBosses,
  getNextBossesLabel,
  getRespawnAt,
  getRoleCapabilities,
  getSharedCacheKey,
  getStatus,
  migrateAlertPreference,
  normalizeEliteRecord,
  normalizeNormalRecord,
  reloadAfterRelease,
  resetNormalRecords,
  resetRecord,
  sortByRespawn
} from "./logic.js";
import { DUNGEONS, REGIONS, SPAWN_OVERLAYS, ZONES, mapPoint, unmapPoint } from "./zones.js";

const guestStorageKey = "tl-boss-tracker-guest-v1";
const guestModeKey = "tl-boss-tracker-session-mode";
const overlayPreferenceKey = "tl-boss-tracker-spawn-overlay";
const legacyStorageKey = "respawn-atlas-zones-v2";
const alertPreferenceKey = "tl-boss-tracker-alerts";
const alertedSpawnKey = "tl-boss-tracker-alerted-spawns";
const inviteStoragePrefix = "tl-boss-tracker-invite-v1";
const regionKeys = Object.keys(REGIONS);
const readStorage = (key) => {
  try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; }
};
let sessionMode = localStorage.getItem(guestModeKey) === "guest" ? "guest" : "shared";
const saved = sessionMode === "guest" ? readStorage(guestStorageKey) : {};
const legacySaved = readStorage(legacyStorageKey);
let spawnOverlayVisible = localStorage.getItem(overlayPreferenceKey) !== "off";
const normalizedBossRecord = (boss, value) => normalizeNormalRecord(value, boss.contentType === "dungeon" ? DUNGEON_RESPAWN_MINUTES : null);
const confirmedEliteRegions = new Set(["laslan", "stonegard"]);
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
].map((item) => ({ ...item, ...normalizedBossRecord(item, saved[item.id] ?? (sessionMode === "guest" ? legacySaved[item.id] : undefined)) }));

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
let alertPreference = migrateAlertPreference(localStorage.getItem(alertPreferenceKey));
if (localStorage.getItem(alertPreferenceKey) === "on") localStorage.setItem(alertPreferenceKey, "all");
let alertedSpawns = new Set(Object.keys(readStorage(alertedSpawnKey)));
let audioContext;
let view = { scale: 1, x: 0, y: 0 };
let overlayEditing = false;
let currentUser = null;
let activeSession = null;
let activeCacheKey = null;
let confirmedState = {};
let capabilities = getRoleCapabilities(sessionMode);
let historyCursor = null;
const sharedStateRequests = createRequestGate();
const inviteRequests = createRequestGate();
const historyRequests = createRequestGate();
let sharedStateReady = sessionMode === "guest";
let sharedStateBusy = false;
let inviteBusy = false;
let historyLoading = false;

const $ = (selector) => document.querySelector(selector);
const elements = {
  authGate: $("#authGate"), discordLogin: $("#discordLogin"), guestLogin: $("#guestLogin"), authError: $("#authError"), sessionSetup: $("#sessionSetup"), setupAvatar: $("#setupAvatar"), setupUser: $("#setupUser"), setupError: $("#setupError"), createSession: $("#createSession"), joinForm: $("#joinForm"), joinCode: $("#joinCode"), setupLogout: $("#setupLogout"), inviteDialog: $("#inviteDialog"), inviteDialogText: $("#inviteDialogText"), confirmInviteJoin: $("#confirmInviteJoin"), cancelInviteJoin: $("#cancelInviteJoin"), appRoot: $("#appRoot"),
  markers: $("#markers"), spawnOverlay: $("#spawnOverlay"), toggleSpawnOverlay: $("#toggleSpawnOverlay"), editSpawnOverlay: $("#editSpawnOverlay"), restoreSpawnOverlay: $("#restoreSpawnOverlay"), overlayEditor: $("#overlayEditor"), mapImage: $("#mapImage"), mapStage: $("#mapStage"), mapViewport: $("#mapViewport"),
  dungeonBoard: $("#dungeonBoard"), dungeonLocationDialog: $("#dungeonLocationDialog"), dungeonLocationTitle: $("#dungeonLocationTitle"), dungeonLocationImage: $("#dungeonLocationImage"), dungeonLocationError: $("#dungeonLocationError"), zoomControls: $("#zoomControls"), mapLegend: $("#mapLegend"), mapError: $("#mapError"),
  eliteView: $("#eliteView"), normalView: $("#normalView"), eliteCards: $("#eliteCards"), eliteName: $("#eliteName"),
  eliteStatus: $("#eliteStatus"), eliteCountdown: $("#eliteCountdown"), eliteRuleBadge: $("#eliteRuleBadge"), eliteRuleText: $("#eliteRuleText"), eliteMinutes: $("#eliteMinutes"), eliteLocation: $("#eliteLocation"), eliteRespawnTime: $("#eliteRespawnTime"),
  bossName: $("#bossName"), bossStatus: $("#bossStatus"), countdown: $("#countdown"), normalMinutes: $("#normalMinutes"),
  normalSelectionLabel: $("#normalSelectionLabel"), timerRule: $("#timerRule"), respawnTime: $("#respawnTime"), regionNav: $("#regionNav"),
  nextTitle: $("#nextTitle"), nextBosses: $("#nextBosses"), listTitle: $("#listTitle"), bossCount: $("#bossCount"), bossList: $("#bossList"),
  notificationToggle: $("#notificationToggle"), notificationPanel: $("#notificationPanel"), notificationCount: $("#notificationCount"), notificationList: $("#notificationList"),
  spawnAlertScope: $("#spawnAlertScope"), imminentSpawnDialog: $("#imminentSpawnDialog"),
  manualRefresh: $("#manualRefresh"), sessionLabel: $("#sessionLabel"), sessionRole: $("#sessionRole"), userAvatar: $("#userAvatar"), userDisplayName: $("#userDisplayName"), aliasForm: $("#aliasForm"), aliasInput: $("#aliasInput"), switchSession: $("#switchSession"), logout: $("#logout"), sessionPanel: $("#sessionPanel"), ownerPanel: $("#ownerPanel"), memberPanel: $("#memberPanel"), membersPanel: $("#membersPanel"), memberSessionName: $("#memberSessionName"), generateInvite: $("#generateInvite"), copyInvite: $("#copyInvite"), inviteLink: $("#inviteLink"), memberList: $("#memberList"), leaveSession: $("#leaveSession"), deleteSession: $("#deleteSession"), historyToggle: $("#historyToggle"), historyPanel: $("#historyPanel"), historyList: $("#historyList"), loadMoreHistory: $("#loadMoreHistory"), helpToggle: $("#helpToggle"), helpDialog: $("#helpDialog"), helpStepTitle: $("#helpStepTitle"), helpProgress: $("#helpProgress"), helpBack: $("#helpBack"), helpNext: $("#helpNext"), helpClose: $("#helpClose"), timeDialog: $("#timeDialog"), timeDialogTitle: $("#timeDialogTitle"), timeDialogText: $("#timeDialogText"),
  respawnInput: $("#respawnInput"), estimatedTime: $("#estimatedTime"), estimatedTimeLabel: $("#estimatedTimeLabel"), toast: $("#toast")
};
const mutationControls = ["#killElite", "#estimateElite", "#editEliteTime", "#resetElite", "#eliteMinutes", "#eliteLocation", "#killBoss", "#editTime", "#resetBoss", "#resetNormalTimers", "#normalMinutes", "#editSpawnOverlay", "#restoreSpawnOverlay", "#saveTime"];
const canMutate = () => capabilities.canEdit && (sessionMode === "guest" || (sharedStateReady && !sharedStateBusy));
const profileLabel = (profile) => profile?.inGameAlias ? `${profile.inGameAlias} · ${profile.displayName}` : profile?.displayName || "Guest";
const inviteStorageKey = () => currentUser && activeSession ? `${inviteStoragePrefix}:${currentUser.id}:${activeSession.id}` : null;

const normalPayload = ({ id, respawnAt, respawnMinutes, estimated }) => ({ id, kind: "normal", respawnAt, respawnMinutes, ...(estimated === true ? { estimated: true } : {}) });
const elitePayload = ({ id, region, respawnAt, lastLocationId, respawnMinutes, estimated }) => ({ id, kind: "elite", region, respawnAt, lastLocationId, respawnMinutes, ...(estimated === true ? { estimated: true } : {}) });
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
  localStorage.setItem(guestStorageKey, JSON.stringify(Object.fromEntries(records.map((record) => [record.id, payloadFor(record)]))));
}

function cacheConfirmedState() {
  if (activeCacheKey) localStorage.setItem(activeCacheKey, JSON.stringify(confirmedState));
}

function resetSessionPanels() {
  elements.membersPanel.hidden = true;
  elements.memberList.replaceChildren();
  elements.historyList.replaceChildren();
  elements.loadMoreHistory.hidden = true;
}

function clearSharedState({ keepInvite = false } = {}) {
  const storedInviteKey = inviteStorageKey();
  sharedStateRequests.invalidate();
  inviteRequests.invalidate();
  historyRequests.invalidate();
  sharedStateReady = false;
  sharedStateBusy = false;
  inviteBusy = false;
  historyLoading = false;
  if (activeCacheKey) localStorage.removeItem(activeCacheKey);
  activeCacheKey = null;
  confirmedState = {};
  applyStoredState({});
  elements.inviteLink.value = "";
  elements.inviteLink.textContent = "";
  elements.copyInvite.hidden = true;
  elements.generateInvite.disabled = false;
  if (storedInviteKey && !keepInvite) localStorage.removeItem(storedInviteKey);
  elements.loadMoreHistory.disabled = false;
  historyCursor = null;
  resetSessionPanels();
}

function showStoredInvite() {
  const key = inviteStorageKey();
  const savedInvite = key ? readStorage(key) : {};
  const valid = capabilities.isOwner && savedInvite.expiresAt > Date.now()
    && savedInvite.expiresAt === activeSession?.inviteExpiresAt
    && savedInvite.generation === activeSession?.inviteGeneration
    && typeof savedInvite.url === "string";
  if (!valid) {
    if (key) localStorage.removeItem(key);
    elements.inviteLink.value = "";
    elements.inviteLink.textContent = "";
    elements.copyInvite.hidden = true;
    return;
  }
  elements.inviteLink.value = savedInvite.url;
  elements.inviteLink.textContent = savedInvite.url;
  elements.copyInvite.hidden = false;
}

function recordLabel(record) {
  return record.kind === "elite" ? `${REGIONS[record.region].label} Elite` : record.name;
}

function recordLocation(record) {
  if (record.kind === "elite") return ZONES.find(({ id }) => id === record.lastLocationId)?.name ?? REGIONS[record.region].label;
  return record.contentType === "dungeon" ? `${REGIONS[record.region].label} dungeon` : REGIONS[record.region].label;
}

function eliteIsEstimated(elite) {
  return elite.estimated === true || !confirmedEliteRegions.has(elite.region) || elite.respawnMinutes !== ELITE_RESPAWN_MINUTES;
}

function eliteRuleCopy(elite) {
  if (confirmedEliteRegions.has(elite.region)) {
    return elite.respawnMinutes === ELITE_RESPAWN_MINUTES
      ? { badge: "Confirmed", text: "4 hour respawn after defeat" }
      : { badge: "Override", text: `${elite.respawnMinutes} minute override for this territory` };
  }
  return elite.respawnMinutes === ELITE_RESPAWN_MINUTES
    ? { badge: "Default", text: "4 hour starting estimate until your group confirms a timer" }
    : { badge: "Estimate", text: `${elite.respawnMinutes} minute estimate set by your group` };
}

function renderSpawnAlertScope() {
  elements.spawnAlertScope.value = alertPreference;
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
  if (alertPreference === "off" || !authorized) return;
  const due = getImminentAlerts(filterAlertRecords([...eliteTerritories, ...normalBosses], alertPreference), alertedSpawns, now);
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

function renderImminentSpawnDialog(now = Date.now()) {
  const records = alertPreference === "off" || !authorized ? [] : getImminentAlerts(filterAlertRecords([...eliteTerritories, ...normalBosses], alertPreference), new Set(), now);
  elements.imminentSpawnDialog.hidden = records.length === 0;
  elements.imminentSpawnDialog.innerHTML = records.length ? `<p>Spawning soon</p>` + records.slice(0, 3).map((record) =>
    `<article><strong>${recordLabel(record)}</strong><span>${recordLocation(record)}</span><time>${formatDuration(record.respawnAt - now)}</time></article>`
  ).join("") : "";
}

function stopTracker() {
  authorized = false;
  clearInterval(renderTimer);
  clearInterval(pollTimer);
  initialized = false;
  elements.appRoot.hidden = true;
  elements.imminentSpawnDialog.hidden = true;
  [elements.sessionPanel, elements.historyPanel, elements.helpDialog, elements.timeDialog, elements.inviteDialog, elements.dungeonLocationDialog].forEach((dialog) => {
    if (dialog.open) dialog.close();
  });
}

function showLogin(message = "", options = {}) {
  clearSharedState(options);
  currentUser = null;
  activeSession = null;
  capabilities = getRoleCapabilities("shared");
  stopTracker();
  elements.sessionSetup.hidden = true;
  elements.authGate.hidden = false;
  elements.authError.textContent = message;
  if (inviteCodeFromUrl()) openInviteDialog();
}

function inviteCodeFromUrl() {
  return new URL(location.href).searchParams.get("join") || "";
}

function hasInviteCode() {
  return Boolean(inviteCodeFromUrl());
}

function clearInviteFromUrl() {
  const url = new URL(location.href);
  url.searchParams.delete("join");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

function openInviteDialog() {
  const invite = inviteCodeFromUrl();
  if (!invite) return;
  elements.joinCode.value = invite;
  elements.inviteDialogText.textContent = "Do you want to join this session now? You can still create your own session or use another invite if you cancel.";
  elements.confirmInviteJoin.textContent = "Accept";
  elements.confirmInviteJoin.disabled = false;
  if (!elements.inviteDialog.open) elements.inviteDialog.showModal();
}

function showSetup() {
  stopTracker();
  elements.authGate.hidden = true;
  elements.sessionSetup.hidden = false;
  elements.setupAvatar.src = currentUser.avatarUrl;
  elements.setupAvatar.alt = `${currentUser.displayName}'s Discord avatar`;
  elements.setupUser.textContent = profileLabel(currentUser);
  const invite = inviteCodeFromUrl();
  if (invite) openInviteDialog();
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...options, headers, credentials: "same-origin", body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  let body = null;
  try { body = await response.json(); } catch { /* Some failures may not return JSON. */ }
  if (!response.ok) throw Object.assign(new Error(body?.error || "Request failed"), { status: response.status, body });
  return body;
}

async function handleApiFailure(error, target = "toast") {
  if (error?.status === 401) return showLogin("Your Discord session expired. Please continue again.");
  if (error?.status === 403) {
    clearSharedState();
    notify("Your session access changed. Choose a session to continue.");
    return refreshMe();
  }
  const message = error?.status === 409 ? error.message : "Something went wrong. Please try again.";
  if (target === "setup") elements.setupError.textContent = message;
  else notify(message);
}

function applyRecord(record, value) {
  if (record.kind === "elite") {
    Object.assign(record, normalizeEliteRecord(record.region, value));
    record.name = `${REGIONS[record.region].label} Elite`;
  } else if (record.kind === "overlay") Object.assign(record, normalizeOverlayRecord(record.region, value));
  else Object.assign(record, normalizedBossRecord(record, value));
}

async function persist(record) {
  if (!canMutate()) {
    if (!capabilities.canEdit) notify("Your reader role cannot change shared timers.");
    return false;
  }
  if (sessionMode === "guest") {
    persistLocal();
    render();
    return true;
  }
  const payload = payloadFor(record);
  const cacheKey = activeCacheKey;
  const request = sharedStateRequests.begin();
  sharedStateBusy = true;
  applyRecord(record, confirmedState[record.id]);
  render();
  let reload = false;
  try {
    const confirmed = await api("/api/state", { method: "PATCH", body: payload });
    if (!sharedStateRequests.isCurrent(request) || cacheKey !== activeCacheKey) return false;
    confirmedState[confirmed.id] = confirmed;
    applyRecord(record, confirmed);
    cacheConfirmedState();
    return true;
  } catch (error) {
    if (sharedStateRequests.isCurrent(request)) {
      await handleApiFailure(error);
      reload = authorized && Boolean(activeSession);
    }
    return false;
  } finally {
    if (sharedStateRequests.isCurrent(request)) {
      sharedStateBusy = false;
      render();
      if (reload) loadSharedState();
    }
  }
}

async function loadSharedState() {
  if (!authorized || sharedStateBusy || sessionMode === "guest") return false;
  const cacheKey = activeCacheKey;
  const request = sharedStateRequests.begin();
  sharedStateBusy = true;
  render();
  try {
    const remote = await api("/api/state", { cache: "no-store" });
    if (!sharedStateRequests.isCurrent(request) || cacheKey !== activeCacheKey) return false;
    confirmedState = remote;
    applyStoredState(remote);
    cacheConfirmedState();
    sharedStateReady = true;
    lastSharedSyncAt = Date.now();
    return true;
  } catch (error) {
    if (sharedStateRequests.isCurrent(request)) await handleApiFailure(error);
    return false;
  } finally {
    if (sharedStateRequests.isCurrent(request)) {
      sharedStateBusy = false;
      render();
    }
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
  elements.mapError.hidden = true;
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

function focusMapLocation({ x, y }) {
  const region = REGIONS[regionFilter];
  ({ x, y } = mapPoint(regionFilter, { x, y }));
  const width = Number.parseFloat(elements.mapStage.style.width) || region.width;
  const height = Number.parseFloat(elements.mapStage.style.height) || region.height;
  view = {
    scale: 1.75,
    x: ((50 - x) / 100) * width * 1.75,
    y: ((50 - y) / 100) * height * 1.75
  };
  applyView();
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
  const points = [];
  (overlay?.points || []).forEach((point, index) => {
    const { x, y } = mapPoint(regionFilter, point);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "spawn-point";
    button.dataset.overlayIndex = index;
    button.style.left = `${x}%`;
    button.style.top = `${y}%`;
    button.setAttribute("aria-label", "Remove approximate boss location");
    button.disabled = !canMutate();
    button.textContent = "☠";
    points.push(button);
  });
  elements.spawnOverlay.replaceChildren(...points);
  elements.spawnOverlay.setAttribute("aria-hidden", String(!overlayEditing));
  elements.mapStage.classList.toggle("is-editing", overlayEditing);
  elements.toggleSpawnOverlay.setAttribute("aria-pressed", String(spawnOverlayVisible));
  elements.toggleSpawnOverlay.setAttribute("aria-label", `${spawnOverlayVisible ? "Hide" : "Show"} approximate boss locations`);
  elements.editSpawnOverlay.setAttribute("aria-pressed", String(overlayEditing));
  elements.editSpawnOverlay.textContent = overlayEditing ? "Done adding" : "Add custom boss locations";
  elements.restoreSpawnOverlay.hidden = !overlayEditing || !canMutate();
}

function mapMarker({ id, className, tooltip, x, y, disabled = false }) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.dataset.id = id;
  button.dataset.tooltip = tooltip;
  button.style.left = `${x}%`;
  button.style.top = `${y}%`;
  button.setAttribute("aria-label", tooltip);
  button.disabled = disabled;
  button.append(document.createElement("span"));
  return button;
}

function renderMarkers(now) {
  if (trackerMode === "elite") {
    const elite = selectedElite();
    elements.markers.replaceChildren(...ZONES.filter(({ region }) => region === regionFilter).map((zone) => {
      const { x, y } = mapPoint(regionFilter, zone);
      const location = zone.id === elite.lastLocationId ? " is-elite-location" : "";
      const tooltip = `${zone.name} · ${location ? "Last Elite location" : "Possible Elite location"}`;
      return mapMarker({ id: zone.id, className: `boss-marker unknown${location}`, tooltip, x, y, disabled: !canMutate() });
    }));
    return;
  }
  if (contentMode !== "zone") {
    elements.markers.replaceChildren();
    return;
  }
  elements.markers.replaceChildren(...currentNormalBosses().map((boss) => {
    const { x, y } = mapPoint(regionFilter, boss);
    const status = getStatus(boss.respawnAt, now);
    const selected = boss.id === selectedNormalId ? " is-selected" : "";
    const hidden = normalFilter === "all" || normalFilter === status.state ? "" : " is-hidden";
    const label = status.state === "unknown" ? "unknown" : status.ready ? "available" : formatDuration(status.remaining);
    const tooltip = `${boss.name} · ${status.state === "unknown" ? "Unknown" : status.ready ? "Available" : `${label} remaining`}`;
    return mapMarker({ id: boss.id, className: `boss-marker ${status.state}${selected}${hidden}`, tooltip, x, y });
  }));
}

function renderElite(now) {
  elements.eliteCards.innerHTML = eliteTerritories.map((elite) => {
    const status = getStatus(elite.respawnAt, now);
    const lastLocation = ZONES.find(({ id }) => id === elite.lastLocationId)?.name ?? "No location recorded";
    return `<button class="elite-card ${status.state}${elite.region === regionFilter ? " is-active" : ""}" data-region="${elite.region}"><header><h3>${REGIONS[elite.region].label}</h3><span class="elite-state">${eliteIsEstimated(elite) ? "Estimated" : statusLabel(status)}</span></header><time>${statusTime(status)}</time><small>${lastLocation}</small></button>`;
  }).join("");

  const elite = selectedElite();
  const status = getStatus(elite.respawnAt, now);
  const rule = eliteRuleCopy(elite);
  elements.eliteName.textContent = elite.name;
  elements.eliteStatus.textContent = statusLabel(status);
  elements.eliteStatus.className = `status ${status.state}`;
  elements.eliteCountdown.textContent = statusTime(status);
  elements.eliteRuleBadge.textContent = rule.badge;
  elements.eliteRuleText.textContent = rule.text;
  if (document.activeElement !== elements.eliteMinutes) elements.eliteMinutes.value = elite.respawnMinutes;
  elements.eliteMinutes.disabled = !canMutate();
  const eliteRespawnLabel = eliteIsEstimated(elite) ? "Estimated" : "Expected";
  elements.eliteRespawnTime.textContent = status.state === "unknown" ? "No kill time recorded" : status.ready ? `Spawned ${formatDuration(status.elapsed)} ago — may already be defeated` : `${elite.estimated ? "Estimated" : "Expected"} at ${formatClock(elite.respawnAt)}`;
  const options = ZONES.filter(({ region }) => region === regionFilter);
  if (status.state === "cooldown") elements.eliteRespawnTime.textContent = `${eliteRespawnLabel} at ${formatClock(elite.respawnAt)}`;
  elements.eliteLocation.innerHTML = `<option value="">Choose a boss location</option>` + options.map(({ id, name }) => `<option value="${id}">${name}</option>`).join("");
  elements.eliteLocation.value = elite.lastLocationId ?? "";
  elements.eliteLocation.disabled = !canMutate();
  renderMarkers(now);
}

function renderDungeonBoard(now) {
  if (trackerMode !== "dungeon") return;
  const cards = visibleNormalBosses(now);
  elements.dungeonBoard.innerHTML = `<header><div><p class="eyebrow">Confirmed 4 hour cycle</p><h2>Dungeons</h2></div><span>${cards.length} shown</span></header><div class="dungeon-grid">` + cards.map((boss) => {
    const status = getStatus(boss.respawnAt, now);
    const stateText = status.state === "unknown" ? "Unknown" : status.ready ? `Available for ${formatDuration(status.elapsed)}` : `${boss.estimated ? "~" : ""}${formatDuration(status.remaining)}`;
    const photo = boss.locationImage ? `<span class="dungeon-photo-wrap"><button type="button" class="dungeon-photo" data-photo-id="${boss.id}" aria-label="View ${boss.name} location photo">⌖</button><span class="dungeon-photo-preview" role="tooltip"><img src="${new URL(boss.locationImage, import.meta.url).href}" alt="${boss.name} location preview"></span></span>` : "";
    return `<article class="dungeon-card ${status.state}${boss.id === selectedNormalId ? " is-selected" : ""}"><button type="button" data-id="${boss.id}" class="dungeon-select"><small>${REGIONS[boss.region].label} · Dungeon</small><strong>${boss.name}</strong><time>${stateText}</time></button>${photo}</article>`;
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
  elements.normalMinutes.disabled = boss.contentType === "dungeon" || !canMutate();
  elements.timerRule.hidden = boss.contentType === "dungeon" && boss.name !== "Syleus";
  elements.timerRule.textContent = boss.contentType === "dungeon"
    ? "Confirmed 4 hour respawn between bosses"
    : "Estimated 75 minute to 3 hour respawn — not confirmed";
  elements.respawnTime.textContent = status.state === "unknown" ? "No kill time recorded" : status.ready ? `Spawned ${formatDuration(status.elapsed)} ago — may already be defeated` : `${boss.estimated || boss.contentType !== "dungeon" ? "Estimated" : "Expected"} at ${formatClock(boss.respawnAt)}`;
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
    const eliteContext = isElite ? `Elite territory · ${eliteIsEstimated(record) ? `${record.respawnMinutes} min estimate` : "confirmed 4h"}` : null;
    const context = isElite ? "Elite territory · confirmed 4h" : record.contentType === "dungeon" ? "Dungeon · confirmed 4h" : `${REGIONS[record.region].label} · normal estimate`;
    return `<button class="notification-record" data-record-id="${record.id}"><span class="list-state ${status.state}"></span><span><strong>${title}</strong><small>${eliteContext || context}</small></span><time>${status.ready ? `AVAILABLE +${formatDuration(status.elapsed)}` : formatDuration(status.remaining)}</time></button>`;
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
  renderSpawnOverlay();
  renderNotifications(now);
  renderSpawnAlertScope();
  renderImminentSpawnDialog(now);
  mutationControls.forEach((selector) => {
    const control = $(selector);
    if (control && !["#normalMinutes", "#eliteMinutes", "#eliteLocation"].includes(selector)) control.disabled = !canMutate();
  });
  elements.overlayEditor.hidden = trackerMode === "dungeon" || !canMutate();
  checkSpawnAlerts(now);
}

async function showTracker() {
  authorized = true;
  elements.authGate.hidden = true;
  elements.sessionSetup.hidden = true;
  elements.appRoot.hidden = false;
  elements.authError.textContent = "";
  capabilities = getRoleCapabilities(sessionMode, activeSession?.role);
  if (sessionMode === "guest") sharedStateReady = true;
  elements.sessionLabel.textContent = sessionMode === "guest" ? "This browser" : activeSession.name;
  elements.sessionRole.textContent = sessionMode === "guest" ? "guest" : activeSession.role;
  elements.userDisplayName.textContent = sessionMode === "guest" ? "Guest" : profileLabel(currentUser);
  elements.aliasForm.hidden = sessionMode === "guest";
  elements.aliasInput.value = currentUser?.inGameAlias || "";
  elements.userAvatar.hidden = sessionMode === "guest";
  if (currentUser) {
    elements.userAvatar.src = currentUser.avatarUrl;
    elements.userAvatar.alt = `${currentUser.displayName}'s Discord avatar`;
  }
  elements.manualRefresh.hidden = sessionMode === "guest";
  elements.historyToggle.hidden = sessionMode === "guest";
  elements.logout.hidden = sessionMode === "guest";
  elements.switchSession.textContent = sessionMode === "guest" ? "Sign in" : "Session";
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
  if (sessionMode === "guest" && !hasInviteCode()) return showTracker();
  return refreshMe();
}

async function refreshMe() {
  const previousSessionId = activeSession?.id;
  try {
    const result = await api("/api/me", { cache: "no-store" });
    currentUser = result.user;
    activeSession = result.session;
    if (previousSessionId !== activeSession?.id) {
      inviteRequests.invalidate();
      inviteBusy = false;
      elements.inviteLink.value = "";
      elements.inviteLink.textContent = "";
      elements.copyInvite.hidden = true;
      elements.generateInvite.disabled = false;
      historyRequests.invalidate();
      historyLoading = false;
      elements.loadMoreHistory.disabled = false;
      historyCursor = null;
      resetSessionPanels();
    }
    if (hasInviteCode()) {
      localStorage.removeItem(guestModeKey);
      sessionMode = "shared";
      return showSetup();
    }
    if (!activeSession) {
      clearSharedState();
      return showSetup();
    }
    activeCacheKey = getSharedCacheKey(currentUser.id, activeSession.id);
    confirmedState = readStorage(activeCacheKey);
    applyStoredState(confirmedState);
    sharedStateReady = false;
    sharedStateBusy = false;
    return showTracker();
  } catch (error) {
    if (error?.status === 401) return showLogin();
    showLogin("Could not load your Discord session. Please try again.");
  }
}

async function completeSetup(path, body) {
  elements.setupError.textContent = "";
  const previousInviteKey = inviteStorageKey();
  try {
    await api(path, { method: "POST", body });
    if (path === "/api/session/join") {
      if (previousInviteKey) localStorage.removeItem(previousInviteKey);
      clearInviteFromUrl();
    }
    await refreshMe();
  } catch (error) {
    await handleApiFailure(error, "setup");
  }
}

async function logout() {
  let message = "";
  try {
    await api("/api/auth", { method: "DELETE" });
  } catch (error) {
    if (error?.status !== 401) message = "Signed out locally, but the server logout could not be confirmed.";
  } finally {
    localStorage.removeItem(guestModeKey);
    sessionMode = "shared";
    showLogin(message, { keepInvite: true });
  }
}

function profileNode(profile) {
  const wrapper = document.createElement("span");
  const avatar = document.createElement("img");
  avatar.src = profile.avatarUrl;
  avatar.alt = "";
  const name = document.createElement("strong");
  name.textContent = profileLabel(profile);
  wrapper.append(avatar, name);
  return wrapper;
}

async function loadMembers() {
  const sessionId = activeSession?.id;
  try {
    const { members } = await api("/api/session/members", { cache: "no-store" });
    if (!sessionId || activeSession?.id !== sessionId) return;
    elements.membersPanel.hidden = false;
    elements.memberList.replaceChildren(...members.map((member) => {
      const row = document.createElement("article");
      row.dataset.userId = member.id;
      row.append(profileNode(member));
      const role = document.createElement("small");
      role.textContent = member.role;
      row.append(role);
      if (member.role !== "owner") {
        const permission = document.createElement("button");
        permission.type = "button";
        permission.dataset.action = "permission";
        permission.dataset.canWrite = String(!member.canWrite);
        permission.textContent = member.canWrite ? "Revoke writer" : "Grant writer";
        const kick = document.createElement("button");
        kick.type = "button";
        kick.dataset.action = "kick";
        kick.textContent = "Kick";
        row.append(permission, kick);
      }
      return row;
    }));
  } catch (error) { await handleApiFailure(error); }
}

const actionLabels = {
  session_created: "Created session", invite_created: "Generated invite",
  member_joined: "Joined session", member_left: "Left session", member_removed: "Removed member",
  member_write_granted: "Granted writer", member_write_revoked: "Revoked writer", session_deleted: "Deleted session",
  timer_updated: "Updated timer", normal_timers_reset: "Reset normal timers"
};

function auditTarget(record) {
  if (record == null) return "Session";
  const timer = [...eliteTerritories, ...normalBosses, ...spawnOverlays].find(({ id }) => String(id) === String(record));
  return timer ? recordLabel(timer) : `Target ${record}`;
}

function auditPayload(value) {
  if (value == null) return "none";
  if (Array.isArray(value)) return `${value.length} timers`;
  const labels = [];
  if ("respawnAt" in value) labels.push(value.respawnAt == null ? "timer unknown" : `timer ${new Date(value.respawnAt).toLocaleString()}`);
  if ("respawnMinutes" in value) labels.push(`${value.respawnMinutes} min`);
  if ("lastLocationId" in value) labels.push(value.lastLocationId == null ? "no Elite location" : auditTarget(value.lastLocationId));
  if ("canWrite" in value) labels.push(value.canWrite ? "writer" : "reader");
  if ("name" in value) labels.push(String(value.name));
  if (Array.isArray(value.points)) labels.push(`${value.points.length} locations`);
  return labels.join(", ") || "updated";
}

function renderAuditItem(item) {
  const row = document.createElement("article");
  const actor = item.actor ? profileNode(item.actor) : document.createElement("span");
  if (!item.actor) actor.textContent = "Legacy user";
  const action = document.createElement("strong");
  action.textContent = actionLabels[item.action] || item.action.replaceAll("_", " ");
  const target = document.createElement("span");
  target.textContent = auditTarget(item.record);
  const timestamp = document.createElement("time");
  timestamp.dateTime = new Date(item.timestamp).toISOString();
  timestamp.textContent = new Date(item.timestamp).toLocaleString();
  const summary = document.createElement("small");
  summary.textContent = `${auditPayload(item.before)} → ${auditPayload(item.after)}`;
  row.append(actor, action, target, timestamp, summary);
  return row;
}

async function loadHistory(append = false) {
  if (historyLoading) return;
  historyLoading = true;
  elements.loadMoreHistory.disabled = true;
  const request = historyRequests.begin();
  try {
    const suffix = append && historyCursor ? `&cursor=${encodeURIComponent(historyCursor)}` : "";
    const result = await api(`/api/audit?limit=50${suffix}`, { cache: "no-store" });
    if (!historyRequests.isCurrent(request)) return;
    const rows = result.items.map(renderAuditItem);
    if (append) elements.historyList.append(...rows);
    else elements.historyList.replaceChildren(...rows);
    if (!result.items.length && !append) {
      const empty = document.createElement("p");
      empty.textContent = "No session activity yet.";
      elements.historyList.append(empty);
    }
    historyCursor = result.nextCursor;
    elements.loadMoreHistory.hidden = historyCursor == null;
  } catch (error) {
    if (historyRequests.isCurrent(request)) await handleApiFailure(error);
  } finally {
    if (historyRequests.isCurrent(request)) {
      historyLoading = false;
      elements.loadMoreHistory.disabled = false;
    }
  }
}

elements.guestLogin.addEventListener("click", async () => {
  sessionMode = "guest";
  localStorage.setItem(guestModeKey, "guest");
  applyStoredState(readStorage(guestStorageKey));
  await showTracker();
});

elements.switchSession.addEventListener("click", () => {
  if (sessionMode === "guest") {
    localStorage.removeItem(guestModeKey);
    sessionMode = "shared";
    return showLogin();
  }
  elements.ownerPanel.hidden = !capabilities.isOwner;
  elements.memberPanel.hidden = !capabilities.canLeave;
  elements.memberSessionName.textContent = activeSession.name;
  showStoredInvite();
  elements.sessionPanel.showModal();
  loadMembers();
});

elements.createSession.addEventListener("click", () => completeSetup("/api/sessions"));
elements.joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  completeSetup("/api/session/join", { code: elements.joinCode.value.trim() });
});
elements.confirmInviteJoin.addEventListener("click", async () => {
  if (!currentUser) {
    localStorage.removeItem(guestModeKey);
    sessionMode = "shared";
    location.href = elements.discordLogin.href;
    return;
  }
  elements.inviteDialog.close();
  await completeSetup("/api/session/join", { code: elements.joinCode.value.trim() });
});
elements.cancelInviteJoin.addEventListener("click", async () => {
  clearInviteFromUrl();
  elements.joinCode.value = "";
  elements.inviteDialog.close();
  if (activeSession) await showTracker();
  else if (sessionMode === "guest" && !currentUser) await showTracker();
});
elements.aliasForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = elements.aliasForm.querySelector("button");
  button.disabled = true;
  try {
    const result = await api("/api/me", { method: "PATCH", body: { inGameAlias: elements.aliasInput.value } });
    currentUser = result.user;
    elements.userDisplayName.textContent = profileLabel(currentUser);
    notify("Alias saved");
  } catch (error) {
    await handleApiFailure(error);
  } finally {
    button.disabled = false;
  }
});
elements.logout.addEventListener("click", logout);
elements.setupLogout.addEventListener("click", logout);
elements.generateInvite.addEventListener("click", async () => {
  if (inviteBusy) return;
  inviteBusy = true;
  elements.generateInvite.disabled = true;
  const request = inviteRequests.begin();
  const sessionId = activeSession?.id;
  try {
    const { url, expiresAt, generation } = await api("/api/session/invite", { method: "POST" });
    if (!inviteRequests.isCurrent(request) || activeSession?.id !== sessionId) return;
    activeSession.inviteExpiresAt = expiresAt;
    activeSession.inviteGeneration = generation;
    localStorage.setItem(inviteStorageKey(), JSON.stringify({ url, expiresAt, generation }));
    elements.inviteLink.value = url;
    elements.inviteLink.textContent = url;
    elements.copyInvite.hidden = false;
  } catch (error) {
    if (inviteRequests.isCurrent(request)) await handleApiFailure(error);
  } finally {
    if (inviteRequests.isCurrent(request)) {
      inviteBusy = false;
      elements.generateInvite.disabled = false;
    }
  }
});
elements.copyInvite.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(elements.inviteLink.value);
    notify("Invite link copied");
  } catch { notify("Copy failed. Select the invite link manually."); }
});
elements.memberList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const userId = button.closest("[data-user-id]").dataset.userId;
  try {
    if (button.dataset.action === "permission") {
      await api(`/api/session/members/${encodeURIComponent(userId)}`, { method: "PATCH", body: { canWrite: button.dataset.canWrite === "true" } });
      await refreshMe();
      await loadMembers();
    } else if (confirm("Kick this member from the session?")) {
      await api(`/api/session/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
      const key = inviteStorageKey();
      if (key) localStorage.removeItem(key);
      inviteRequests.invalidate();
      inviteBusy = false;
      elements.generateInvite.disabled = false;
      elements.inviteLink.value = "";
      elements.inviteLink.textContent = "";
      elements.copyInvite.hidden = true;
      notify("Member removed. A new invite must be generated before anyone else can join.");
      await refreshMe();
      await loadMembers();
    }
  } catch (error) { await handleApiFailure(error); }
});
elements.leaveSession.addEventListener("click", async () => {
  if (!confirm(`Leave ${activeSession.name}?`)) return;
  try {
    await api("/api/session/membership", { method: "DELETE" });
    elements.sessionPanel.close();
    clearSharedState();
    await refreshMe();
  } catch (error) { await handleApiFailure(error); }
});
elements.deleteSession.addEventListener("click", async () => {
  if (!confirm(`Delete ${activeSession.name} and all of its timer history? This cannot be undone.`)) return;
  try {
    await api("/api/session", { method: "DELETE" });
    elements.sessionPanel.close();
    clearSharedState();
    await refreshMe();
  } catch (error) { await handleApiFailure(error); }
});
elements.historyToggle.addEventListener("click", () => {
  historyRequests.invalidate();
  historyLoading = false;
  historyCursor = null;
  elements.historyPanel.showModal();
  loadHistory();
});
elements.loadMoreHistory.addEventListener("click", () => loadHistory(true));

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

elements.mapImage.addEventListener("error", () => { elements.mapError.hidden = false; });
elements.mapImage.addEventListener("load", () => { elements.mapError.hidden = true; });

$("#normalFilter").addEventListener("change", (event) => {
  normalFilter = event.target.value;
  render();
});

function selectNormal(event) {
  const item = event.target.closest("[data-id]");
  if (!item) return;
  selectedNormalId = Number(item.dataset.id);
  const boss = selectedBoss();
  if (boss?.contentType === "zone" && boss.region !== regionFilter) {
    regionFilter = boss.region;
    setMapSurface();
  }
  render();
  if (boss?.contentType === "zone") focusMapLocation(boss);
}

elements.dungeonBoard.addEventListener("click", (event) => {
  const button = event.target.closest(".dungeon-photo");
  if (!button) return;
  const boss = normalBosses.find(({ id }) => id === Number(button.dataset.photoId));
  if (!boss?.locationImage) return;
  elements.dungeonLocationTitle.textContent = `${boss.name} location`;
  elements.dungeonLocationImage.src = new URL(boss.locationImage, import.meta.url).href;
  elements.dungeonLocationImage.alt = `${boss.name} boss location`;
  elements.dungeonLocationError.hidden = true;
  elements.dungeonLocationImage.hidden = false;
  elements.dungeonLocationDialog.showModal();
});
elements.dungeonLocationImage.addEventListener("load", () => {
  elements.dungeonLocationImage.hidden = false;
  elements.dungeonLocationError.hidden = true;
});
elements.dungeonLocationImage.addEventListener("error", () => {
  elements.dungeonLocationImage.hidden = true;
  elements.dungeonLocationError.hidden = false;
});

[elements.bossList, elements.nextBosses, elements.dungeonBoard].forEach((container) => container.addEventListener("click", selectNormal));

elements.markers.addEventListener("click", async (event) => {
  const marker = event.target.closest("[data-id]");
  if (!marker) return;
  const id = Number(marker.dataset.id);
  if (trackerMode === "elite") {
    const elite = selectedElite();
    elite.lastLocationId = id;
    if (await persist(elite)) notify(`${ZONES.find((zone) => zone.id === id)?.name}: saved as last Elite location`);
  } else selectedNormalId = id;
  render();
  if (trackerMode !== "elite") focusMapLocation(selectedBoss());
});

elements.eliteLocation.addEventListener("change", async (event) => {
  const elite = selectedElite();
  elite.lastLocationId = event.target.value ? Number(event.target.value) : null;
  await persist(elite);
});

async function startEliteTimer(estimated = false) {
  const elite = selectedElite();
  if (!elite.lastLocationId) {
    notify("Choose the Elite location first.");
    elements.eliteLocation.focus();
    return;
  }
  if (elite.respawnAt !== null && !confirm(`Restart the ${REGIONS[elite.region].label} Elite timer from now?`)) return;
  elite.respawnAt = getRespawnAt(Date.now(), elite.respawnMinutes);
  if (estimated) elite.estimated = true;
  else delete elite.estimated;
  if (await persist(elite)) notify(`${REGIONS[elite.region].label} Elite: ${estimated ? "estimated " : ""}${elite.respawnMinutes} minute timer started`);
}

$("#killElite").addEventListener("click", () => startEliteTimer(false));
$("#estimateElite").addEventListener("click", () => startEliteTimer(true));

$("#killBoss").addEventListener("click", async () => {
  const boss = selectedBoss();
  if (boss.respawnAt !== null && !confirm(`Restart the ${boss.name} estimate from now?`)) return;
  boss.respawnAt = getRespawnAt(Date.now(), boss.respawnMinutes);
  delete boss.estimated;
  if (await persist(boss)) notify(`${boss.name}: ${boss.respawnMinutes} minute estimate started`);
});

elements.normalMinutes.addEventListener("input", (event) => {
  selectedBoss().respawnMinutes = clampNormalMinutes(event.target.value);
  render();
});
elements.normalMinutes.addEventListener("change", async () => { await persist(selectedBoss()); });
elements.eliteMinutes.addEventListener("input", (event) => {
  selectedElite().respawnMinutes = clampEliteMinutes(event.target.value);
  render();
});
elements.eliteMinutes.addEventListener("change", async () => { await persist(selectedElite()); });

$("#resetElite").addEventListener("click", async () => {
  const elite = selectedElite();
  if (!confirm(`Reset only the ${REGIONS[elite.region].label} Elite timer to Unknown?`)) return;
  resetRecord(elite);
  if (await persist(elite)) notify(`${REGIONS[elite.region].label} Elite reset`);
});

$("#resetBoss").addEventListener("click", async () => {
  const boss = selectedBoss();
  if (!confirm(`Reset only ${boss.name} to Unknown?`)) return;
  resetRecord(boss);
  if (await persist(boss)) notify(`${boss.name} reset`);
});

$("#resetNormalTimers").addEventListener("click", async () => {
  if (!confirm("Reset every normal boss and dungeon timer to Unknown? Elite timers will not change.")) return;
  if (sessionMode === "guest") {
    resetNormalRecords(normalBosses);
    persistLocal();
    render();
    return notify("All normal timers reset");
  }
  if (!canMutate()) return;
  const request = sharedStateRequests.begin();
  sharedStateBusy = true;
  render();
  let reload = false;
  try {
    await api("/api/state/reset-normal", { method: "POST" });
    if (!sharedStateRequests.isCurrent(request)) return;
    reload = true;
  } catch (error) {
    if (sharedStateRequests.isCurrent(request)) {
      await handleApiFailure(error);
      reload = authorized && Boolean(activeSession);
    }
  } finally {
    if (sharedStateRequests.isCurrent(request)) {
      if (reload) {
        if (await reloadAfterRelease(() => { sharedStateBusy = false; render(); }, loadSharedState)) notify("All normal timers reset");
      } else {
        sharedStateBusy = false;
        render();
      }
    }
  }
});

function openTimeDialog(type) {
  const record = type === "elite" ? selectedElite() : selectedBoss();
  if (type === "elite" && !record.lastLocationId) {
    notify("Choose the defeated Elite location first.");
    elements.eliteLocation.focus();
    return;
  }
  const minutes = record.respawnMinutes;
  const killedAt = record.respawnAt !== null ? record.respawnAt - minutes * 60 * 1000 : Date.now();
  elements.respawnInput.value = new Date(killedAt - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  elements.timeDialogTitle.textContent = type === "elite" ? "Enter Elite kill time" : record.contentType === "dungeon" ? "Enter dungeon boss kill time" : "Enter normal boss kill time";
  elements.timeDialogText.textContent = type === "elite" ? `The ${record.respawnMinutes} minute Elite respawn will be calculated from this time.` : record.contentType === "dungeon" ? "The fixed 4 hour dungeon respawn will be calculated from this time." : `The ${record.respawnMinutes} minute estimate will be calculated from this time.`;
  const canEstimate = true;
  elements.estimatedTimeLabel.hidden = !canEstimate;
  elements.estimatedTime.checked = canEstimate && record.estimated === true;
  timeTarget = { type, id: record.id };
  elements.timeDialog.showModal();
}

$("#editEliteTime").addEventListener("click", () => openTimeDialog("elite"));
$("#editTime").addEventListener("click", () => openTimeDialog("normal"));
$("#saveTime").addEventListener("click", async (event) => {
  if (!elements.respawnInput.value || !timeTarget) return;
  event.preventDefault();
  const record = timeTarget.type === "elite" ? eliteTerritories.find(({ id }) => id === timeTarget.id) : normalBosses.find(({ id }) => id === timeTarget.id);
  const minutes = record.respawnMinutes;
  record.respawnAt = getRespawnAt(new Date(elements.respawnInput.value).getTime(), minutes);
  if (timeTarget.type === "elite" || timeTarget.type === "normal") {
    if (elements.estimatedTime.checked) record.estimated = true;
    else delete record.estimated;
  }
  if (await persist(record)) {
    elements.timeDialog.close();
    notify("Kill time saved");
  }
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

elements.spawnAlertScope.addEventListener("change", async () => {
  alertPreference = elements.spawnAlertScope.value;
  localStorage.setItem(alertPreferenceKey, alertPreference);
  if (alertPreference !== "off") {
    const AudioEngine = window.AudioContext || window.webkitAudioContext;
    if (AudioEngine) {
      audioContext ||= new AudioEngine();
      await audioContext.resume();
    }
    if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
    notify("10 minute spawn alert scope updated");
    checkSpawnAlerts();
  } else notify("Spawn alerts disabled");
  renderSpawnAlertScope();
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

const helpSteps = [...elements.helpDialog.querySelectorAll("[data-help-step]")];
let helpStep = 0;

function renderHelpStep() {
  helpSteps.forEach((step, index) => { step.hidden = index !== helpStep; });
  elements.helpStepTitle.textContent = helpSteps[helpStep].dataset.title;
  elements.helpProgress.textContent = `Step ${helpStep + 1} of ${helpSteps.length}`;
  elements.helpBack.hidden = helpStep === 0;
  elements.helpNext.textContent = helpStep === helpSteps.length - 1 ? "Finish" : "Next";
}

function closeHelp() {
  elements.helpDialog.close();
  elements.helpToggle.focus();
}

elements.helpToggle.addEventListener("click", () => {
  helpStep = 0;
  renderHelpStep();
  elements.helpDialog.showModal();
});
elements.helpBack.addEventListener("click", () => { helpStep -= 1; renderHelpStep(); });
elements.helpNext.addEventListener("click", () => {
  if (helpStep === helpSteps.length - 1) return closeHelp();
  helpStep += 1;
  renderHelpStep();
});
elements.helpClose.addEventListener("click", closeHelp);
elements.helpDialog.addEventListener("close", () => elements.helpToggle.focus());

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
elements.restoreSpawnOverlay.addEventListener("click", async () => {
  const overlay = selectedOverlay();
  overlay.points = (SPAWN_OVERLAYS[regionFilter] || []).map(({ x, y }) => ({ x, y }));
  if (await persist(overlay, "restore-spawn-locations")) notify(`${REGIONS[regionFilter].label} locations cleared`);
});
elements.mapStage.addEventListener("click", async (event) => {
  if (!overlayEditing || !canMutate()) return;
  const overlay = selectedOverlay();
  const point = event.target.closest(".spawn-point");
  if (point) {
    overlay.points.splice(Number(point.dataset.overlayIndex), 1);
    await persist(overlay, "remove-spawn-location");
  } else {
    if (overlay.points.length >= 200) return notify("Location limit reached");
    const rect = elements.mapStage.getBoundingClientRect();
    const point = unmapPoint(regionFilter, {
      x: Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100)),
      y: Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100))
    });
    overlay.points.push({ x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 });
    await persist(overlay, "add-spawn-location");
  }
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

if (new URL(location.href).searchParams.has("join")) {
  elements.discordLogin.href = `/api/auth/discord?returnTo=${encodeURIComponent(`${location.pathname}${location.search}${location.hash}`)}`;
}
export const appReady = checkAuth();
