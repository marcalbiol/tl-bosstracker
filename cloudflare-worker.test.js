import test from "node:test";
import assert from "node:assert/strict";
import worker from "./cloudflare/worker.js";

const env = {
  ACCESS_PIN: "2408",
  SESSION_SECRET: "test-session-secret",
  DB: {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return { payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 }) }; },
        async all() { return { results: [{ payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 }) }] }; },
        async run() { return { success: true }; }
      };
    }
  },
  ASSETS: { fetch: () => new Response("asset") }
};

test("Cloudflare Worker authenticates and protects state", async () => {
  const login = await worker.fetch(new Request("https://example.com/api/auth", {
    method: "POST",
    body: JSON.stringify({ pin: "2408" })
  }), env);
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  assert.equal((await worker.fetch(new Request("https://example.com/api/state"), env)).status, 401);
  const state = await worker.fetch(new Request("https://example.com/api/state", { headers: { cookie } }), env);
  assert.deepEqual(await state.json(), { 1: { id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 } });
});

test("Cloudflare Worker validates and persists timer updates", async () => {
  const login = await worker.fetch(new Request("https://example.com/api/auth", {
    method: "POST",
    body: JSON.stringify({ pin: "2408" })
  }), env);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const response = await worker.fetch(new Request("https://example.com/api/state", {
    method: "PATCH",
    headers: { cookie },
    body: JSON.stringify({ id: 1, kind: "normal", respawnAt: 123, respawnMinutes: 150 })
  }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).respawnAt, 123);
});

test("Cloudflare Worker audits shared timer changes without storing a raw IP", async () => {
  const statements = [];
  const auditEnv = {
    ...env,
    DB: {
      prepare(sql) {
        const statement = {
          sql,
          args: [],
          bind(...args) { this.args = args; statements.push(this); return this; },
          async first() { return { payload: JSON.stringify({ id: 1, kind: "normal", respawnAt: null, respawnMinutes: 150 }) }; },
          async run() { return { success: true }; }
        };
        return statement;
      }
    }
  };
  const login = await worker.fetch(new Request("https://example.com/api/auth", { method: "POST", body: JSON.stringify({ pin: "2408" }) }), auditEnv);
  const request = new Request("https://example.com/api/state", {
    method: "PATCH",
    headers: {
      cookie: login.headers.get("set-cookie").split(";")[0],
      "CF-Connecting-IP": "203.0.113.9",
      "CF-Ray": "ray-test",
      "User-Agent": "Audit test",
      "X-Tracker-Actor": "browser-test",
      "X-Tracker-Action": "reset-boss"
    },
    body: JSON.stringify({ id: 1, kind: "normal", respawnAt: 123, respawnMinutes: 150 })
  });
  Object.defineProperty(request, "cf", { value: { country: "ES", colo: "MAD" } });

  assert.equal((await worker.fetch(request, auditEnv)).status, 200);
  assert.equal(statements.length, 3);
  assert.match(statements[2].sql, /INSERT INTO audit_log/);
  assert.equal(statements[2].args.includes("203.0.113.9"), false);
  assert.equal(statements[2].args.includes("reset-boss"), true);
  assert.equal(statements[2].args.includes("browser-test"), true);
});
