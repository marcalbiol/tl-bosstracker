import test from "node:test";
import assert from "node:assert/strict";
import { DUNGEONS, REGIONS, SPAWN_OVERLAYS, ZONES, mapPoint, unmapPoint } from "./zones.js";

test("contains every trackable zone from the four supplied maps", () => {
  assert.deepEqual(Object.keys(REGIONS), ["laslan", "stonegard", "talandre", "nix"]);
  assert.deepEqual(
    Object.fromEntries(Object.keys(REGIONS).map((region) => [region, ZONES.filter((zone) => zone.region === region).length])),
    { laslan: 8, stonegard: 9, talandre: 6, nix: 5 }
  );
  assert.equal(ZONES.length, 28);
});

test("uses the supplied map dimensions without changing stored coordinates", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(REGIONS).map(([key, { width, height }]) => [key, [width, height]])),
    { laslan: [563, 722], stonegard: [782, 647], talandre: [889, 594], nix: [829, 794] }
  );
  for (const region of Object.keys(REGIONS)) {
    const stored = { x: 37.25, y: 68.5 };
    const roundTrip = unmapPoint(region, mapPoint(region, stored));
    assert.ok(Math.abs(roundTrip.x - stored.x) < 1e-9);
    assert.ok(Math.abs(roundTrip.y - stored.y) < 1e-9);
  }
});

test("uses unique official zone names and valid marker coordinates", () => {
  assert.equal(new Set(ZONES.map(({ name }) => name)).size, ZONES.length);
  assert.ok(ZONES.some(({ name }) => name === "Monolith Wastelands"));
  assert.ok(ZONES.some(({ name }) => name === "Moonlight Desert"));
  assert.equal(ZONES.some(({ name }) => name === "Golden Rye Pastures"), false);
  assert.equal(ZONES.some(({ name }) => name === "Windhill Shores"), false);
  assert.ok(ZONES.every(({ x, y }) => x >= 0 && x <= 100 && y >= 0 && y <= 100));
});

test("contains the supplied dungeons grouped by region", () => {
  assert.equal(DUNGEONS.length, 9);
  assert.deepEqual(
    Object.fromEntries(["laslan", "stonegard", "talandre"].map((region) => [region, DUNGEONS.filter((dungeon) => dungeon.region === region).length])),
    { laslan: 2, stonegard: 4, talandre: 3 }
  );
  assert.ok(DUNGEONS.some(({ name }) => name === "Temple of Truth"));
});

test("starts with no approximate spawn overlays until players add their own", () => {
  assert.deepEqual(Object.keys(SPAWN_OVERLAYS), ["laslan", "stonegard", "talandre", "nix"]);
  assert.deepEqual(Object.fromEntries(Object.entries(SPAWN_OVERLAYS).map(([region, points]) => [region, points.length])), {
    laslan: 0, stonegard: 0, talandre: 0, nix: 0
  });
  assert.ok(Object.values(SPAWN_OVERLAYS).flat().every(({ x, y }) => x >= 0 && x <= 100 && y >= 0 && y <= 100));
});

test("keeps transformed user overlay points inside the replacement map crops", () => {
  for (const [region, points] of Object.entries(SPAWN_OVERLAYS)) {
    assert.deepEqual(
      points.map((point, index) => ({ index, ...mapPoint(region, point) })).filter(({ x, y }) => x < 0 || x > 100 || y < 0 || y > 100),
      [],
      `${region} has overlay points outside the visible crop`
    );
  }
});
