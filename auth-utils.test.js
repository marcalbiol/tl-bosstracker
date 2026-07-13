import test from "node:test";
import assert from "node:assert/strict";

const utils = await import("./cloudflare/auth-utils.js");

test("OAuth state is signed, expires, and preserves only a same-origin return path", () => {
  assert.equal(typeof utils.createOauthState, "function");
  const state = utils.createOauthState("secret", "/?join=abc", 1_000);
  assert.deepEqual(utils.verifyOauthState(state, "secret", 600_999), { returnPath: "/?join=abc" });
  assert.equal(utils.verifyOauthState(`${state}x`, "secret", 600_999), null);
  assert.equal(utils.verifyOauthState(state, "secret", 601_000), null);
  assert.equal(utils.validReturnPath("https://evil.example/", "https://tracker.example"), "/");
  assert.equal(utils.validReturnPath("/audit?limit=10", "https://tracker.example"), "/audit?limit=10");
});

test("app tokens are opaque and only their SHA-256 digest is stored", () => {
  assert.equal(typeof utils.randomToken, "function");
  const token = utils.randomToken(32);
  assert.equal(Buffer.from(token, "base64url").length, 32);
  assert.match(utils.hashToken(token), /^[a-f0-9]{64}$/);
  assert.equal(utils.hashToken(token), utils.hashToken(token));
  assert.notEqual(utils.hashToken(token), token);
});

test("mutation origins must exactly match the request origin", () => {
  const sameOrigin = new Request("https://tracker.example/api/state", { method: "PATCH", headers: { Origin: "https://tracker.example" } });
  const otherOrigin = new Request("https://tracker.example/api/state", { method: "PATCH", headers: { Origin: "https://evil.example" } });
  assert.equal(utils.hasSameOrigin(sameOrigin), true);
  assert.equal(utils.hasSameOrigin(otherOrigin), false);
});
