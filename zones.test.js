import test from "node:test";
import assert from "node:assert/strict";
import { DUNGEONS, REGIONS, SPAWN_OVERLAYS, ZONES } from "./zones.js";

test("contains every trackable zone from the four supplied maps", () => {
  assert.deepEqual(Object.keys(REGIONS), ["laslan", "stonegard", "talandre", "nix"]);
  assert.deepEqual(
    Object.fromEntries(Object.keys(REGIONS).map((region) => [region, ZONES.filter((zone) => zone.region === region).length])),
    { laslan: 10, stonegard: 9, talandre: 6, nix: 5 }
  );
  assert.equal(ZONES.length, 30);
});

test("uses unique official zone names and valid marker coordinates", () => {
  assert.equal(new Set(ZONES.map(({ name }) => name)).size, ZONES.length);
  assert.ok(ZONES.some(({ name }) => name === "Monolith Wastelands"));
  assert.ok(ZONES.some(({ name }) => name === "Moonlight Desert"));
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

test("contains approximate spawn overlays for the three supplied maps", () => {
  assert.deepEqual(Object.keys(SPAWN_OVERLAYS), ["stonegard", "laslan", "talandre"]);
  assert.deepEqual(Object.fromEntries(Object.entries(SPAWN_OVERLAYS).map(([region, points]) => [region, points.length])), {
    stonegard: 17, laslan: 13, talandre: 14
  });
  assert.ok(Object.values(SPAWN_OVERLAYS).flat().every(({ x, y }) => x >= 0 && x <= 100 && y >= 0 && y <= 100));
});
