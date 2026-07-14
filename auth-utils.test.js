import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const utils = await import("./cloudflare/auth-utils.js");

test("OAuth context keeps return data private, binds state, and supplies PKCE", () => {
  assert.equal(typeof utils.createOauthContext, "function");
  const context = utils.createOauthContext("secret", "/?join=abc", 1_000);
  assert.equal(Buffer.from(context.state, "base64url").length, 32);
  assert.equal(context.state.includes("abc"), false);
  assert.notEqual(context.cookieValue, context.state);
  const verified = utils.verifyOauthContext(context.cookieValue, context.state, "secret", 600_999);
  assert.equal(
    context.codeChallenge,
    createHash("sha256").update(verified.codeVerifier).digest("base64url")
  );
  assert.deepEqual(verified, {
    returnPath: "/?join=abc",
    codeVerifier: verified.codeVerifier
  });
  assert.equal(utils.verifyOauthContext(`${context.cookieValue}x`, context.state, "secret", 600_999), null);
  assert.equal(utils.verifyOauthContext(context.cookieValue, "other-state", "secret", 600_999), null);
  assert.equal(utils.verifyOauthContext(context.cookieValue, context.state, "secret", 601_000), null);
  assert.equal(utils.validReturnPath("https://evil.example/", "https://tracker.example"), "/");
  assert.equal(utils.validReturnPath("https://tracker.example//evil.example/phish", "https://tracker.example"), "/");
  assert.equal(utils.validReturnPath("https://tracker.example/\\evil.example/phish", "https://tracker.example"), "/");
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
