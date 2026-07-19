import { clampEliteMinutes, clampNormalMinutes, getEliteRespawnMinutes } from "./logic.js";
import { DUNGEONS, ZONES } from "./zones.js";

const normalId = (id) => Number.isInteger(id) && ((id >= 1 && id <= 30) || (id >= 101 && id <= 109));
const openWorldBossId = (id) => Number.isInteger(id) && id >= 1 && id <= 30;
const regions = new Set(["laslan", "stonegard", "talandre", "nix"]);
const zoneRegions = new Map(ZONES.map(({ id, region }) => [id, region]));
const dungeonDefaults = new Map(DUNGEONS.map(({ id, respawnMinutes }) => [id, respawnMinutes]));

const validateRespawn = (respawnAt) => {
  if (respawnAt !== null && (!Number.isInteger(respawnAt) || respawnAt < 0 || respawnAt > 8_640_000_000_000_000)) throw new Error("Invalid respawnAt");
};

export function validateStateUpdate(value) {
  if (!value) throw new Error("Invalid state update");

  if (value.kind === "overlay") {
    if (!regions.has(value.region) || value.id !== `overlay:${value.region}`) throw new Error("Invalid overlay region");
    if (!Array.isArray(value.points) || value.points.length > 200 || value.points.some(({ x, y } = {}) =>
      !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100
    )) throw new Error("Invalid overlay points");
    return { id: value.id, kind: "overlay", region: value.region, points: value.points.map(({ x, y }) => ({ x, y })) };
  }

  if (value.kind === "next-spawn") {
    if (!openWorldBossId(value.bossId) || value.id !== `next:${value.bossId}`) throw new Error("Invalid next-spawn boss");
    if (!Number.isInteger(value.respawnAt) || value.respawnAt < 0 || value.respawnAt > 8_640_000_000_000_000) throw new Error("Invalid respawnAt");
    if (!Array.isArray(value.points) || value.points.length > 7 || value.points.some(({ x, y } = {}) =>
      !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100
    )) throw new Error("Invalid next-spawn points");
    return { id: value.id, kind: "next-spawn", bossId: value.bossId, respawnAt: value.respawnAt, points: value.points.map(({ x, y }) => ({ x, y })) };
  }

  validateRespawn(value.respawnAt);

  if (value.kind === "elite" || typeof value.id === "string") {
    const region = typeof value.id === "string" && value.id.startsWith("elite:") ? value.id.slice(6) : value.region;
    if (!regions.has(region) || value.id !== `elite:${region}` || value.region !== region) throw new Error("Invalid Elite region");
    const lastLocationId = value.lastLocationId ?? null;
    if (lastLocationId !== null && zoneRegions.get(lastLocationId) !== region) throw new Error("Invalid Elite location");
    return {
      id: value.id,
      kind: "elite",
      region,
      respawnAt: value.respawnAt,
      lastLocationId,
      respawnMinutes: clampEliteMinutes(value.respawnMinutes, getEliteRespawnMinutes(region)),
      ...(value.estimated === true ? { estimated: true } : {})
    };
  }

  if (!normalId(value.id)) throw new Error("Invalid id");
  return {
    id: value.id,
    kind: "normal",
    respawnAt: value.respawnAt,
    respawnMinutes: dungeonDefaults.has(value.id) ? clampEliteMinutes(value.respawnMinutes ?? dungeonDefaults.get(value.id)) : clampNormalMinutes(value.respawnMinutes),
    ...(value.estimated === true ? { estimated: true } : {})
  };
}
