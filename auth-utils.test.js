import test from "node:test";
import assert from "node:assert/strict";
import { createSessionToken, isAuthorized, isPinValid } from "./cloudflare/auth-utils.js";

test("validates the shared PIN without accepting different values", () => {
  assert.equal(isPinValid("2408", "2408"), true);
  assert.equal(isPinValid("2409", "2408"), false);
  assert.equal(isPinValid("24080", "2408"), false);
});

test("accepts only an untampered signed session cookie", () => {
  const secret = "test-session-secret";
  const token = createSessionToken(secret);
  const valid = new Request("https://example.com/api/state", { headers: { Cookie: `tl_boss_session=${token}` } });
  const invalid = new Request("https://example.com/api/state", { headers: { Cookie: `tl_boss_session=${token}x` } });
  assert.equal(isAuthorized(valid, secret), true);
  assert.equal(isAuthorized(invalid, secret), false);
  assert.equal(isAuthorized(new Request("https://example.com/api/state"), secret), false);
  assert.throws(() => createSessionToken(""), /secret/i);
});
