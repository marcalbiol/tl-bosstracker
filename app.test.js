import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("keeps the frontend free of legacy auth, queues, and actor headers", async () => {
  const [app, html] = await Promise.all([
    readFile(new URL("./app.js", import.meta.url), "utf8"),
    readFile(new URL("./index.html", import.meta.url), "utf8")
  ]);
  assert.doesNotMatch(html, /PIN|pinInput|authForm/i);
  assert.doesNotMatch(app, /pendingKey|savePending|syncUpdate|queueMigration|X-Tracker-Actor|X-Tracker-Action|actorId|actorKey/);
  assert.doesNotMatch(app, /Sincronizado|Desconocido|Marcar|Introducir|Resetear|Aparici[oó]n|pr[oó]ximo boss/);
});

test("keeps spawn-location actions in the static shell", async () => {
  const [app, html] = await Promise.all([
    readFile(new URL("./app.js", import.meta.url), "utf8"),
    readFile(new URL("./index.html", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="editSpawnOverlay"/);
  assert.match(html, /id="restoreSpawnOverlay"/);
  assert.match(app, /add-spawn-location/);
  assert.match(app, /remove-spawn-location/);
  assert.match(app, /restore-spawn-locations/);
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
