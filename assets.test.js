import test from "node:test";
import assert from "node:assert/strict";
import { getMapUrl } from "./assets.js";

test("resolves the map path from the module location", () => {
  assert.equal(
    getMapUrl("https://example.com/deploy/app.js"),
    "https://example.com/deploy/assets/map.png"
  );
});
