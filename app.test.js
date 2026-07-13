import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("starts behind auth and renders every global notification", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  assert.match(app, /fetch\("\/api\/auth"/);
  assert.match(app, /getAllNotifications/);
  assert.match(app, /showTracker/);
  assert.match(app, /function lockTracker[\s\S]*initialized\s*=\s*false/);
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
  assert.match(app, /auditAction/);
  assert.match(app, /Available for/);
  assert.doesNotMatch(app, /Sincronizado|Desconocido|Marcar|Introducir|Resetear|Aparición|próximo boss/);
});

test("edits spawn locations inside the active shared or guest session", async () => {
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
