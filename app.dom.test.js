import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseHTML } from "linkedom";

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
  assert.equal(app.requests.length, sharedRequests);
  assert.ok(JSON.parse(app.storage.getItem("tl-boss-tracker-guest-v1"))[1].respawnAt > Date.now());
});

test("runs create and query-prefilled join setup without legacy claim", async () => {
  const respond = async (path, options = {}) => {
    if (path === "/api/me") return json({ user: profile("new-user"), session: null });
    if (path === "/api/sessions" || path === "/api/session/join") return json({});
    throw new Error(`Unexpected request: ${options.method || "GET"} ${path}`);
  };
  const app = await mount({ url: "http://localhost:8787/?join=invite-code", respond });
  await app.module.appReady;

  assert.equal(app.document.querySelector("#sessionSetup").hidden, false);
  assert.equal(app.document.querySelector("#joinCode").value, "invite-code");
  assert.equal(app.document.querySelector("#claimLegacy"), null);
  assert.match(app.document.querySelector("#discordLogin").getAttribute("href"), /returnTo=/);

  app.document.querySelector("#createSession").click();
  await settle();
  app.document.querySelector("#joinCode").value = "typed-code";
  app.document.querySelector("#joinForm").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.ok(app.requests.some(({ path }) => path === "/api/sessions"));
  assert.equal(JSON.parse(app.requests.find(({ path }) => path === "/api/session/join").options.body).code, "typed-code");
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
  app.document.querySelector("#aliasInput").value = "Muraji";
  app.document.querySelector("#aliasForm").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(JSON.parse(app.requests.find(({ path, options }) => path === "/api/me" && options.method === "PATCH").options.body).inGameAlias, "Muraji");
  assert.match(app.document.querySelector("#userDisplayName").textContent, /Muraji/);
});

async function mountRole(role, extraRespond = async () => json({})) {
  return mount({ respond: async (path, options, requests) => {
    if (path === "/api/me") return json(active(role));
    if (path === "/api/state") return options.method === "PATCH" ? json(JSON.parse(options.body)) : json({});
    return extraRespond(path, options, requests);
  } });
}

test("enforces reader, writer, and owner controls and runs owner member actions", async () => {
  const reader = await mountRole("reader");
  await reader.module.appReady;
  assert.equal(reader.document.querySelector("#killBoss").disabled, true);
  assert.equal(reader.document.querySelector("#editSpawnOverlay").disabled, true);
  reader.document.querySelector("#switchSession").click();
  assert.equal(reader.document.querySelector("#ownerPanel").hidden, true);
  assert.equal(reader.requests.some(({ path }) => path === "/api/session/members"), false);

  const writer = await mountRole("writer");
  await writer.module.appReady;
  assert.equal(writer.document.querySelector("#killBoss").disabled, false);
  writer.document.querySelector("#switchSession").click();
  assert.equal(writer.document.querySelector("#ownerPanel").hidden, true);
  assert.equal(writer.document.querySelector("#memberPanel").hidden, false);
  assert.equal(writer.requests.some(({ path }) => path === "/api/session/members"), false);

  const members = [
    { ...profile("owner"), role: "owner", canWrite: true },
    { ...profile("member"), role: "reader", canWrite: false }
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
  assert.equal(owner.document.querySelectorAll("#memberList article").length, 2);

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
