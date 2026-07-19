import test from "node:test";
import assert from "node:assert/strict";
import { validateStateUpdate } from "./state-schema.js";

test("accepts only known timer and elite fields", () => {
  assert.deepEqual(validateStateUpdate({ id: 1, kind: "normal", respawnAt: 123, respawnMinutes: 150 }), {
    id: 1, kind: "normal", respawnAt: 123, respawnMinutes: 150
  });
  assert.deepEqual(validateStateUpdate({ id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 456, lastLocationId: 2 }), {
    id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 456, lastLocationId: 2, respawnMinutes: 240
  });
  assert.deepEqual(validateStateUpdate({ id: "elite:nix", kind: "elite", region: "nix", respawnAt: 456, lastLocationId: 26 }), {
    id: "elite:nix", kind: "elite", region: "nix", respawnAt: 456, lastLocationId: 26, respawnMinutes: 360
  });
  assert.deepEqual(validateStateUpdate({ id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 456, lastLocationId: 2, estimated: true }), {
    id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 456, lastLocationId: 2, respawnMinutes: 240, estimated: true
  });
  assert.deepEqual(validateStateUpdate({ id: "elite:talandre", kind: "elite", region: "talandre", respawnAt: 456, lastLocationId: 20, respawnMinutes: 315 }), {
    id: "elite:talandre", kind: "elite", region: "talandre", respawnAt: 456, lastLocationId: 20, respawnMinutes: 315
  });
  assert.equal(validateStateUpdate({ id: "elite:talandre", kind: "elite", region: "talandre", respawnAt: null }).respawnMinutes, 360);
  assert.deepEqual(validateStateUpdate({ id: 101, kind: "normal", respawnAt: 123, respawnMinutes: 300, estimated: true }), {
    id: 101, kind: "normal", respawnAt: 123, respawnMinutes: 300, estimated: true
  });
  assert.deepEqual(validateStateUpdate({ id: 101, respawnAt: null, elite: false }), { id: 101, kind: "normal", respawnAt: null, respawnMinutes: 360 });
  assert.deepEqual(validateStateUpdate({ id: 107, respawnAt: null, elite: false }), { id: 107, kind: "normal", respawnAt: null, respawnMinutes: 360 });
  assert.deepEqual(validateStateUpdate({ id: 1, respawnAt: 123, respawnMinutes: 150, estimated: true }), { id: 1, kind: "normal", respawnAt: 123, respawnMinutes: 150, estimated: true });
  assert.throws(() => validateStateUpdate({ id: 999, respawnAt: 1, elite: false }), /id/i);
  assert.throws(() => validateStateUpdate({ id: 1, respawnAt: "tomorrow", elite: false }), /respawnAt/i);
  assert.throws(() => validateStateUpdate({ id: "elite:laslan", kind: "elite", region: "stonegard", respawnAt: 1, lastLocationId: 2 }), /region/i);
  assert.throws(() => validateStateUpdate({ id: "elite:laslan", kind: "elite", region: "laslan", respawnAt: 1, lastLocationId: 11 }), /location/i);
});

test("accepts only integer timestamps in the JavaScript Date range", () => {
  const maxDate = 8_640_000_000_000_000;
  assert.equal(validateStateUpdate({ id: 1, respawnAt: 0 }).respawnAt, 0);
  assert.equal(validateStateUpdate({ id: 1, respawnAt: maxDate }).respawnAt, maxDate);
  for (const respawnAt of [1e308, 1.5, maxDate + 1]) {
    assert.throws(() => validateStateUpdate({ id: 1, respawnAt }), /respawnAt/i);
  }
});

test("accepts only bounded spawn overlay points for known regions", () => {
  assert.deepEqual(validateStateUpdate({
    id: "overlay:laslan", kind: "overlay", region: "laslan", points: [{ x: 10, y: 20 }], ignored: true
  }), {
    id: "overlay:laslan", kind: "overlay", region: "laslan", points: [{ x: 10, y: 20 }]
  });
  assert.throws(() => validateStateUpdate({ id: "overlay:other", kind: "overlay", region: "other", points: [] }), /region/i);
  assert.throws(() => validateStateUpdate({ id: "overlay:laslan", kind: "overlay", region: "laslan", points: [{ x: -1, y: 20 }] }), /point/i);
  assert.throws(() => validateStateUpdate({ id: "overlay:laslan", kind: "overlay", region: "laslan", points: [{ x: Infinity, y: 20 }] }), /point/i);
  assert.throws(() => validateStateUpdate({ id: "overlay:laslan", kind: "overlay", region: "laslan", points: Array.from({ length: 201 }, () => ({ x: 1, y: 1 })) }), /point/i);
});

test("accepts only bounded next-spawn pins for open-world bosses", () => {
  assert.deepEqual(validateStateUpdate({
    id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: 123, points: [{ x: 10, y: 20 }], ignored: true
  }), {
    id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: 123, points: [{ x: 10, y: 20 }]
  });
  assert.throws(() => validateStateUpdate({ id: "next:101", kind: "next-spawn", bossId: 101, respawnAt: 123, points: [] }), /boss/i);
  assert.throws(() => validateStateUpdate({ id: "next:1", kind: "next-spawn", bossId: 2, respawnAt: 123, points: [] }), /boss/i);
  assert.throws(() => validateStateUpdate({ id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: null, points: [] }), /respawnAt/i);
  assert.throws(() => validateStateUpdate({ id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: 123, points: [{ x: -1, y: 20 }] }), /point/i);
  assert.throws(() => validateStateUpdate({ id: "next:1", kind: "next-spawn", bossId: 1, respawnAt: 123, points: Array.from({ length: 8 }, () => ({ x: 1, y: 1 })) }), /point/i);
});
