import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseHTML } from "linkedom";
import { DUNGEONS } from "./zones.js";

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const globalKeys = ["window", "document", "location", "history", "localStorage", "navigator", "fetch", "confirm", "setInterval", "clearInterval", "setTimeout", "clearTimeout"];
const originals = Object.fromEntries(globalKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let importId = 0;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { await tick(); await tick(); await tick(); };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const profile = (id, alias = null) => ({ id, username: id, displayName: id, inGameAlias: alias, avatarUrl: `https://cdn.example/${id}.png` });
const active = (role, userId = role, sessionId = `session-${role}`) => ({ user: profile(userId), session: { id: sessionId, name: "Indomitable", role } });

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear()
  };
}

async function mount({ url = "http://localhost:8787/", storage = memoryStorage(), respond }) {
  const { window } = parseHTML(html);
  const location = new URL(url);
  const requests = [];
  window.document.querySelectorAll("dialog").forEach((dialog) => {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
  });
  window.document.querySelectorAll("select").forEach((select) => {
    let value = select.querySelector("option[selected]")?.getAttribute("value") ?? select.querySelector("option")?.getAttribute("value") ?? "";
    Object.defineProperty(select, "value", { configurable: true, get: () => value, set: (next) => { value = String(next); } });
  });
  const globals = {
    window,
    document: window.document,
    location,
    history: { replaceState: (_state, _unused, path) => { location.href = new URL(path, location).href; } },
    localStorage: storage,
    navigator: { clipboard: { writeText: async () => {} } },
    confirm: () => true,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async (path, options = {}) => {
      requests.push({ path: String(path), options });
      return respond(path, options, requests);
    }
  };
  Object.entries(globals).forEach(([key, value]) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }));
  const module = await import(`./app.js?dom-test=${++importId}`);
  return { window, document: window.document, module, requests, storage };
}

after(() => globalKeys.forEach((key) => originals[key] ? Object.defineProperty(globalThis, key, originals[key]) : delete globalThis[key]));

test("boots through an awaitable hook and keeps guest mutations local", async () => {
  const app = await mount({ respond: async () => json({ error: "Unauthorized" }, 401) });
  assert.ok(app.module.appReady instanceof Promise);
  await app.module.appReady;
  assert.equal(app.document.querySelector("#authGate").hidden, false);
  const sharedRequests = app.requests.length;

  app.document.querySelector("#guestLogin").click();
  await tick();
  app.document.querySelector('[data-tracker="normal"]').click();
  app.document.querySelector("#killBoss").click();
  await tick();

  assert.equal(app.document.querySelector("#appRoot").hidden, false);
  assert.equal(app.document.querySelector("#editProfileName").hidden, true);
  assert.equal(app.requests.length, sharedRequests);
  assert.ok(JSON.parse(app.storage.getItem("tl-boss-tracker-guest-v1"))[1].respawnAt > Date.now());
});

test("recovers from a failed map image", async () => {
  const app = await mount({ respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;
  app.document.querySelector("#guestLogin").click();
  await tick();

  app.document.querySelector("#mapImage").dispatchEvent(new app.window.Event("error"));
  assert.equal(app.document.querySelector("#mapError").hidden, false);
  app.document.querySelector("#mapImage").dispatchEvent(new app.window.Event("load"));
  assert.equal(app.document.querySelector("#mapError").hidden, true);
});

test("does not render legacy overlay points outside the replacement map crop", async () => {
  const storage = memoryStorage({
    "tl-boss-tracker-session-mode": "guest",
    "tl-boss-tracker-guest-v1": JSON.stringify({
      "overlay:stonegard": { id: "overlay:stonegard", kind: "overlay", region: "stonegard", points: [{ x: 0.4, y: 21.6 }, { x: 48.9, y: 13.5 }] }
    })
  });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();
  app.document.querySelector('.region-button[data-region="stonegard"]').click();

  assert.equal(app.document.querySelectorAll("#spawnOverlay .spawn-point").length, 1);
  assert.match(app.document.querySelector("#spawnOverlay .spawn-point").getAttribute("style"), /left:44\.5.*top:15\.6/);
});

test("spawn locations start empty for guests and persist across reloads", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();
  const stage = app.document.querySelector("#mapStage");
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  assert.equal(app.document.querySelectorAll("#spawnOverlay .spawn-point").length, 0);

  app.document.querySelector("#editSpawnOverlay").click();
  stage.dispatchEvent(Object.assign(new app.window.Event("click", { bubbles: true }), { clientX: 100, clientY: 50 }));
  await tick();
  assert.equal(app.document.querySelectorAll("#spawnOverlay .spawn-point").length, 1);

  const reloaded = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await reloaded.module.appReady;
  reloaded.document.querySelector('[data-tracker="normal"]').click();
  assert.equal(reloaded.document.querySelectorAll("#spawnOverlay .spawn-point").length, 1);

  reloaded.document.querySelector("#editSpawnOverlay").click();
  reloaded.document.querySelector("#spawnOverlay .spawn-point").dispatchEvent(new reloaded.window.Event("click", { bubbles: true }));
  await tick();
  assert.equal(reloaded.document.querySelectorAll("#spawnOverlay .spawn-point").length, 0);
});

test("shared sessions redraw saved spawn locations from session state", async () => {
  const app = await mount({ respond: async (path, options = {}) => {
    if (path === "/api/me") return json(active("writer"));
    if (path === "/api/state" && !options.method) {
      return json({
        "overlay:laslan": {
          id: "overlay:laslan",
          kind: "overlay",
          region: "laslan",
          points: [{ x: 50, y: 50 }]
        }
      });
    }
    throw new Error(`Unexpected shared-overlay request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();

  const points = app.document.querySelectorAll("#spawnOverlay .spawn-point");
  assert.equal(points.length, 1);
  assert.match(points[0].getAttribute("style"), /left:57\.28.*top:53\.53/);
});

test("shows 75 minutes instead of the old 120 minute default for unknown bosses", async () => {
  const storage = memoryStorage({
    "tl-boss-tracker-session-mode": "guest",
    "tl-boss-tracker-guest-v1": JSON.stringify({ 1: { id: 1, kind: "normal", respawnAt: null, respawnMinutes: 120 } })
  });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#authGate").hidden, true);
  app.document.querySelector('[data-tracker="normal"]').click();
  assert.equal(app.document.querySelector("#normalMinutes").value, "75");
});

test("elite territories use editable respawn minutes, with Laslan defaulting to 240", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#eliteMinutes").value, "240");
  app.document.querySelector("#eliteLocation").value = "2";
  app.document.querySelector("#eliteLocation").dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await tick();
  app.document.querySelector("#killElite").click();
  await tick();

  const laslanSaved = JSON.parse(storage.getItem("tl-boss-tracker-guest-v1"));
  assert.equal(laslanSaved["elite:laslan"].respawnMinutes, 240);
  assert.ok(Math.abs(laslanSaved["elite:laslan"].respawnAt - (Date.now() + 240 * 60_000)) < 5_000);

  app.document.querySelector('.region-button[data-region="talandre"]').click();
  assert.equal(app.document.querySelector("#eliteMinutes").value, "360");
  app.document.querySelector("#eliteMinutes").value = "315";
  app.document.querySelector("#eliteMinutes").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  app.document.querySelector("#eliteMinutes").dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await tick();
  app.document.querySelector("#eliteLocation").value = "20";
  app.document.querySelector("#eliteLocation").dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await tick();
  app.document.querySelector("#killElite").click();
  await tick();

  const talandreSaved = JSON.parse(storage.getItem("tl-boss-tracker-guest-v1"));
  assert.equal(talandreSaved["elite:talandre"].respawnMinutes, 315);
  assert.ok(Math.abs(talandreSaved["elite:talandre"].respawnAt - (Date.now() + 315 * 60_000)) < 5_000);
});

test("elite bosses can be marked as estimated with an expected location", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;

  app.document.querySelector("#eliteLocation").value = "2";
  app.document.querySelector("#eliteLocation").dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await tick();
  app.document.querySelector("#estimateElite").click();
  await tick();

  const saved = JSON.parse(storage.getItem("tl-boss-tracker-guest-v1"));
  assert.equal(saved["elite:laslan"].estimated, true);
  assert.equal(saved["elite:laslan"].lastLocationId, 2);
  assert.equal(app.document.querySelector("#eliteRespawnTime").textContent.startsWith("Estimated at"), true);
  assert.ok(Math.abs(saved["elite:laslan"].respawnAt - (Date.now() + 240 * 60_000)) < 5_000);
});

test("manual dungeon times can be marked estimated in guest storage", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="dungeon"]').click();
  app.document.querySelector("#editTime").click();
  app.document.querySelector("#respawnInput").value = "2026-07-14T12:30";
  app.document.querySelector("#estimatedTime").checked = true;
  app.document.querySelector("#saveTime").click();
  await tick();

  const saved = JSON.parse(storage.getItem("tl-boss-tracker-guest-v1"));
  assert.equal(saved[101].estimated, true);
});

test("uses editable six-hour dungeon timers in every region", async () => {
  const storage = memoryStorage({
    "tl-boss-tracker-session-mode": "guest",
    "tl-boss-tracker-guest-v1": JSON.stringify({ 101: { id: 101, kind: "normal", respawnAt: null, respawnMinutes: 240 } })
  });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="dungeon"]').click();

  const rule = app.document.querySelector("#timerRule");
  assert.equal(app.document.querySelector("#bossName").textContent, "Syleus");
  assert.equal(app.document.querySelector("#normalMinutes").disabled, false);
  assert.equal(app.document.querySelector("#normalMinutes").value, "360");
  assert.equal(rule.hidden, false);
  assert.equal(rule.textContent, "6 hour default · editable");
  app.document.querySelector("#normalMinutes").value = "300";
  app.document.querySelector("#normalMinutes").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  app.document.querySelector("#normalMinutes").dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await tick();
  assert.equal(JSON.parse(storage.getItem("tl-boss-tracker-guest-v1"))[101].respawnMinutes, 300);

  app.document.querySelector('#dungeonBoard [data-id="107"]').click();
  assert.equal(app.document.querySelector("#bossName").textContent, "Temple of Truth");
  assert.equal(app.document.querySelector("#normalMinutes").value, "360");
  assert.equal(rule.textContent, "6 hour default · editable");
});

test("manual normal boss times can be marked estimated in guest storage", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  const app = await mount({ storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();
  app.document.querySelector("#editTime").click();
  assert.equal(app.document.querySelector("#estimatedTimeLabel").hidden, false);
  app.document.querySelector("#respawnInput").value = "2026-07-14T12:30";
  app.document.querySelector("#estimatedTime").checked = true;
  app.document.querySelector("#saveTime").click();
  await tick();

  const saved = JSON.parse(storage.getItem("tl-boss-tracker-guest-v1"));
  assert.equal(saved[1].estimated, true);
});

test("shows dungeon location photos only when configured and handles image failures", async () => {
  DUNGEONS[0].locationImage = "./assets/dungeons/syleus.png";
  try {
    const app = await mount({ respond: async () => json({ error: "Unauthorized" }, 401) });
    await app.module.appReady;
    app.document.querySelector("#guestLogin").click();
    await tick();
    app.document.querySelector('[data-tracker="dungeon"]').click();

    assert.equal(app.document.querySelectorAll(".dungeon-photo").length, 1);
    assert.equal(app.document.querySelectorAll(".dungeon-card:not(:has(.dungeon-photo))").length, DUNGEONS.length - 1);
    app.document.querySelector(".dungeon-photo").click();
    assert.equal(app.document.querySelector("#dungeonLocationDialog").open, true);
    assert.equal(app.document.querySelector("#dungeonLocationTitle").textContent, "Syleus location");
    app.document.querySelector("#dungeonLocationImage").dispatchEvent(new app.window.Event("error"));
    assert.equal(app.document.querySelector("#dungeonLocationError").hidden, false);
  } finally {
    delete DUNGEONS[0].locationImage;
  }
});

test("shows inline onboarding and opens the five-step Help guide only from the navbar", async () => {
  const app = await mount({ respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;

  assert.match(app.document.querySelector("#authHowTo").textContent, /Discord.*Guest.*shared session/s);
  assert.match(app.document.querySelector("#setupHowTo").textContent, /Create.*Join.*roles/s);
  assert.equal(Boolean(app.document.querySelector("#helpDialog").open), false);

  app.document.querySelector("#guestLogin").click();
  await tick();
  app.document.querySelector("#helpToggle").click();
  assert.equal(app.document.querySelector("#helpDialog").open, true);
  assert.equal(app.document.querySelector("#helpStepTitle").textContent, "Choose how to enter");
  assert.equal(app.document.querySelectorAll("#helpDialog [data-help-step]").length, 5);

  app.document.querySelector("#helpNext").click();
  assert.equal(app.document.querySelector("#helpStepTitle").textContent, "Share a session");
  app.document.querySelector("#helpClose").click();
  assert.equal(app.document.querySelector("#helpDialog").open, false);

  app.document.querySelector("#helpToggle").click();
  assert.equal(app.document.querySelector("#helpStepTitle").textContent, "Choose how to enter");
  app.document.querySelector("#helpClose").click();
  app.document.querySelector("#changesToggle").click();
  assert.equal(app.document.querySelector("#changesDialog").open, true);
  assert.match(app.document.querySelector("#changesDialog").textContent, /Discord channel webhook/);
  app.document.querySelector("#changesClose").click();
  assert.equal(app.document.querySelector("#changesDialog").open, false);
});

test("shows an invite confirmation dialog before joining from a query link", async () => {
  const respond = async (path, options = {}) => {
    if (path === "/api/me") return json({ user: profile("new-user"), session: null });
    if (path === "/api/session/join") return json({});
    throw new Error(`Unexpected request: ${options.method || "GET"} ${path}`);
  };
  const app = await mount({ url: "http://localhost:8787/?join=invite-code", respond });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#sessionSetup").hidden, false);
  assert.equal(app.document.querySelector("#inviteDialog").open, true);
  assert.equal(app.document.querySelector("#joinCode").value, "invite-code");

  app.document.querySelector("#cancelInviteJoin").click();
  assert.equal(app.document.querySelector("#inviteDialog").open, false);
  assert.equal(app.document.querySelector("#joinCode").value, "");
  assert.equal(app.window.location.search, "");
});

test("invite links interrupt guest auto-entry and ask before joining", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  const app = await mount({ url: "http://localhost:8787/?join=invite-code", storage, respond: async () => json({ error: "Unauthorized" }, 401) });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#authGate").hidden, false);
  assert.equal(app.document.querySelector("#appRoot").hidden, true);
  assert.equal(app.document.querySelector("#inviteDialog").open, true);

  app.document.querySelector("#cancelInviteJoin").click();
  await tick();
  assert.equal(app.document.querySelector("#inviteDialog").open, false);
  assert.equal(app.document.querySelector("#appRoot").hidden, false);
});

test("an authenticated OAuth return resolves an invite before restoring guest mode", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest" });
  let joined = false;
  const app = await mount({ url: "http://localhost:8787/?join=target-code", storage, respond: async (path, options = {}) => {
    if (path === "/api/me") return json(joined ? active("reader", "guest-user", "target-session") : { user: profile("guest-user"), session: null });
    if (path === "/api/session/join") { joined = true; return json({}); }
    throw new Error(`Unexpected OAuth invite request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  assert.ok(app.requests.some(({ path }) => path === "/api/me"));
  assert.equal(app.document.querySelector("#inviteDialog").open, true);
  app.document.querySelector("#confirmInviteJoin").click();
  await settle();
  assert.equal(JSON.parse(app.requests.find(({ path }) => path === "/api/session/join").options.body).code, "target-code");
  assert.equal(app.document.querySelector("#sessionLabel").textContent, "Indomitable");
  assert.equal(storage.getItem("tl-boss-tracker-session-mode"), null);
});

test("an invite replaces the current session without a second confirmation", async () => {
  let switched = false;
  const app = await mount({ url: "http://localhost:8787/?join=target-code", respond: async (path, options = {}) => {
    if (path === "/api/me") return json(active("reader", "member", switched ? "target" : "current"));
    if (path === "/api/state") return json({});
    if (path === "/api/session/join") {
      switched = true;
      return json({});
    }
    throw new Error(`Unexpected switch request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#inviteDialog").open, true);
  app.document.querySelector("#confirmInviteJoin").click();
  await settle();
  assert.equal(JSON.parse(app.requests.filter(({ path }) => path === "/api/session/join").at(-1).options.body).code, "target-code");
  assert.equal(app.requests.filter(({ path }) => path === "/api/session/join").length, 1);
  assert.equal(app.document.querySelector("#sessionLabel").textContent, "Indomitable");
});

test("joining another session replaces a previous owner session and shows the current members", async () => {
  let joined = false;
  const targetMembers = [
    { ...profile("target-owner"), role: "owner", canWrite: true },
    { ...profile("target-member"), role: "reader", canWrite: false }
  ];
  const app = await mount({ url: "http://localhost:8787/?join=target-code", respond: async (path, options = {}) => {
    if (path === "/api/me") return joined
      ? json({ user: profile("owner"), session: { id: "target", name: "Target Squad", role: "reader" } })
      : json({ user: profile("owner"), session: { id: "old", name: "Old Squad", role: "owner", inviteExpiresAt: Date.now() + 60_000, inviteGeneration: 1 } });
    if (path === "/api/state") return json({});
    if (path === "/api/session/join") {
      joined = true;
      return json({});
    }
    if (path === "/api/session/members") return json({ members: targetMembers });
    throw new Error(`Unexpected session-replace request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  app.document.querySelector("#confirmInviteJoin").click();
  await settle();
  assert.equal(app.document.querySelector("#sessionRole").textContent, "reader");

  app.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(app.document.querySelector("#memberSessionName").textContent, "Target Squad");
  assert.equal(app.requests.some(({ path }) => path === "/api/session/members"), true);
  assert.equal(app.document.querySelectorAll("#memberList article").length, 2);
  assert.match(app.document.querySelector("#memberList").textContent, /target-owner/);
  assert.match(app.document.querySelector("#memberList").textContent, /target-member/);
});

test("runs create and accepts query-prefilled join setup without legacy claim", async () => {
  const respond = async (path, options = {}) => {
    if (path === "/api/me") return json({ user: profile("new-user"), session: null });
    if (path === "/api/sessions" || path === "/api/session/join") return json({});
    throw new Error(`Unexpected request: ${options.method || "GET"} ${path}`);
  };
  const app = await mount({ url: "http://localhost:8787/?join=invite-code", respond });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#sessionSetup").hidden, false);
  assert.equal(app.document.querySelector("#joinCode").value, "invite-code");
  assert.equal(app.document.querySelector("#inviteDialog").open, true);
  assert.equal(app.document.querySelector("#claimLegacy"), null);
  assert.match(app.document.querySelector("#discordLogin").getAttribute("href"), /returnTo=/);

  app.document.querySelector("#confirmInviteJoin").click();
  await settle();

  app.document.querySelector("#createSession").click();
  await settle();
  app.document.querySelector("#joinCode").value = "typed-code";
  app.document.querySelector("#joinForm").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.ok(app.requests.some(({ path }) => path === "/api/sessions"));
  assert.equal(JSON.parse(app.requests.filter(({ path }) => path === "/api/session/join").at(-1).options.body).code, "typed-code");
});

test("creates public sessions from setup", async () => {
  const app = await mount({ respond: async (path, options = {}) => {
    if (path === "/api/me") return json({ user: profile("new-user"), session: null });
    if (path === "/api/sessions") return json({});
    throw new Error(`Unexpected public create request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  app.document.querySelector("#createPublicSession").click();
  await settle();

  const body = JSON.parse(app.requests.find(({ path }) => path === "/api/sessions").options.body);
  assert.deepEqual(body, { accessMode: "public" });
});

test("public query links enter read-only suggestion mode without Discord", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-public-guest-name:other-code": "OldName" });
  const app = await mount({ url: "http://localhost:8787/?public=public-code", storage, respond: async (path, options = {}) => {
    if (path === "/api/public/session" && options.method === "DELETE") return json({ left: true });
    if (path === "/api/public/session/join") return json({
      user: { id: "guest-1", displayName: "Scout" },
      session: { id: "public-session", name: "Public", role: "publicGuest", accessMode: "public", canSuggest: true, canWrite: false }
    });
    if (path === "/api/public/guest") return json({ user: { id: "guest-1", displayName: JSON.parse(options.body).displayName } });
    if (path === "/api/public/state") return json({});
    throw new Error(`Unexpected public guest request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#appRoot").hidden, false);
  assert.equal(app.document.querySelector("#killElite").textContent.trim(), "Suggest Elite defeated now");
  app.document.querySelector('[data-tracker="normal"]').click();
  assert.equal(app.document.querySelector("#killBoss").disabled, false);
  assert.equal(app.document.querySelector("#killBoss").textContent.trim(), "Suggest boss defeated now");
  assert.equal(app.document.querySelector("#editSpawnOverlay").disabled, true);
  assert.match(app.document.querySelector("#sessionRole").textContent, /publicGuest/);
  assert.equal(JSON.parse(app.requests.find(({ path }) => path === "/api/public/session/join").options.body).code, "public-code");
  assert.notEqual(JSON.parse(app.requests.find(({ path }) => path === "/api/public/session/join").options.body).displayName, "OldName");
  assert.equal(new URL(app.window.location.href).searchParams.get("public"), "public-code");
  const nameDialog = app.document.querySelector("#nameDialog");
  assert.equal(nameDialog.open, true);
  assert.equal(app.document.querySelector("#aliasInput").value, "Scout");
  app.document.querySelector("#cancelAlias").click();
  assert.equal(nameDialog.open, false);
  assert.equal(app.requests.some(({ path }) => path === "/api/public/guest"), false);
  app.document.querySelector("#editProfileName").click();
  assert.equal(nameDialog.open, true);
  app.document.querySelector("#aliasInput").value = "Scout Two";
  app.document.querySelector("#aliasForm").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.equal(JSON.parse(app.requests.find(({ path }) => path === "/api/public/guest").options.body).displayName, "Scout Two");
  assert.equal(storage.getItem("tl-boss-tracker-public-guest-name:public-code"), "Scout Two");
  assert.equal(app.document.querySelector("#userDisplayName").textContent, "Scout Two");
  assert.equal(nameDialog.open, false);
  app.document.querySelector("#logout").click();
  await settle();
  assert.equal(new URL(app.window.location.href).searchParams.has("public"), false);
  assert.equal(app.document.querySelector("#authGate").hidden, false);
});

test("offers an active public guest session from the home page", async () => {
  const resumed = {
    user: { id: "guest-1", displayName: "Scout" },
    session: { id: "public-session", name: "Public Hunt", role: "publicGuest", accessMode: "public", canSuggest: true, canWrite: false }
  };
  const app = await mount({ respond: async (path) => {
    if (path === "/api/me") return json({ error: "Unauthorized" }, 401);
    if (path === "/api/public/session") return json(resumed);
    if (path === "/api/public/state") return json({});
    throw new Error(`Unexpected public resume request: GET ${path}`);
  } });
  await app.module.appReady;

  const resume = app.document.querySelector("#resumePublicSession");
  assert.ok(resume);
  assert.equal(resume.hidden, false);
  assert.equal(resume.textContent, 'Continue "Public Hunt"');
  resume.click();
  await settle();
  assert.equal(app.document.querySelector("#appRoot").hidden, false);
  assert.equal(Boolean(app.document.querySelector("#nameDialog").open), false);
  assert.equal(app.document.querySelector("#sessionLabel").textContent, "Public Hunt");
  assert.equal(new URL(app.window.location.href).searchParams.get("resume"), "public");

  const refreshed = await mount({ url: app.window.location.href, respond: async (path, options = {}) => {
    if (path === "/api/public/session" && options.method === "DELETE") return json({ left: true });
    if (path === "/api/public/session") return json(resumed);
    if (path === "/api/public/state") return json({});
    throw new Error(`Unexpected refreshed public session request: GET ${path}`);
  } });
  await refreshed.module.appReady;
  assert.equal(refreshed.document.querySelector("#appRoot").hidden, false);
  assert.equal(Boolean(refreshed.document.querySelector("#nameDialog").open), false);
  assert.equal(refreshed.document.querySelector("#sessionLabel").textContent, "Public Hunt");
  assert.equal(refreshed.document.querySelector("#logout").hidden, false);
  assert.equal(refreshed.document.querySelector("#logout").textContent, "Leave session");
  refreshed.document.querySelector("#logout").click();
  await settle();
  assert.equal(refreshed.document.querySelector("#authGate").hidden, false);
  assert.equal(new URL(refreshed.window.location.href).searchParams.has("resume"), false);
  assert.ok(refreshed.requests.some(({ path, options }) => path === "/api/public/session" && options.method === "DELETE"));
});

test("does not reopen the guest name dialog when a public link is refreshed", async () => {
  const storage = memoryStorage();
  const respond = async (path, options = {}) => {
    if (path === "/api/public/session/join") return json({
      user: { id: "guest-1", displayName: JSON.parse(options.body).displayName },
      session: { id: "public-session", name: "Public", role: "publicGuest", accessMode: "public", canSuggest: true, canWrite: false }
    });
    if (path === "/api/public/state") return json({});
    throw new Error(`Unexpected refreshed public link request: ${options.method || "GET"} ${path}`);
  };
  const first = await mount({ url: "http://localhost:8787/?public=public-code", storage, respond });
  await first.module.appReady;
  assert.equal(first.document.querySelector("#nameDialog").open, true);

  const refreshed = await mount({ url: "http://localhost:8787/?public=public-code", storage, respond });
  await refreshed.module.appReady;
  assert.equal(Boolean(refreshed.document.querySelector("#nameDialog").open), false);
});

test("public guests can suggest boss timers and next spawn locations", async () => {
  const suggestions = [];
  const app = await mount({ url: "http://localhost:8787/?public=public-code", respond: async (path, options = {}) => {
    if (path === "/api/public/session/join") return json({
      user: { id: "guest-1", displayName: "Scout" },
      session: { id: "public-session", name: "Public", role: "publicGuest", accessMode: "public", canSuggest: true, canWrite: false }
    });
    if (path === "/api/public/state") return json({
      1: { id: 1, kind: "normal", respawnAt: Date.now() + 45 * 60_000, respawnMinutes: 75 }
    });
    if (path === "/api/public/suggestions") {
      suggestions.push(JSON.parse(options.body));
      return json({ id: suggestions.length });
    }
    throw new Error(`Unexpected public suggestion request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();
  await settle();

  app.document.querySelector("#killBoss").click();
  await settle();
  assert.equal(suggestions.at(-1).kind, "kill_time");
  assert.equal(suggestions.at(-1).recordId, "1");

  const stage = app.document.querySelector("#mapStage");
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  assert.equal(app.document.querySelector("#editNextSpawn").disabled, false);
  app.document.querySelector("#editNextSpawn").click();
  assert.equal(app.document.querySelector("#editSpawnOverlay").disabled, true);
  stage.dispatchEvent(Object.assign(new app.window.Event("click", { bubbles: true }), { clientX: 120, clientY: 40 }));
  await settle();

  assert.equal(suggestions.at(-1).kind, "next_spawn");
  assert.equal(suggestions.at(-1).recordId, "1");
  assert.equal(suggestions.at(-1).payload.kind, "next-spawn");
  assert.equal(suggestions.at(-1).payload.bossId, 1);
  assert.equal(suggestions.at(-1).payload.points.length, 1);
});

test("public guests can suggest Elite locations and dungeon timers", async () => {
  const suggestions = [];
  const app = await mount({ url: "http://localhost:8787/?public=public-code", respond: async (path, options = {}) => {
    if (path === "/api/public/session/join") return json({
      user: { id: "guest-1", displayName: "Scout" },
      session: { id: "public-session", name: "Public", role: "publicGuest", accessMode: "public", canSuggest: true, canWrite: false }
    });
    if (path === "/api/public/state") return json({
      "elite:laslan": { id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: Date.now() + 45 * 60_000, respawnMinutes: 240, lastLocationId: 1 }
    });
    if (path === "/api/public/suggestions") {
      suggestions.push(JSON.parse(options.body));
      return json({ id: suggestions.length });
    }
    throw new Error(`Unexpected public Elite suggestion request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#killElite").textContent.trim(), "Suggest Elite defeated now");
  app.document.querySelector('#markers [data-id="2"]').click();
  await settle();
  assert.equal(suggestions.at(-1).kind, "location");
  assert.equal(suggestions.at(-1).recordId, "elite:laslan");
  assert.equal(suggestions.at(-1).payload.lastLocationId, 2);

  app.document.querySelector("#killElite").click();
  await settle();
  assert.equal(suggestions.at(-1).kind, "kill_time");
  assert.equal(suggestions.at(-1).recordId, "elite:laslan");

  app.document.querySelector('[data-tracker="dungeon"]').click();
  assert.equal(app.document.querySelector("#killBoss").textContent.trim(), "Suggest dungeon defeated now");
  app.document.querySelector("#killBoss").click();
  await settle();
  assert.equal(suggestions.at(-1).kind, "kill_time");
  assert.equal(suggestions.at(-1).recordId, "101");
});

test("public owners see and resolve selected timer suggestions", async () => {
  let suggestions = [{
    id: "s1",
    kind: "location",
    recordId: "elite:laslan",
    timerRespawnAt: 123456,
    payload: { id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 123456, respawnMinutes: 240, lastLocationId: 2 },
    actor: { displayName: "Scout" }
  }];
  const app = await mount({ respond: async (path, options = {}) => {
    if (path === "/api/me") return json({
      user: profile("owner"),
      session: { id: "public-session", name: "Public", role: "owner", accessMode: "public" }
    });
    if (path === "/api/state") return json({
      "elite:laslan": { id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 123456, respawnMinutes: 240, lastLocationId: 1 }
    });
    if (path === "/api/session/suggestions") return json({ items: suggestions });
    if (path === "/api/session/suggestions/s1/accept") {
      suggestions = [];
      return json({ id: "s1", status: "accepted", payload: { id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 123456, respawnMinutes: 240, lastLocationId: 2 } });
    }
    throw new Error(`Unexpected owner suggestion request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#suggestionAlert").hidden, false);
  assert.equal(app.document.querySelector("#suggestionAlert b").textContent, "1");
  assert.equal(app.document.querySelector("#suggestionsPanel").hidden, false);
  assert.match(app.document.querySelector("#suggestionsPanel").textContent, /Guest suggestions for Laslan Elite/);
  assert.match(app.document.querySelector("#suggestionsPanel").textContent, /Scout: location/);
  app.document.querySelector('#suggestionsPanel [data-action="accept"]').click();
  await settle();
  assert.equal(app.document.querySelector("#suggestionsPanel").hidden, false);
  assert.match(app.document.querySelector("#suggestionsPanel").textContent, /No pending suggestions/);
  assert.equal(app.document.querySelector("#suggestionAlert").hidden, true);
});

test("public owners can rename the session with a 16 character label", async () => {
  const app = await mount({ respond: async (path, options = {}) => {
    if (path === "/api/me") return json({
      user: profile("owner"),
      session: { id: "public-session", name: "Public", role: "owner", accessMode: "public" }
    });
    if (path === "/api/state") return json({});
    if (path === "/api/session/suggestions") return json({ items: [] });
    if (path === "/api/session") return json({ id: "public-session", name: JSON.parse(options.body).name, accessMode: "public" });
    throw new Error(`Unexpected public rename request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  app.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(app.document.querySelector("#publicSessionNameForm").hidden, false);
  app.document.querySelector("#publicSessionName").value = "ServerCommunityLong";
  app.document.querySelector("#publicSessionNameForm").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(JSON.parse(app.requests.find(({ path }) => path === "/api/session").options.body).name, "ServerCommunityL");
  assert.equal(app.document.querySelector("#sessionLabel").textContent, "ServerCommunityL");
});

test("lets a signed-in user edit their in-game alias", async () => {
  const app = await mount({ respond: async (path, options) => {
    if (path === "/api/me" && !options.method) return json(active("writer", "discord-name"));
    if (path === "/api/me" && options.method === "PATCH") return json({ user: profile("discord-name", JSON.parse(options.body).inGameAlias), session: active("writer").session });
    if (path === "/api/state") return json({});
    throw new Error(`Unexpected alias request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  assert.match(app.document.querySelector("#userDisplayName").textContent, /discord-name/);
  assert.equal(app.document.querySelector("#editProfileName").hidden, false);
  app.document.querySelector("#editProfileName").click();
  assert.equal(app.document.querySelector("#nameDialog").open, true);
  app.document.querySelector("#aliasInput").value = "Muraji";
  app.document.querySelector("#aliasForm").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(JSON.parse(app.requests.find(({ path, options }) => path === "/api/me" && options.method === "PATCH").options.body).inGameAlias, "Muraji");
  assert.match(app.document.querySelector("#userDisplayName").textContent, /Muraji/);
  assert.equal(app.document.querySelector("#nameDialog").open, false);
});

async function mountRole(role, extraRespond = null) {
  return mount({ respond: async (path, options, requests) => {
    if (path === "/api/me") return json(active(role));
    if (path === "/api/state") return options.method === "PATCH" ? json(JSON.parse(options.body)) : json({});
    if (extraRespond) return extraRespond(path, options, requests);
    if (path === "/api/session/members") return json({ members: [{ ...profile("owner"), role: "owner", canWrite: true }, { ...profile(role), role, canWrite: role !== "reader" }] });
    return json({});
  } });
}

test("enforces reader, writer, and owner controls and runs owner member actions", async () => {
  const reader = await mountRole("reader");
  await reader.module.appReady;
  assert.equal(reader.document.querySelector("#killBoss").disabled, true);
  assert.equal(reader.document.querySelector("#editSpawnOverlay").disabled, true);
  reader.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(reader.document.querySelector("#ownerPanel").hidden, true);
  assert.equal(reader.requests.some(({ path }) => path === "/api/session/members"), true);

  const writer = await mountRole("writer");
  await writer.module.appReady;
  assert.equal(writer.document.querySelector("#killBoss").disabled, false);
  writer.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(writer.document.querySelector("#ownerPanel").hidden, true);
  assert.equal(writer.document.querySelector("#memberPanel").hidden, false);
  assert.equal(writer.requests.some(({ path }) => path === "/api/session/members"), true);

  const members = [
    { ...profile("owner"), role: "owner", canWrite: true },
    { ...profile("member"), role: "reader", canWrite: false },
    { id: "guest-1", displayName: "Guest-0vxs", role: "reader", canWrite: false, publicGuest: true }
  ];
  const owner = await mountRole("owner", async (path, options) => {
    if (path === "/api/session/members" && !options.method) return json({ members });
    if (path === "/api/session/invite") return json({ url: "https://example.test/join" });
    if (path.startsWith("/api/session/members/") && ["PATCH", "DELETE"].includes(options.method)) return json({});
    throw new Error(`Unexpected owner request: ${options.method || "GET"} ${path}`);
  });
  await owner.module.appReady;
  owner.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(owner.document.querySelector("#ownerPanel").hidden, false);
  assert.equal(owner.document.querySelector("#memberPanel").hidden, true);
  assert.equal(owner.document.querySelectorAll("#memberList article").length, 3);
  const guestRow = owner.document.querySelector('[data-user-id="guest-1"]');
  assert.equal(guestRow.querySelector("img"), null);
  assert.ok(guestRow.querySelector(".guest-avatar")?.textContent);
  assert.equal(owner.document.querySelector("#generateInvite").textContent, "Invite Discord user");
  assert.equal(owner.document.querySelector("#generatePublicAccess").textContent, "Invite guest (link + PIN)");

  owner.document.querySelector("#generateInvite").click();
  await settle();
  assert.equal(owner.document.querySelector("#inviteLink").value, "https://example.test/join");
  owner.document.querySelector('[data-action="permission"]').click();
  await settle();
  assert.ok(owner.requests.some(({ path, options }) => path.endsWith("/member") && options.method === "PATCH"));
  owner.document.querySelector('[data-action="kick"]').click();
  await settle();
  assert.ok(owner.requests.some(({ path, options }) => path.endsWith("/member") && options.method === "DELETE"));
  assert.equal(owner.document.querySelector("#inviteLink").value, "");
  assert.equal(owner.document.querySelector("#copyInvite").hidden, true);
});

test("only owners can manage the session Discord webhook", async () => {
  const reader = await mountRole("reader");
  await reader.module.appReady;
  reader.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(reader.requests.some(({ path }) => path === "/api/session/discord"), false);

  let connected = false;
  const owner = await mount({ respond: async (path, options = {}) => {
    if (path === "/api/me") return json(active("owner"));
    if (path === "/api/state") return json({});
    if (path === "/api/session/members") return json({ members: [{ ...profile("owner"), role: "owner", canWrite: true }] });
    if (path === "/api/session/discord" && !options.method) return json(connected
      ? { connected: true, webhookName: "Boss Tracker", channelId: "987654321098765432" }
      : { connected: false });
    if (path === "/api/session/discord" && options.method === "PUT") {
      connected = true;
      assert.deepEqual(JSON.parse(options.body), { webhookUrl: "https://discord.com/api/webhooks/123/token-value" });
      return json({ connected: true, webhookName: "Boss Tracker", channelId: "987654321098765432" });
    }
    if (path === "/api/session/discord" && options.method === "DELETE") {
      connected = false;
      return json({ connected: false });
    }
    throw new Error(`Unexpected Discord UI request: ${options.method || "GET"} ${path}`);
  } });
  await owner.module.appReady;
  owner.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(owner.document.querySelector("#discordWebhookUrl").type, "password");
  assert.match(owner.document.querySelector("#discordWebhookStatus").textContent, /Not connected/);

  owner.document.querySelector("#discordWebhookUrl").value = "https://discord.com/api/webhooks/123/token-value";
  owner.document.querySelector("#discordWebhookForm").dispatchEvent(new owner.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.match(owner.document.querySelector("#discordWebhookStatus").textContent, /Boss Tracker/);
  assert.equal(owner.document.querySelector("#disconnectDiscord").hidden, false);

  owner.document.querySelector("#disconnectDiscord").click();
  await settle();
  assert.match(owner.document.querySelector("#discordWebhookStatus").textContent, /Not connected/);
  assert.equal(owner.requests.filter(({ path }) => path === "/api/session/discord").length, 3);
});

test("restores a still-current owner invite after reloading", async () => {
  const storage = memoryStorage();
  const expiresAt = Date.now() + 60_000;
  const ownerState = { user: profile("owner"), session: { id: "shared", name: "Shared", role: "owner", inviteExpiresAt: expiresAt, inviteGeneration: 4 } };
  const first = await mount({ storage, respond: async (path, options = {}) => {
    if (path === "/api/me") return json(ownerState);
    if (path === "/api/state") return json({});
    if (path === "/api/session/members") return json({ members: [] });
    if (path === "/api/session/invite") return json({ url: "https://example.test/?join=persisted", expiresAt, generation: 4 });
    throw new Error(`Unexpected persisted invite request: ${options.method || "GET"} ${path}`);
  } });
  await first.module.appReady;
  first.document.querySelector("#switchSession").click();
  first.document.querySelector("#generateInvite").click();
  await settle();
  assert.match(storage.getItem("tl-boss-tracker-invite-v1:owner:shared"), /persisted/);

  const reloaded = await mount({ storage, respond: async (path) => path === "/api/me" ? json(ownerState) : path === "/api/state" ? json({}) : json({ members: [] }) });
  await reloaded.module.appReady;
  reloaded.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(reloaded.document.querySelector("#inviteLink").value, "https://example.test/?join=persisted");
  assert.equal(reloaded.document.querySelector("#copyInvite").hidden, false);
});

test("restores a still-current owner invite from the session", async () => {
  const expiresAt = Date.now() + 60_000;
  const ownerState = {
    user: profile("owner"),
    session: {
      id: "shared",
      name: "Shared",
      role: "owner",
      inviteExpiresAt: expiresAt,
      inviteGeneration: 4,
      inviteUrl: "https://example.test/?join=session-code"
    }
  };
  const app = await mount({ respond: async (path) => path === "/api/me" ? json(ownerState) : path === "/api/state" ? json({}) : json({ members: [] }) });
  await app.module.appReady;

  app.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(app.document.querySelector("#inviteLink").value, "https://example.test/?join=session-code");
  assert.equal(app.document.querySelector("#copyInvite").hidden, false);
  assert.match(app.storage.getItem("tl-boss-tracker-invite-v1:owner:shared"), /session-code/);
});

test("restores public guest access from the owner session", async () => {
  const ownerState = {
    user: profile("owner"),
    session: {
      id: "shared",
      name: "Shared",
      role: "owner",
      accessMode: "public",
      publicAccessUrl: "https://example.test/?public=guest-code",
      publicAccessPin: "ABC123"
    }
  };
  const app = await mount({ respond: async (path) => path === "/api/me" ? json(ownerState) : path === "/api/state" ? json({}) : json({ members: [] }) });
  await app.module.appReady;

  app.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(app.document.querySelector("#publicAccessLink").value, "https://example.test/?public=guest-code");
  assert.equal(app.document.querySelector("#publicAccessPin").value, "ABC123");
  assert.equal(app.document.querySelector("#copyPublicAccess").hidden, false);
});

test("keeps a still-current owner invite after logout and login", async () => {
  const storage = memoryStorage();
  const expiresAt = Date.now() + 60_000;
  const ownerState = { user: profile("owner"), session: { id: "shared", name: "Shared", role: "owner", inviteExpiresAt: expiresAt, inviteGeneration: 4 } };
  const first = await mount({ storage, respond: async (path, options = {}) => {
    if (path === "/api/me") return json(ownerState);
    if (path === "/api/state") return json({});
    if (path === "/api/session/members") return json({ members: [] });
    if (path === "/api/session/invite") return json({ url: "https://example.test/?join=persisted", expiresAt, generation: 4 });
    if (path === "/api/auth" && options.method === "DELETE") return json({});
    throw new Error(`Unexpected logout invite request: ${options.method || "GET"} ${path}`);
  } });
  await first.module.appReady;
  first.document.querySelector("#switchSession").click();
  first.document.querySelector("#generateInvite").click();
  await settle();

  first.document.querySelector("#logout").click();
  await settle();
  assert.match(storage.getItem("tl-boss-tracker-invite-v1:owner:shared"), /persisted/);

  const returned = await mount({ storage, respond: async (path) => path === "/api/me" ? json(ownerState) : path === "/api/state" ? json({}) : json({ members: [] }) });
  await returned.module.appReady;
  returned.document.querySelector("#switchSession").click();
  await settle();
  assert.equal(returned.document.querySelector("#inviteLink").value, "https://example.test/?join=persisted");
  assert.equal(returned.document.querySelector("#copyInvite").hidden, false);
});

test("renders sanitized paginated history once while load-more is busy", async () => {
  const nextPage = deferred();
  let auditCalls = 0;
  const app = await mountRole("reader", async (path) => {
    if (path.startsWith("/api/audit")) {
      auditCalls += 1;
      if (auditCalls === 1) return json({ items: [{ id: 2, action: "timer_updated", record: "1", timestamp: Date.now(), actor: { ...profile("<img onerror=boom>"), avatarUrl: "https://cdn.example/avatar.png" }, before: null, after: { respawnAt: null } }], nextCursor: "1" });
      return nextPage.promise;
    }
    throw new Error(`Unexpected history request: ${path}`);
  });
  await app.module.appReady;
  app.document.querySelector("#historyToggle").click();
  await settle();

  const history = app.document.querySelector("#historyList");
  assert.equal(history.querySelectorAll("article").length, 1);
  assert.equal(history.querySelectorAll("img").length, 1);
  assert.match(history.textContent, /<img onerror=boom>/);

  app.document.querySelector("#loadMoreHistory").click();
  app.document.querySelector("#loadMoreHistory").click();
  await tick();
  assert.equal(auditCalls, 2);
  assert.equal(app.document.querySelector("#loadMoreHistory").disabled, true);
  nextPage.resolve(json({ items: [{ id: 1, action: "member_joined", record: null, timestamp: Date.now(), actor: profile("member"), before: null, after: null }], nextCursor: null }));
  await settle();
  assert.equal(history.querySelectorAll("article").length, 2);
  assert.equal(app.document.querySelector("#loadMoreHistory").hidden, true);
});

test("namespaces confirmed caches and clears them on logout and kick-style access loss", async () => {
  const storage = memoryStorage();
  const cacheA = "tl-boss-tracker-cache-v1:user-a:session-a";
  const cacheB = "tl-boss-tracker-cache-v1:user-b:session-b";
  const stateA = { 1: { id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 } };
  const appA = await mount({ storage, respond: async (path) => path === "/api/me" ? json(active("writer", "user-a", "session-a")) : json(stateA) });
  await appA.module.appReady;
  assert.deepEqual(JSON.parse(storage.getItem(cacheA)), stateA);

  const appB = await mount({ storage, respond: async (path, options) => {
    if (path === "/api/me") return json(active("writer", "user-b", "session-b"));
    if (path === "/api/state") return json({});
    if (path === "/api/auth" && options.method === "DELETE") return json({ error: "failed" }, 500);
    throw new Error(`Unexpected cache request: ${path}`);
  } });
  await appB.module.appReady;
  assert.deepEqual(JSON.parse(storage.getItem(cacheB)), {});
  appB.document.querySelector("#logout").click();
  await settle();
  assert.equal(storage.getItem(cacheB), null);
  assert.notEqual(storage.getItem(cacheA), null);

  let meCalls = 0;
  const lost = await mount({ storage, respond: async (path) => {
    if (path === "/api/me") {
      meCalls += 1;
      return json(meCalls === 1 ? active("writer", "user-a", "session-a") : { user: profile("user-a"), session: null });
    }
    if (path === "/api/state") return json({ error: "Forbidden" }, 403);
    throw new Error(`Unexpected access-loss request: ${path}`);
  } });
  await lost.module.appReady;
  await settle();
  assert.equal(storage.getItem(cacheA), null);
  assert.equal(lost.document.querySelector("#sessionSetup").hidden, false);
});

test("public writers use the public state endpoint", async () => {
  const resumed = {
    user: { id: "guest-1", displayName: "Scout" },
    session: { id: "public-session", name: "Public Hunt", role: "writer", accessMode: "public", canWrite: true, canSuggest: false }
  };
  const app = await mount({ url: "http://localhost:8787/?resume=public", respond: async (path, options = {}) => {
    if (path === "/api/public/session") return json(resumed);
    if (path === "/api/public/state") return json({});
    if (path === "/api/public/state" && options.method === "PATCH") return json(JSON.parse(options.body));
    throw new Error(`Unexpected public forbidden request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;

  app.document.querySelector('[data-tracker="normal"]').click();
  app.document.querySelector("#killBoss").click();
  await settle();

  assert.equal(app.requests.some(({ path, options }) => path === "/api/public/state" && options.method === "PATCH"), true);
});

test("migrates and applies all alert scopes through the live select", async () => {
  const storage = memoryStorage({ "tl-boss-tracker-session-mode": "guest", "tl-boss-tracker-alerts": "on" });
  const app = await mount({ storage, respond: async () => { throw new Error("Guest mode must not fetch"); } });
  await app.module.appReady;
  const scope = app.document.querySelector("#spawnAlertScope");
  assert.equal(scope.value, "all");
  assert.equal(storage.getItem("tl-boss-tracker-alerts"), "all");

  scope.value = "elite-dungeon";
  scope.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await tick();
  assert.equal(storage.getItem("tl-boss-tracker-alerts"), "elite-dungeon");
  scope.value = "off";
  scope.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  assert.equal(storage.getItem("tl-boss-tracker-alerts"), "off");
});

test("shows a persistent imminent spawn panel with time and location", async () => {
  const storage = memoryStorage({
    "tl-boss-tracker-session-mode": "guest",
    "tl-boss-tracker-alerts": "all",
    "tl-boss-tracker-guest-v1": JSON.stringify({
      1: { id: 1, kind: "normal", respawnAt: Date.now() + 9 * 60_000, respawnMinutes: 75 }
    })
  });
  const app = await mount({ storage, respond: async () => { throw new Error("Guest mode must not fetch"); } });
  await app.module.appReady;
  const panel = app.document.querySelector("#imminentSpawnDialog");

  assert.equal(panel.hidden, false);
  assert.match(panel.textContent, /Fonos Basin/);
  assert.match(panel.textContent, /Laslan/);
  assert.match(panel.textContent, /0[89]:/);
});

test("disables manual time saving while a shared refresh is in flight", async () => {
  const refresh = deferred();
  let stateCalls = 0;
  const app = await mount({ respond: async (path, options) => {
    if (path === "/api/me") return json(active("writer"));
    if (path === "/api/state" && !options.method) {
      stateCalls += 1;
      return stateCalls === 1 ? json({}) : refresh.promise;
    }
    throw new Error(`Unexpected manual-time request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();
  app.document.querySelector("#editTime").click();
  assert.equal(app.document.querySelector("#saveTime").disabled, false);

  app.document.querySelector("#manualRefresh").click();
  await tick();
  assert.equal(app.document.querySelector("#saveTime").disabled, true);
  refresh.resolve(json({}));
  await settle();
  assert.equal(app.document.querySelector("#saveTime").disabled, false);
});

test("ignores stale GET, PATCH, invite, and audit responses after logout", async () => {
  const storage = memoryStorage();
  const staleGet = deferred();
  const getApp = await mount({ storage, respond: async (path, options) => {
    if (path === "/api/me") return json(active("owner", "stale", "get"));
    if (path === "/api/state") return staleGet.promise;
    if (path === "/api/auth" && options.method === "DELETE") return json({});
    throw new Error(`Unexpected stale GET request: ${path}`);
  } });
  await tick();
  getApp.document.querySelector("#logout").click();
  await settle();
  staleGet.resolve(json({ 1: { id: 1, kind: "normal", respawnAt: Date.now() + 60_000, respawnMinutes: 150 } }));
  await getApp.module.appReady;
  assert.equal(storage.getItem("tl-boss-tracker-cache-v1:stale:get"), null);
  assert.equal(getApp.document.querySelector("#authGate").hidden, false);

  const patch = deferred();
  const invite = deferred();
  const audit = deferred();
  const app = await mount({ storage, respond: async (path, options) => {
    if (path === "/api/me") return json(active("owner", "stale", "all"));
    if (path === "/api/state") return options.method === "PATCH" ? patch.promise : json({});
    if (path === "/api/session/members") return json({ members: [] });
    if (path === "/api/session/invite") return invite.promise;
    if (path.startsWith("/api/audit")) return audit.promise;
    if (path === "/api/auth" && options.method === "DELETE") return json({});
    throw new Error(`Unexpected stale response request: ${options.method || "GET"} ${path}`);
  } });
  await app.module.appReady;
  app.document.querySelector('[data-tracker="normal"]').click();
  app.document.querySelector("#killBoss").click();
  app.document.querySelector("#switchSession").click();
  app.document.querySelector("#generateInvite").click();
  app.document.querySelector("#historyToggle").click();
  await tick();
  assert.equal(app.document.querySelector("#generateInvite").disabled, true);
  assert.equal(app.document.querySelector("#loadMoreHistory").disabled, true);
  app.document.querySelector("#logout").click();
  await settle();
  patch.resolve(json({ id: 1, kind: "normal", respawnAt: Date.now() + 60_000, respawnMinutes: 150 }));
  invite.resolve(json({ url: "https://example.test/stale" }));
  audit.resolve(json({ items: [{ id: 1, action: "timer_updated", record: "1", timestamp: Date.now(), actor: profile("stale"), before: null, after: null }], nextCursor: null }));
  await settle();

  assert.equal(app.document.querySelector("#appRoot").hidden, true);
  assert.equal(app.document.querySelector("#inviteLink").value, "");
  assert.equal(app.document.querySelectorAll("#historyList article").length, 0);
  assert.equal(storage.getItem("tl-boss-tracker-cache-v1:stale:all"), null);
});
