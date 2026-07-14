import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getMapUrl } from "./assets.js";

test("resolves the map path from the module location", () => {
  assert.equal(
    getMapUrl("https://example.com/deploy/app.js"),
    "https://example.com/deploy/assets/map.png"
  );
});

test("ships the four supplied regional map images", async () => {
  const expected = { laslan: [563, 722], stonegard: [782, 647], talandre: [889, 594], nix: [829, 794] };
  for (const [name, dimensions] of Object.entries(expected)) {
    const png = await readFile(new URL(`./assets/regions/${name}.png`, import.meta.url));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], dimensions);
  }
});
