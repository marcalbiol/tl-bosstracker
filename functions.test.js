import test from "node:test";
import assert from "node:assert/strict";
import authHandler from "./netlify/functions/auth.mts";
import stateHandler from "./netlify/functions/state.mts";

test("authenticates the shared PIN and sets a secure cookie", async () => {
  process.env.ACCESS_PIN = "2408";
  process.env.SESSION_SECRET = "test-session-secret";
  const response = await authHandler(new Request("https://example.com/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin: "2408" })
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
});

test("allows the signed cookie on local HTTP development", async () => {
  process.env.ACCESS_PIN = "2408";
  process.env.SESSION_SECRET = "test-session-secret";
  const response = await authHandler(new Request("http://127.0.0.1:8888/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin: "2408" })
  }));

  assert.doesNotMatch(response.headers.get("set-cookie"), /; Secure/);
  assert.match(response.headers.get("set-cookie"), /HttpOnly; SameSite=Strict; Max-Age=2592000/);
});

test("rejects an incorrect PIN", async () => {
  process.env.ACCESS_PIN = "2408";
  process.env.SESSION_SECRET = "test-session-secret";
  const response = await authHandler(new Request("https://example.com/api/auth", {
    method: "POST",
    body: JSON.stringify({ pin: "0000" })
  }));
  assert.equal(response.status, 401);
});

test("protects shared state before opening the blob store", async () => {
  process.env.SESSION_SECRET = "test-session-secret";
  const response = await stateHandler(new Request("https://example.com/api/state"), {});
  assert.equal(response.status, 401);
});
