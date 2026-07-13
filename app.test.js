import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("starts with Discord or guest and exposes session, member, history, and alert controls", async () => {
  const [app, html] = await Promise.all([
    readFile(new URL("./app.js", import.meta.url), "utf8"),
    readFile(new URL("./index.html", import.meta.url), "utf8")
  ]);
  assert.match(html, /href="\/api\/auth\/discord"/);
  assert.match(html, /id="guestLogin"/);
  assert.match(html, /id="sessionSetup"/);
  assert.match(html, /id="userAvatar"/);
  assert.match(html, /id="sessionRole"/);
  assert.match(html, /id="ownerPanel"/);
  assert.match(html, /id="memberList"/);
  assert.match(html, /id="historyPanel"/);
  assert.match(html, /id="loadMoreHistory"/);
  assert.match(html, /id="spawnAlertScope"/);
  assert.doesNotMatch(html, /PIN|pinInput|authForm/i);
  assert.match(app, /api\("\/api\/me"/);
  assert.match(app, /api\("\/api\/auth"[\s\S]*method:\s*"DELETE"/);
  assert.match(app, /completeSetup\("\/api\/sessions"/);
  assert.match(app, /completeSetup\("\/api\/session\/join"/);
  assert.match(app, /completeSetup\("\/api\/session\/claim-legacy"/);
  assert.match(app, /api\("\/api\/session\/invite"/);
  assert.match(app, /api\("\/api\/session\/members"/);
  assert.match(app, /api\(`\/api\/session\/members\//);
  assert.match(app, /api\("\/api\/session\/membership"/);
  assert.match(app, /api\("\/api\/session"[\s\S]*method:\s*"DELETE"/);
  assert.match(app, /api\(`\/api\/audit\?limit=50/);
  assert.match(app, /nextCursor/);
  assert.match(app, /getSharedCacheKey/);
  assert.match(app, /localStorage\.removeItem\(activeCacheKey/);
  assert.match(app, /getRoleCapabilities/);
  assert.match(app, /mutationControls/);
  assert.match(app, /canEdit/);
  assert.match(app, /invite must be generated/i);
  assert.match(app, /getAllNotifications/);
  assert.match(app, /showTracker/);
  assert.match(app, /Notification\.requestPermission/);
  assert.match(app, /AudioContext/);
  assert.match(app, /getImminentAlerts/);
  assert.match(app, /trackerMode\s*===\s*"dungeon"/);
  assert.doesNotMatch(app, /querySelectorAll\("\.content-tab"\)/);
  assert.match(app, /document\.hidden/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /manualRefresh/);
  assert.match(app, /sessionMode\s*===\s*"guest"/);
  assert.match(app, /guestStorageKey/);
  assert.match(app, /SPAWN_OVERLAYS/);
  assert.match(app, /Available for/);
  assert.doesNotMatch(app, /pendingKey|savePending|syncUpdate|queueMigration|X-Tracker-Actor|X-Tracker-Action|actorId|actorKey/);
  assert.doesNotMatch(app, /Sincronizado|Desconocido|Marcar|Introducir|Resetear|Aparici[oó]n|pr[oó]ximo boss/);
});

test("edits spawn locations inside writable shared or guest sessions", async () => {
  const [app, html] = await Promise.all([
    readFile(new URL("./app.js", import.meta.url), "utf8"),
    readFile(new URL("./index.html", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="editSpawnOverlay"/);
  assert.match(html, /id="restoreSpawnOverlay"/);
  assert.match(app, /overlay:\$\{region\}/);
  assert.match(app, /add-spawn-location/);
  assert.match(app, /remove-spawn-location/);
  assert.match(app, /restore-spawn-locations/);
  assert.match(app, /sessionMode\s*===\s*"guest"/);
});

test("renders untrusted audit and profile values through DOM text APIs", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  assert.match(app, /createElement/);
  assert.match(app, /historyList[\s\S]*textContent/);
  assert.doesNotMatch(app, /historyList\.innerHTML/);
});

test("invalidates async work on auth loss and guards shared, invite, and audit requests", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  assert.match(app, /function showLogin[\s\S]*clearSharedState\(\)/);
  assert.match(app, /async function logout[\s\S]*finally[\s\S]*showLogin/);
  assert.match(app, /sharedStateReady/);
  assert.match(app, /sharedStateBusy/);
  assert.match(app, /createRequestGate/);
  assert.match(app, /generateInvite\.disabled/);
  assert.match(app, /inviteRequests\.isCurrent/);
  assert.match(app, /if \(await persist/);
  assert.match(app, /historyLoading/);
  assert.match(app, /loadMoreHistory\.disabled/);
});

test("disables manual time saving while shared state is unconfirmed or busy", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  assert.match(app, /const mutationControls = \[[^\]]*"#saveTime"/);
});

test("releases shared reset state before reloading after a failed reset", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  const handler = app.slice(app.indexOf('$("#resetNormalTimers")'), app.indexOf("function openTimeDialog"));
  assert.match(handler, /catch[\s\S]*reload\s*=\s*authorized/);
  assert.match(handler, /finally[\s\S]*reloadAfterRelease\([\s\S]*sharedStateBusy\s*=\s*false[\s\S]*loadSharedState/);
});

test("documents Discord sessions and local-safe operations without legacy PIN guidance", async () => {
  const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
  for (const variable of ["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "SESSION_SECRET", "INITIAL_OWNER_DISCORD_ID", "APP_ORIGIN"]) assert.match(readme, new RegExp(variable));
  assert.match(readme, /Discord OAuth/i);
  assert.match(readme, /owner|writer|reader/i);
  assert.match(readme, /explicit approval/i);
  assert.match(readme, /sanitized/i);
  assert.match(readme, /off.*all.*elite-dungeon/is);
  assert.doesNotMatch(readme, /ACCESS_PIN|four-digit shared PIN|offline queue|anonymous browser actor|POST \/api\/auth|Signed session cookie/i);
  assert.doesNotMatch(readme, /wrangler d1 migrations apply[^\n]*--remote|npx wrangler deploy\s*```/i);
});
