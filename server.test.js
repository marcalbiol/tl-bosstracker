import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getPreferredPort, isMainModule, startServer } from "./server.js";

test("uses a free port when PORT is missing or invalid", () => {
  assert.equal(getPreferredPort(undefined), 0);
  assert.equal(getPreferredPort("abc"), 0);
});

test("uses PORT when it is valid", () => {
  assert.equal(getPreferredPort("5123"), 5123);
});

test("recognizes the Windows entry script as the main module", () => {
  const script = resolve("server.js");
  assert.equal(isMainModule(pathToFileURL(script).href, script), true);
});

test("starts on some port and returns it", async () => {
  const { server, port } = await startServer();
  try {
    assert.equal(typeof port, "number");
    assert.ok(port > 0);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("renders the Discord session gate and Elite-first English tracker shell", async () => {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  assert.match(html, /<title>TL Boss Tracker<\/title>/);
  assert.match(html, /id="authGate"/);
  assert.match(html, /href="\/api\/auth\/discord"/);
  assert.doesNotMatch(html, /id="pinInput"|access PIN/);
  assert.match(html, /class="tl-mark"/);
  assert.match(html, /id="eliteView"/);
  assert.match(html, /id="eliteCards"/);
  assert.match(html, /id="normalView"/);
  assert.deepEqual([...html.matchAll(/class="tracker-tab[^\"]*" data-tracker="([^"]+)"/g)].map((match) => match[1]), ["elite", "normal", "dungeon"]);
  assert.doesNotMatch(html, /class="content-tabs"|data-content="dungeon"|>Open world</);
  assert.match(html, /id="resetElite"/);
  assert.match(html, /id="resetBoss"/);
  assert.match(html, /id="normalMinutes"[^>]+min="120"[^>]+max="180"/);
  assert.match(html, /id="manualRefresh"/);
  assert.match(html, /Boss alerts/);
  assert.match(html, /id="guestLogin"/);
  assert.match(html, /id="sessionLabel"/);
  assert.match(html, /id="sessionRole"/);
  assert.match(html, /id="sessionSetup"/);
  assert.match(html, /id="ownerPanel"/);
  assert.match(html, /id="historyPanel"/);
  assert.match(html, /id="toggleSpawnOverlay"/);
  assert.match(html, /Approximate and random/);
  assert.match(html, /Made by Muraji/);
  assert.match(html, /id="logout"/);
  assert.doesNotMatch(html, /id="syncState"|Lock tracker/);
  assert.doesNotMatch(html, /Desconocido|Introducir hora|Resetear|Próximas|Mundo abierto|Zona seleccionada/);
});
