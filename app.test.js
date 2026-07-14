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

test("keeps map marker positions out of CSP-blocked inline HTML", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /style="left:\$\{x\}%;top:\$\{y\}%/);
});

test("styles interactive map help for desktop, keyboard, and narrow screens", async () => {
  const css = await readFile(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(css, /\.map-search/);
  assert.match(css, /\.boss-marker:focus-visible::after/);
  assert.match(css, /\.boss-marker\s*\{[^}]*width:\s*128px[^}]*height:\s*64px/s);
  assert.match(css, /\.help-dialog/);
  assert.match(css, /@media \(max-width: 900px\)/);
});

test("visually separates session management from logout", async () => {
  const css = await readFile(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(css, /\.session-chip\s*\{[^}]*gap:\s*(?:8|9|1\d)px/s);
  assert.match(css, /#logout\s*\{[^}]*border-top:[^}]*color:/s);
});

test("releases shared reset state before reloading after a failed reset", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  const handler = app.slice(app.indexOf('$("#resetNormalTimers")'), app.indexOf("function openTimeDialog"));
  assert.match(handler, /catch[\s\S]*reload\s*=\s*authorized/);
  assert.match(handler, /finally[\s\S]*reloadAfterRelease\([\s\S]*sharedStateBusy\s*=\s*false[\s\S]*loadSharedState/);
});

test("documents Discord sessions and local-safe operations without legacy PIN guidance", async () => {
  const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
  const varsExample = await readFile(new URL("./.dev.vars.example", import.meta.url), "utf8");
  for (const variable of ["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "SESSION_SECRET", "APP_ORIGIN"]) {
    assert.match(readme, new RegExp(variable));
    assert.match(varsExample, new RegExp(variable));
  }
  assert.doesNotMatch(`${readme}\n${varsExample}`, /INITIAL_OWNER_DISCORD_ID/);
  assert.match(readme, /Discord OAuth/i);
  assert.match(readme, /owner|writer|reader/i);
  assert.match(readme, /explicit approval/i);
  assert.match(readme, /sanitized/i);
  assert.match(readme, /off.*all.*elite-dungeon/is);
  assert.doesNotMatch(readme, /ACCESS_PIN|four-digit shared PIN|offline queue|anonymous browser actor|POST \/api\/auth|Signed session cookie/i);
  assert.doesNotMatch(readme, /wrangler d1 migrations apply[^\n]*--remote|npx wrangler deploy\s*```/i);
});

test("documents safe regional replacements and the deferred world-map calibration", async () => {
  const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
  assert.match(readme, /replacement regional maps/i);
  assert.match(readme, /same geographic framing/i);
  assert.match(readme, /\{ x, y, width, height \}/);
  assert.match(readme, /local.*percent.*world/is);
});
