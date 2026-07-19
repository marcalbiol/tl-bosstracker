import {
  DUNGEON_RESPAWN_MINUTES,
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
  getEliteRespawnMinutes,
  getImminentAlerts,
  getNextBosses,
  getNextBossesLabel,
  getRespawnAt,
  getRoleCapabilities,
  getSharedCacheKey,
  getStatus,
  migrateAlertPreference,
  normalizeEliteRecord,
  normalizeNextSpawnRecord,
  normalizeNormalRecord,
  canEditNextSpawn,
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
const publicGuestNameKey = "tl-boss-tracker-public-guest-name";
const regionKeys = Object.keys(REGIONS);
const readStorage = (key) => {
  try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; }
};
let sessionMode = localStorage.getItem(guestModeKey) === "guest" ? "guest" : "shared";
const saved = sessionMode === "guest" ? readStorage(guestStorageKey) : {};
const legacySaved = readStorage(legacyStorageKey);
let spawnOverlayVisible = localStorage.getItem(overlayPreferenceKey) !== "off";
const normalizedBossRecord = (boss, value) => normalizeNormalRecord(value, boss.contentType === "dungeon" ? clampEliteMinutes(value?.respawnAt == null && value?.respawnMinutes === 240 ? DUNGEON_RESPAWN_MINUTES : value?.respawnMinutes ?? boss.respawnMinutes ?? DUNGEON_RESPAWN_MINUTES) : null);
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
const nextSpawnRecords = normalBosses.filter(({ contentType }) => contentType === "zone")
  .map(({ id }) => normalizeNextSpawnRecord(id, saved[`next:${id}`]));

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
let nextSpawnEditing = false;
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
let resumablePublicSession = null;
let historyLoading = false;
let pendingSuggestions = [];

const $ = (selector) => document.querySelector(selector);
const elements = {
  authGate: $("#authGate"), discordLogin: $("#discordLogin"), guestLogin: $("#guestLogin"), resumePublicSession: $("#resumePublicSession"), resumePublicDivider: $("#resumePublicDivider"), authError: $("#authError"), sessionSetup: $("#sessionSetup"), setupAvatar: $("#setupAvatar"), setupUser: $("#setupUser"), setupError: $("#setupError"), createSession: $("#createSession"), createPublicSession: $("#createPublicSession"), joinForm: $("#joinForm"), joinCode: $("#joinCode"), setupLogout: $("#setupLogout"), inviteDialog: $("#inviteDialog"), inviteDialogText: $("#inviteDialogText"), confirmInviteJoin: $("#confirmInviteJoin"), cancelInviteJoin: $("#cancelInviteJoin"), appRoot: $("#appRoot"),
  markers: $("#markers"), spawnOverlay: $("#spawnOverlay"), toggleSpawnOverlay: $("#toggleSpawnOverlay"), editSpawnOverlay: $("#editSpawnOverlay"), editNextSpawn: $("#editNextSpawn"), restoreSpawnOverlay: $("#restoreSpawnOverlay"), overlayEditor: $("#overlayEditor"), mapImage: $("#mapImage"), mapStage: $("#mapStage"), mapViewport: $("#mapViewport"),
  dungeonBoard: $("#dungeonBoard"), dungeonLocationDialog: $("#dungeonLocationDialog"), dungeonLocationTitle: $("#dungeonLocationTitle"), dungeonLocationImage: $("#dungeonLocationImage"), dungeonLocationError: $("#dungeonLocationError"), zoomControls: $("#zoomControls"), mapLegend: $("#mapLegend"), mapError: $("#mapError"),
  eliteView: $("#eliteView"), normalView: $("#normalView"), eliteCards: $("#eliteCards"), eliteName: $("#eliteName"),
  eliteStatus: $("#eliteStatus"), eliteCountdown: $("#eliteCountdown"), eliteRuleBadge: $("#eliteRuleBadge"), eliteRuleText: $("#eliteRuleText"), eliteMinutes: $("#eliteMinutes"), eliteLocation: $("#eliteLocation"), eliteRespawnTime: $("#eliteRespawnTime"), killElite: $("#killElite"),
  bossName: $("#bossName"), bossStatus: $("#bossStatus"), countdown: $("#countdown"), normalMinutes: $("#normalMinutes"),
  normalSelectionLabel: $("#normalSelectionLabel"), timerRule: $("#timerRule"), respawnTime: $("#respawnTime"), killBoss: $("#killBoss"), regionNav: $("#regionNav"),
  nextTitle: $("#nextTitle"), nextBosses: $("#nextBosses"), listTitle: $("#listTitle"), bossCount: $("#bossCount"), bossList: $("#bossList"),
  notificationToggle: $("#notificationToggle"), notificationPanel: $("#notificationPanel"), notificationCount: $("#notificationCount"), notificationList: $("#notificationList"),
  spawnAlertScope: $("#spawnAlertScope"), imminentSpawnDialog: $("#imminentSpawnDialog"),
  suggestionsPanel: $("#suggestionsPanel"), suggestionAlert: $("#suggestionAlert"),
  manualRefresh: $("#manualRefresh"), sessionLabel: $("#sessionLabel"), sessionRole: $("#sessionRole"), userAvatar: $("#userAvatar"), userDisplayName: $("#userDisplayName"), editProfileName: $("#editProfileName"), nameDialog: $("#nameDialog"), nameDialogTitle: $("#nameDialogTitle"), aliasForm: $("#aliasForm"), aliasInput: $("#aliasInput"), cancelAlias: $("#cancelAlias"), switchSession: $("#switchSession"), logout: $("#logout"), sessionPanel: $("#sessionPanel"), ownerPanel: $("#ownerPanel"), memberPanel: $("#memberPanel"), membersPanel: $("#membersPanel"), memberSessionName: $("#memberSessionName"), publicSessionNameForm: $("#publicSessionNameForm"), publicSessionName: $("#publicSessionName"), generateInvite: $("#generateInvite"), copyInvite: $("#copyInvite"), inviteLink: $("#inviteLink"), publicAccessControls: $("#publicAccessControls"), generatePublicAccess: $("#generatePublicAccess"), copyPublicAccess: $("#copyPublicAccess"), publicAccessLink: $("#publicAccessLink"), publicAccessPin: $("#publicAccessPin"), memberList: $("#memberList"), leaveSession: $("#leaveSession"), deleteSession: $("#deleteSession"), historyToggle: $("#historyToggle"), historyPanel: $("#historyPanel"), historyList: $("#historyList"), loadMoreHistory: $("#loadMoreHistory"), changesToggle: $("#changesToggle"), changesDialog: $("#changesDialog"), changesClose: $("#changesClose"), helpToggle: $("#helpToggle"), helpDialog: $("#helpDialog"), helpStepTitle: $("#helpStepTitle"), helpProgress: $("#helpProgress"), helpBack: $("#helpBack"), helpNext: $("#helpNext"), helpClose: $("#helpClose"), timeDialog: $("#timeDialog"), timeDialogTitle: $("#timeDialogTitle"), timeDialogText: $("#timeDialogText"),
  discordWebhookForm: $("#discordWebhookForm"), discordWebhookUrl: $("#discordWebhookUrl"), discordWebhookStatus: $("#discordWebhookStatus"), connectDiscord: $("#connectDiscord"), disconnectDiscord: $("#disconnectDiscord"),
  respawnInput: $("#respawnInput"), estimatedTime: $("#estimatedTime"), estimatedTimeLabel: $("#estimatedTimeLabel"), toast: $("#toast")
};
const mutationControls = ["#killElite", "#estimateElite", "#editEliteTime", "#resetElite", "#eliteMinutes", "#eliteLocation", "#killBoss", "#editTime", "#resetBoss", "#resetNormalTimers", "#normalMinutes", "#editSpawnOverlay", "#editNextSpawn", "#restoreSpawnOverlay", "#saveTime"];
const canMutate = () => capabilities.canEdit && (sessionMode === "guest" || (sharedStateReady && !sharedStateBusy));
const canSuggest = () => capabilities.canSuggest && sessionMode === "publicGuest" && sharedStateReady && !sharedStateBusy;
const profileLabel = (profile) => profile?.inGameAlias ? `${profile.inGameAlias} · ${profile.displayName}` : profile?.displayName || "Guest";
const inviteStorageKey = () => currentUser && activeSession ? `${inviteStoragePrefix}:${currentUser.id}:${activeSession.id}` : null;
const publicGuestNameStorageKey = (code = publicCodeFromUrl()) => `${publicGuestNameKey}:${code}`;

const normalPayload = ({ id, respawnAt, respawnMinutes, estimated }) => ({ id, kind: "normal", respawnAt, respawnMinutes, ...(estimated === true ? { estimated: true } : {}) });
const elitePayload = ({ id, region, respawnAt, lastLocationId, respawnMinutes, estimated }) => ({ id, kind: "elite", region, respawnAt, lastLocationId, respawnMinutes, ...(estimated === true ? { estimated: true } : {}) });
const overlayPayload = ({ id, region, points }) => ({ id, kind: "overlay", region, points });
const nextSpawnPayload = ({ id, bossId, respawnAt, points }) => ({ id, kind: "next-spawn", bossId, respawnAt, points });
const payloadFor = (record) => record.kind === "elite" ? elitePayload(record) : record.kind === "overlay" ? overlayPayload(record) : record.kind === "next-spawn" ? nextSpawnPayload(record) : normalPayload(record);

function applyStoredState(values = {}) {
  normalBosses.forEach((boss) => Object.assign(boss, normalizedBossRecord(boss, values[boss.id])));
  eliteTerritories.forEach((elite) => {
    Object.assign(elite, normalizeEliteRecord(elite.region, values[elite.id]));
    elite.name = `${REGIONS[elite.region].label} Elite`;
  });
  spawnOverlays.forEach((overlay) => Object.assign(overlay, normalizeOverlayRecord(overlay.region, values[overlay.id])));
  nextSpawnRecords.forEach((record) => Object.assign(record, normalizeNextSpawnRecord(record.bossId, values[record.id])));
}

function persistLocal() {
  const records = [...normalBosses, ...eliteTerritories, ...spawnOverlays, ...nextSpawnRecords];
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
  renderDiscordIntegration({ connected: false });
}

function renderDiscordIntegration(integration) {
  elements.discordWebhookStatus.textContent = integration.connected
    ? `Connected as ${integration.webhookName} · channel ${integration.channelId}`
    : "Not connected.";
  elements.disconnectDiscord.hidden = !integration.connected;
}

async function loadDiscordIntegration() {
  if (!capabilities.isOwner || !activeSession) return;
  const sessionId = activeSession.id;
  try {
    const integration = await api("/api/session/discord", { cache: "no-store" });
    if (activeSession?.id === sessionId) renderDiscordIntegration(integration);
  } catch (error) { await handleApiFailure(error); }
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
  pendingSuggestions = [];
  applyStoredState({});
  renderSuggestions();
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
  const serverInvite = activeSession?.inviteUrl ? {
    url: activeSession.inviteUrl,
    expiresAt: activeSession.inviteExpiresAt,
    generation: activeSession.inviteGeneration
  } : null;
  const savedInvite = serverInvite || (key ? readStorage(key) : {});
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
  if (key && serverInvite) localStorage.setItem(key, JSON.stringify(savedInvite));
  elements.inviteLink.value = savedInvite.url;
  elements.inviteLink.textContent = savedInvite.url;
  elements.copyInvite.hidden = false;
}

function showPublicAccess(url = "", pin = "") {
  elements.publicAccessLink.value = url;
  elements.publicAccessLink.textContent = url;
  elements.publicAccessPin.value = pin;
  elements.publicAccessPin.textContent = pin ? `PIN ${pin}` : "";
  elements.copyPublicAccess.hidden = !url;
}

function recordLabel(record) {
  return record.kind === "elite" ? `${REGIONS[record.region].label} Elite` : record.name;
}

function recordLocation(record) {
  if (record.kind === "elite") return ZONES.find(({ id }) => id === record.lastLocationId)?.name ?? REGIONS[record.region].label;
  return record.contentType === "dungeon" ? `${REGIONS[record.region].label} dungeon` : REGIONS[record.region].label;
}

function eliteIsEstimated(elite) {
  return elite.estimated === true || !confirmedEliteRegions.has(elite.region) || elite.respawnMinutes !== getEliteRespawnMinutes(elite.region);
}

function eliteRuleCopy(elite) {
  const defaultMinutes = getEliteRespawnMinutes(elite.region);
  if (confirmedEliteRegions.has(elite.region)) {
    return elite.respawnMinutes === defaultMinutes
      ? { badge: "Confirmed", text: "4 hour respawn after defeat" }
      : { badge: "Override", text: `${elite.respawnMinutes} minute override for this territory` };
  }
  return elite.respawnMinutes === defaultMinutes
    ? { badge: "Default", text: `${defaultMinutes / 60} hour starting estimate until your group confirms a timer` }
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
  [elements.sessionPanel, elements.historyPanel, elements.changesDialog, elements.helpDialog, elements.timeDialog, elements.inviteDialog, elements.nameDialog, elements.dungeonLocationDialog].forEach((dialog) => {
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
  resumablePublicSession = null;
  elements.resumePublicSession.hidden = true;
  elements.resumePublicDivider.hidden = true;
  setPublicResume(false);
  if (inviteCodeFromUrl()) openInviteDialog();
}

async function loadPublicResume() {
  try {
    resumablePublicSession = await api("/api/public/session", { cache: "no-store" });
    elements.resumePublicSession.textContent = `Continue "${resumablePublicSession.session.name}"`;
    elements.resumePublicSession.hidden = false;
    elements.resumePublicDivider.hidden = false;
  } catch { resumablePublicSession = null; }
}

function inviteCodeFromUrl() {
  return new URL(location.href).searchParams.get("join") || "";
}

function hasInviteCode() {
  return Boolean(inviteCodeFromUrl());
}

function publicCodeFromUrl() {
  return new URL(location.href).searchParams.get("public") || "";
}

function hasPublicCode() {
  return Boolean(publicCodeFromUrl());
}

function hasPublicResume() {
  return new URL(location.href).searchParams.get("resume") === "public";
}

function setPublicResume(enabled) {
  const url = new URL(location.href);
  if (enabled) url.searchParams.set("resume", "public");
  else url.searchParams.delete("resume");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

function clearPublicAccessFromUrl() {
  const url = new URL(location.href);
  url.searchParams.delete("public");
  url.searchParams.delete("resume");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

async function resumePublicSession(result = null) {
  try {
    const resumed = result || await api("/api/public/session", { cache: "no-store" });
    clearSharedState();
    sessionMode = "publicGuest";
    localStorage.removeItem(guestModeKey);
    currentUser = resumed.user;
    activeSession = resumed.session;
    confirmedState = {};
    sharedStateReady = false;
    setPublicResume(true);
    return showTracker();
  } catch { showLogin("Could not resume the public session."); }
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
    if (sessionMode === "publicGuest") return resumePublicSession();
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
  else if (record.kind === "next-spawn") Object.assign(record, normalizeNextSpawnRecord(record.bossId, value));
  else Object.assign(record, normalizedBossRecord(record, value));
}

async function submitSuggestion(record, payload) {
  if (!canSuggest()) return false;
  const kind = payload.kind === "next-spawn" ? "next_spawn"
    : payload.kind === "elite" && payload.lastLocationId !== record.lastLocationId ? "location"
      : "kill_time";
  try {
    await api("/api/public/suggestions", {
      method: "POST",
      body: {
        kind,
        recordId: String(payload.kind === "next-spawn" ? payload.bossId : payload.id),
        timerRespawnAt: record.respawnAt ?? null,
        payload
      }
    });
    notify("Suggestion sent");
    return true;
  } catch (error) {
    await handleApiFailure(error);
    return false;
  }
}

async function loadSuggestions() {
  if (sessionMode !== "shared" || activeSession?.accessMode !== "public" || !capabilities.isOwner) {
    pendingSuggestions = [];
    return renderSuggestions();
  }
  try {
    const { items } = await api("/api/session/suggestions", { cache: "no-store" });
    pendingSuggestions = items;
    renderSuggestions();
  } catch (error) { await handleApiFailure(error); }
}

function suggestionSummary(suggestion) {
  const payload = suggestion.payload;
  if (payload.kind === "next-spawn") return `${payload.points.length} next spawn pin${payload.points.length === 1 ? "" : "s"}`;
  if (suggestion.kind === "location") return `location ${auditTarget(payload.lastLocationId)}`;
  const parts = [];
  if ("respawnAt" in payload) parts.push(payload.respawnAt == null ? "timer unknown" : `timer ${new Date(payload.respawnAt).toLocaleString()}`);
  if ("lastLocationId" in payload && payload.lastLocationId !== null) parts.push(`location ${auditTarget(payload.lastLocationId)}`);
  return parts.join(", ") || "timer update";
}

function renderSuggestions() {
  const record = selectedTimerRecord();
  const host = trackerMode === "elite" ? document.querySelector(".elite-control") : document.querySelector(".normal-control");
  if (host && elements.suggestionsPanel.previousElementSibling !== host) host.after(elements.suggestionsPanel);
  const items = record ? pendingSuggestions.filter(({ recordId }) => String(recordId) === String(record.id)) : [];
  const showOwnerSuggestions = sessionMode === "shared" && activeSession?.accessMode === "public" && capabilities.isOwner;
  elements.suggestionAlert.hidden = !showOwnerSuggestions || pendingSuggestions.length === 0;
  elements.suggestionAlert.querySelector("b").textContent = String(pendingSuggestions.length);
  elements.suggestionsPanel.hidden = !showOwnerSuggestions;
  if (elements.suggestionsPanel.hidden) return elements.suggestionsPanel.replaceChildren();
  const title = document.createElement("h3");
  title.textContent = `Guest suggestions for ${record ? recordLabel(record) : "selected timer"}`;
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "suggestions-empty";
    empty.textContent = "No pending suggestions for this timer.";
    return elements.suggestionsPanel.replaceChildren(title, empty);
  }
  elements.suggestionsPanel.replaceChildren(title, ...items.map((suggestion) => {
    const row = document.createElement("article");
    const text = document.createElement("p");
    text.textContent = `${suggestion.actor?.displayName || "Guest"}: ${suggestionSummary(suggestion)}`;
    const accept = document.createElement("button");
    accept.type = "button";
    accept.dataset.suggestionId = suggestion.id;
    accept.dataset.action = "accept";
    accept.textContent = "Accept";
    const reject = document.createElement("button");
    reject.type = "button";
    reject.dataset.suggestionId = suggestion.id;
    reject.dataset.action = "reject";
    reject.textContent = "Reject";
    row.append(text, accept, reject);
    return row;
  }));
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
    const confirmed = await api(sessionMode === "publicGuest" ? "/api/public/state" : "/api/state", { method: "PATCH", body: payload });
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
    const remote = await api(sessionMode === "publicGuest" ? "/api/public/state" : "/api/state", { cache: "no-store" });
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
const selectedNextSpawn = () => nextSpawnRecords.find(({ bossId }) => bossId === selectedNormalId);
const selectedTimerRecord = () => trackerMode === "elite" ? selectedElite() : selectedBoss();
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
  if (showDungeons) {
    overlayEditing = false;
    nextSpawnEditing = false;
  }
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
  const boss = selectedBoss();
  const nextSpawn = selectedNextSpawn();
  const canStartNextSpawn = boss?.contentType === "zone" && getStatus(boss?.respawnAt).state === "cooldown";
  const canUseNextSpawn = canStartNextSpawn && canEditNextSpawn(boss, nextSpawn);
  if (!canUseNextSpawn) nextSpawnEditing = false;
  elements.spawnOverlay.hidden = !spawnOverlayVisible && !nextSpawnEditing;
  const points = [];
  const activePoints = nextSpawnEditing ? (nextSpawn?.points || []) : (overlay?.points || []);
  activePoints.forEach((point, index) => {
    const { x, y } = mapPoint(regionFilter, point);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = `spawn-point${nextSpawnEditing ? " next-spawn-point" : ""}`;
    button.dataset.overlayIndex = index;
    button.style.left = `${x}%`;
    button.style.top = `${y}%`;
    button.setAttribute("aria-label", nextSpawnEditing ? "Remove next spawn pin" : "Remove approximate boss location");
    button.disabled = nextSpawnEditing ? !(canMutate() || canSuggest()) : !canMutate();
    button.textContent = nextSpawnEditing ? "◆" : "☠";
    points.push(button);
  });
  elements.spawnOverlay.replaceChildren(...points);
  elements.spawnOverlay.setAttribute("aria-hidden", String(!overlayEditing && !nextSpawnEditing));
  elements.mapStage.classList.toggle("is-editing", overlayEditing || nextSpawnEditing);
  elements.toggleSpawnOverlay.setAttribute("aria-pressed", String(spawnOverlayVisible));
  elements.toggleSpawnOverlay.setAttribute("aria-label", `${spawnOverlayVisible ? "Hide" : "Show"} approximate boss locations`);
  elements.editSpawnOverlay.setAttribute("aria-pressed", String(overlayEditing));
  elements.editNextSpawn.setAttribute("aria-pressed", String(nextSpawnEditing));
  elements.editSpawnOverlay.textContent = overlayEditing ? "Done adding" : "Add custom boss locations";
  elements.editNextSpawn.textContent = nextSpawnEditing ? "Done adding" : (canSuggest() ? "Suggest next spawn pin" : "Add next spawn pins");
  elements.editSpawnOverlay.disabled = !canMutate() || nextSpawnEditing;
  elements.editNextSpawn.disabled = (!canStartNextSpawn || (!canMutate() && !canSuggest()) || overlayEditing);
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
      return mapMarker({ id: zone.id, className: `boss-marker unknown${location}`, tooltip, x, y, disabled: !canMutate() && !(canSuggest() && getStatus(elite.respawnAt, now).state === "cooldown") });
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
  elements.killElite.querySelector("span").textContent = canSuggest() ? "Suggest Elite defeated now" : "Mark Elite defeated";
  renderMarkers(now);
}

function renderDungeonBoard(now) {
  if (trackerMode !== "dungeon") return;
  const cards = visibleNormalBosses(now);
  elements.dungeonBoard.innerHTML = `<header><div><p class="eyebrow">6 hour default · editable</p><h2>Dungeons</h2></div><span>${cards.length} shown</span></header><div class="dungeon-grid">` + cards.map((boss) => {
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
  elements.normalMinutes.min = boss.contentType === "dungeon" ? "1" : "75";
  elements.normalMinutes.max = boss.contentType === "dungeon" ? "1440" : "180";
  elements.normalMinutes.disabled = !canMutate();
  elements.timerRule.hidden = false;
  elements.timerRule.textContent = boss.contentType === "dungeon"
    ? "6 hour default · editable"
    : "Estimated 75 minute to 3 hour respawn — not confirmed";
  elements.respawnTime.textContent = status.state === "unknown" ? "No kill time recorded" : status.ready ? `Spawned ${formatDuration(status.elapsed)} ago — may already be defeated` : `${boss.estimated || boss.contentType !== "dungeon" ? "Estimated" : "Expected"} at ${formatClock(boss.respawnAt)}`;
  elements.killBoss.querySelector("span").textContent = canSuggest() ? `Suggest ${boss.contentType === "dungeon" ? "dungeon" : "boss"} defeated now` : "Mark boss defeated";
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
    const eliteContext = isElite ? `Elite territory · ${eliteIsEstimated(record) ? `${record.respawnMinutes} min estimate` : `${record.respawnMinutes / 60}h default`}` : null;
    const context = isElite ? `Elite territory · ${record.respawnMinutes / 60}h default` : record.contentType === "dungeon" ? "Dungeon · confirmed 4h" : `${REGIONS[record.region].label} · normal estimate`;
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
  renderSuggestions();
  renderNotifications(now);
  renderSpawnAlertScope();
  renderImminentSpawnDialog(now);
  mutationControls.forEach((selector) => {
    const control = $(selector);
    if (!control || ["#normalMinutes", "#eliteMinutes", "#eliteLocation", "#editSpawnOverlay", "#editNextSpawn"].includes(selector)) return;
    const suggestControl = canSuggest() && ["#killElite", "#estimateElite", "#editEliteTime", "#killBoss", "#editTime", "#saveTime"].includes(selector);
    control.disabled = !canMutate() && !suggestControl;
  });
  elements.overlayEditor.hidden = trackerMode === "dungeon" || (!canMutate() && !canSuggest());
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
  elements.editProfileName.hidden = !["shared", "publicGuest"].includes(sessionMode);
  elements.userAvatar.hidden = sessionMode !== "shared";
  if (currentUser) {
    elements.userAvatar.src = currentUser.avatarUrl;
    elements.userAvatar.alt = `${currentUser.displayName}'s Discord avatar`;
  }
  elements.manualRefresh.hidden = sessionMode === "guest";
  elements.historyToggle.hidden = sessionMode !== "shared";
  elements.logout.hidden = sessionMode === "guest";
  elements.logout.textContent = sessionMode === "publicGuest" ? "Leave session" : "Log out";
  elements.switchSession.textContent = sessionMode === "shared" ? "Session" : "Sign in";
  setMapSurface();
  if (!initialized) {
    initialized = true;
    renderTimer = setInterval(() => render(), 1000);
    pollTimer = setInterval(() => {
      if (!document.hidden) loadSharedState().then(loadSuggestions);
    }, SHARED_STATE_POLL_MS);
  }
  render();
  await loadSharedState();
  await loadSuggestions();
}

async function checkAuth() {
  if (hasPublicCode()) return joinPublicFromUrl();
  if (hasPublicResume()) return resumePublicSession();
  if (sessionMode === "guest" && !hasInviteCode()) return showTracker();
  return refreshMe();
}

async function joinPublicFromUrl() {
  clearSharedState();
  sessionMode = "publicGuest";
  localStorage.removeItem(guestModeKey);
  const code = publicCodeFromUrl();
  const nameKey = publicGuestNameStorageKey(code);
  const savedName = localStorage.getItem(nameKey);
  const displayName = savedName || `Guest-${Math.random().toString(36).slice(2, 6)}`;
  try {
    const result = await api("/api/public/session/join", { method: "POST", body: { code, displayName } });
    localStorage.setItem(nameKey, result.user.displayName);
    currentUser = result.user;
    activeSession = result.session;
    confirmedState = {};
    sharedStateReady = false;
    await showTracker();
    if (!savedName) openNameDialog();
  } catch (error) {
    showLogin("Could not join the public session.");
  }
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
    if (error?.status === 401) {
      showLogin();
      return loadPublicResume();
    }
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
  const publicSession = sessionMode === "publicGuest";
  let message = "";
  try {
    await api(publicSession ? "/api/public/session" : "/api/auth", { method: "DELETE" });
  } catch (error) {
    if (error?.status !== 401) message = publicSession
      ? "Left locally, but the server could not confirm it."
      : "Signed out locally, but the server logout could not be confirmed.";
  } finally {
    if (publicSession) clearPublicAccessFromUrl();
    localStorage.removeItem(guestModeKey);
    sessionMode = "shared";
    showLogin(message, { keepInvite: true });
  }
}

function profileNode(profile) {
  const wrapper = document.createElement("span");
  const avatar = document.createElement(profile.avatarUrl ? "img" : "span");
  if (profile.avatarUrl) {
    avatar.src = profile.avatarUrl;
    avatar.alt = "";
  } else {
    const emojis = ["⚔️", "🛡️", "🧭", "🔥", "⚡", "🌙"];
    const index = [...String(profile.id)].reduce((sum, character) => sum + character.codePointAt(0), 0) % emojis.length;
    avatar.className = "guest-avatar";
    avatar.textContent = emojis[index];
    avatar.setAttribute("aria-hidden", "true");
  }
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

elements.resumePublicSession.addEventListener("click", async () => {
  if (!resumablePublicSession) return;
  await resumePublicSession(resumablePublicSession);
});

elements.switchSession.addEventListener("click", () => {
  if (sessionMode !== "shared") {
    localStorage.removeItem(guestModeKey);
    sessionMode = "shared";
    return showLogin();
  }
  elements.ownerPanel.hidden = !capabilities.isOwner;
  elements.memberPanel.hidden = !capabilities.canLeave;
  elements.memberSessionName.textContent = activeSession.name;
  elements.publicAccessControls.hidden = activeSession.accessMode !== "public";
  elements.publicSessionNameForm.hidden = activeSession.accessMode !== "public";
  elements.publicSessionName.value = activeSession.name || "";
  showPublicAccess(activeSession.publicAccessUrl, activeSession.publicAccessPin);
  showStoredInvite();
  elements.sessionPanel.showModal();
  loadMembers();
  loadDiscordIntegration();
});

elements.discordWebhookForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const webhookUrl = elements.discordWebhookUrl.value.trim();
  if (!webhookUrl) return notify("Discord webhook URL is required");
  elements.connectDiscord.disabled = true;
  try {
    const integration = await api("/api/session/discord", { method: "PUT", body: { webhookUrl } });
    elements.discordWebhookUrl.value = "";
    renderDiscordIntegration(integration);
    notify("Discord notifications connected");
  } catch (error) { await handleApiFailure(error); }
  finally { elements.connectDiscord.disabled = false; }
});

elements.disconnectDiscord.addEventListener("click", async () => {
  elements.disconnectDiscord.disabled = true;
  try {
    renderDiscordIntegration(await api("/api/session/discord", { method: "DELETE" }));
    notify("Discord notifications disconnected");
  } catch (error) { await handleApiFailure(error); }
  finally { elements.disconnectDiscord.disabled = false; }
});

elements.createSession.addEventListener("click", () => completeSetup("/api/sessions"));
elements.createPublicSession.addEventListener("click", () => completeSetup("/api/sessions", { accessMode: "public" }));
elements.publicSessionNameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = elements.publicSessionName.value.trim().slice(0, 16);
  if (!name) return notify("Session name is required");
  const button = elements.publicSessionNameForm.querySelector("button");
  button.disabled = true;
  try {
    const updated = await api("/api/session", { method: "PATCH", body: { name } });
    activeSession.name = updated.name;
    elements.sessionLabel.textContent = updated.name;
    elements.memberSessionName.textContent = updated.name;
    elements.publicSessionName.value = updated.name;
    notify("Session name saved");
  } catch (error) { await handleApiFailure(error); }
  finally { button.disabled = false; }
});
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
  const button = elements.aliasForm.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    if (sessionMode === "publicGuest") {
      const displayName = elements.aliasInput.value.trim().slice(0, 40) || `Guest-${Math.random().toString(36).slice(2, 6)}`;
      const result = await api("/api/public/guest", { method: "PATCH", body: { displayName } });
      currentUser = result.user;
      localStorage.setItem(publicGuestNameStorageKey(), currentUser.displayName);
      elements.aliasInput.value = currentUser.displayName;
      elements.userDisplayName.textContent = currentUser.displayName;
      elements.nameDialog.close();
      notify("Name saved");
      return;
    }
    const result = await api("/api/me", { method: "PATCH", body: { inGameAlias: elements.aliasInput.value } });
    currentUser = result.user;
    elements.userDisplayName.textContent = profileLabel(currentUser);
    elements.nameDialog.close();
    notify("Alias saved");
  } catch (error) {
    await handleApiFailure(error);
  } finally {
    button.disabled = false;
  }
});

function openNameDialog() {
  const isPublicGuest = sessionMode === "publicGuest";
  elements.nameDialogTitle.textContent = isPublicGuest ? "Choose your guest name" : "Edit in-game alias";
  elements.aliasInput.placeholder = isPublicGuest ? "Guest name" : "In-game alias";
  elements.aliasInput.value = isPublicGuest ? currentUser?.displayName || "" : currentUser?.inGameAlias || "";
  if (!elements.nameDialog.open) elements.nameDialog.showModal();
  elements.aliasInput.focus?.();
}

elements.editProfileName.addEventListener("click", openNameDialog);
elements.cancelAlias.addEventListener("click", () => elements.nameDialog.close());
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
elements.changesToggle.addEventListener("click", () => elements.changesDialog.showModal());
elements.changesClose.addEventListener("click", () => elements.changesDialog.close());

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
    if (canSuggest()) {
      if (getStatus(elite.respawnAt).state !== "cooldown") return notify("Elite location suggestions are only available while respawning");
      return submitSuggestion(elite, payloadFor({ ...elite, lastLocationId: id }));
    }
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
  if (!elite.lastLocationId && !canSuggest()) {
    notify("Choose the Elite location first.");
    elements.eliteLocation.focus();
    return;
  }
  const suggested = { ...elite, respawnAt: getRespawnAt(Date.now(), elite.respawnMinutes) };
  if (estimated) suggested.estimated = true;
  else delete suggested.estimated;
  if (canSuggest()) return submitSuggestion(elite, payloadFor(suggested));
  if (elite.respawnAt !== null && !confirm(`Restart the ${REGIONS[elite.region].label} Elite timer from now?`)) return;
  elite.respawnAt = suggested.respawnAt;
  if (estimated) elite.estimated = true;
  else delete elite.estimated;
  if (await persist(elite)) notify(`${REGIONS[elite.region].label} Elite: ${estimated ? "estimated " : ""}${elite.respawnMinutes} minute timer started`);
}

$("#killElite").addEventListener("click", () => startEliteTimer(false));
$("#estimateElite").addEventListener("click", () => startEliteTimer(true));

$("#killBoss").addEventListener("click", async () => {
  const boss = selectedBoss();
  const suggested = { ...boss, respawnAt: getRespawnAt(Date.now(), boss.respawnMinutes) };
  delete suggested.estimated;
  if (canSuggest()) return submitSuggestion(boss, payloadFor(suggested));
  if (boss.respawnAt !== null && !confirm(`Restart the ${boss.name} estimate from now?`)) return;
  boss.respawnAt = suggested.respawnAt;
  delete boss.estimated;
  if (await persist(boss)) notify(`${boss.name}: ${boss.respawnMinutes} minute estimate started`);
});

elements.normalMinutes.addEventListener("input", (event) => {
  const boss = selectedBoss();
  boss.respawnMinutes = boss.contentType === "dungeon" ? clampEliteMinutes(event.target.value) : clampNormalMinutes(event.target.value);
  render();
});
elements.generatePublicAccess.addEventListener("click", async () => {
  try {
    const { url, pin, generation } = await api("/api/session/public-access", { method: "POST" });
    activeSession.publicAccessUrl = url;
    activeSession.publicAccessPin = pin;
    activeSession.publicGeneration = generation;
    showPublicAccess(url, pin);
  } catch (error) { await handleApiFailure(error); }
});
elements.copyPublicAccess.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(elements.publicAccessLink.value);
    notify("Public link copied");
  } catch { notify("Copy failed. Select the public link manually."); }
});
elements.suggestionAlert.addEventListener("click", () => {
  const suggestion = pendingSuggestions[0];
  if (!suggestion) return;
  const id = String(suggestion.recordId);
  if (id.startsWith("elite:")) {
    trackerMode = "elite";
    regionFilter = id.slice(6);
    setMapSurface();
  } else {
    const boss = normalBosses.find((item) => String(item.id) === id);
    if (boss) {
      trackerMode = boss.contentType === "dungeon" ? "dungeon" : "normal";
      contentMode = boss.contentType;
      selectedNormalId = boss.id;
      if (boss.region) regionFilter = boss.region;
      setMapSurface();
    }
  }
  render();
  elements.suggestionsPanel.scrollIntoView({ block: "center", behavior: "smooth" });
});
elements.suggestionsPanel.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-suggestion-id]");
  if (!button) return;
  button.disabled = true;
  try {
    await api(`/api/session/suggestions/${encodeURIComponent(button.dataset.suggestionId)}/${button.dataset.action}`, { method: "POST" });
    await loadSharedState();
    await loadSuggestions();
  } catch (error) { await handleApiFailure(error); }
});
elements.normalMinutes.addEventListener("change", async () => { await persist(selectedBoss()); });
elements.eliteMinutes.addEventListener("input", (event) => {
  const elite = selectedElite();
  elite.respawnMinutes = clampEliteMinutes(event.target.value, getEliteRespawnMinutes(elite.region));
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
    await api(sessionMode === "publicGuest" ? "/api/public/state/reset-normal" : "/api/state/reset-normal", { method: "POST" });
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
  if (type === "elite" && !record.lastLocationId && !canSuggest()) {
    notify("Choose the defeated Elite location first.");
    elements.eliteLocation.focus();
    return;
  }
  const minutes = record.respawnMinutes;
  const killedAt = record.respawnAt !== null ? record.respawnAt - minutes * 60 * 1000 : Date.now();
  elements.respawnInput.value = new Date(killedAt - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  elements.timeDialogTitle.textContent = type === "elite" ? "Enter Elite kill time" : record.contentType === "dungeon" ? "Enter dungeon boss kill time" : "Enter normal boss kill time";
  elements.timeDialogText.textContent = type === "elite" ? `The ${record.respawnMinutes} minute Elite respawn will be calculated from this time.` : `The ${record.respawnMinutes} minute ${record.contentType === "dungeon" ? "dungeon respawn" : "estimate"} will be calculated from this time.`;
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
  const payload = payloadFor({ ...record, respawnAt: getRespawnAt(new Date(elements.respawnInput.value).getTime(), minutes), estimated: elements.estimatedTime.checked });
  if (canSuggest()) {
    if (await submitSuggestion(record, payload)) elements.timeDialog.close();
    return;
  }
  record.respawnAt = payload.respawnAt;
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
    nextSpawnEditing = false;
    spawnOverlayVisible = true;
    localStorage.setItem(overlayPreferenceKey, "on");
  }
  renderSpawnOverlay();
});
elements.editNextSpawn.addEventListener("click", () => {
  nextSpawnEditing = !nextSpawnEditing;
  if (nextSpawnEditing) {
    overlayEditing = false;
    spawnOverlayVisible = true;
    localStorage.setItem(overlayPreferenceKey, "on");
    const boss = selectedBoss();
    const next = selectedNextSpawn();
    if (next && next.respawnAt !== boss?.respawnAt) {
      next.respawnAt = boss.respawnAt;
      next.points = [];
    }
  }
  renderSpawnOverlay();
});
elements.restoreSpawnOverlay.addEventListener("click", async () => {
  const overlay = selectedOverlay();
  overlay.points = (SPAWN_OVERLAYS[regionFilter] || []).map(({ x, y }) => ({ x, y }));
  if (await persist(overlay, "restore-spawn-locations")) notify(`${REGIONS[regionFilter].label} locations cleared`);
});
elements.mapStage.addEventListener("click", async (event) => {
  if (nextSpawnEditing) {
    if (!canMutate() && !canSuggest()) return;
    const boss = selectedBoss();
    const next = selectedNextSpawn();
    if (!boss || !next || !canEditNextSpawn(boss, next)) return notify("Next spawn pins are only available during cooldown");
    const pointButton = event.target.closest(".spawn-point");
    if (pointButton && canMutate()) {
      next.points.splice(Number(pointButton.dataset.overlayIndex), 1);
      await persist(next);
      return;
    }
    if (pointButton) return;
    if (next.points.length >= 7) return notify("Next spawn pin limit reached");
    const rect = elements.mapStage.getBoundingClientRect();
    const point = unmapPoint(regionFilter, {
      x: Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100)),
      y: Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100))
    });
    const pin = { x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 };
    if (canSuggest()) return submitSuggestion(boss, nextSpawnPayload({ ...next, points: [pin] }));
    next.points.push(pin);
    await persist(next);
    return;
  }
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
