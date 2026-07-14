export const REGIONS = {
  laslan: { label: "Laslan", map: "./assets/regions/laslan.png", width: 563, height: 722, transform: [.89070608, 1.01196512, 12.74746392, 2.93837953] },
  stonegard: { label: "Stonegard", map: "./assets/regions/stonegard.png", width: 782, height: 647, transform: [.93654649, 1.23574219, -1.2912597, -1.01735268] },
  talandre: { label: "Talandre", map: "./assets/regions/talandre.png", width: 889, height: 594, transform: [1, 600 / 594, 0, 0] },
  nix: { label: "Nix", map: "./assets/regions/nix.png", width: 829, height: 794, transform: [.802198, .97456101, 21.79735362, 5.58497063] }
};

export function mapPoint(region, { x, y }) {
  const [scaleX, scaleY, offsetX, offsetY] = REGIONS[region].transform;
  return { x: x * scaleX + offsetX, y: y * scaleY + offsetY };
}

export function unmapPoint(region, { x, y }) {
  const [scaleX, scaleY, offsetX, offsetY] = REGIONS[region].transform;
  return { x: (x - offsetX) / scaleX, y: (y - offsetY) / scaleY };
}

const zoneData = [
  ["laslan", "Fonos Basin", 33.8, 6.4],
  ["laslan", "Ruins of Turayne", 43.8, 29.3],
  ["laslan", "Purelight Hill", 60.9, 39],
  ["laslan", "Shattered Temple", 88.2, 44.3],
  ["laslan", "Blackhowl Plains", 30.1, 51.3],
  ["laslan", "Carmine Forest", 85.5, 60.8],
  ["laslan", "Urstella Fields", 60.3, 67.1],
  ["laslan", "Golden Rye Pastures", 44.9, 77.6],
  ["laslan", "Nesting Grounds", 87.5, 78],
  ["laslan", "Windhill Shores", 47.6, 90.8],
  ["stonegard", "Grayclaw Forest", 53, 14.5],
  ["stonegard", "Akidu Valley", 87, 20.4],
  ["stonegard", "The Raging Wilds", 36, 30.6],
  ["stonegard", "Manawastes", 69.8, 30.4],
  ["stonegard", "Sandworm Lair", 26.9, 41.6],
  ["stonegard", "Moonlight Desert", 41.7, 41.6],
  ["stonegard", "Daybreak Shore", 68.7, 59.9],
  ["stonegard", "Abandoned Stonemason Town", 35.6, 65.5],
  ["stonegard", "Monolith Wastelands", 11.2, 70.3],
  ["talandre", "Swamp of Silence", 6.9, 34.8],
  ["talandre", "Black Anvil Forge", 52.5, 21],
  ["talandre", "Crimson Mansion", 66.9, 47.2],
  ["talandre", "Forest of the Great Tree", 35.8, 56.5],
  ["talandre", "Bercant Manor", 81.5, 73.2],
  ["talandre", "Quietis's Demesne", 61.6, 92],
  ["nix", "Tumgir Hollow", 60.1, 16.8],
  ["nix", "Stillreach", 25.8, 42],
  ["nix", "Scar of Sacrifice", 63.7, 63.1],
  ["nix", "Frozen Nightlands", 16.2, 82.7],
  ["nix", "Entropic Tundra", 67.7, 91.2]
];

export const ZONES = zoneData.map(([region, name, x, y], index) => ({ id: index + 1, region, name, x, y }));

const points = (values) => values.map(([x, y]) => ({ x, y }));

export const SPAWN_OVERLAYS = {
  stonegard: points([[48.9,13.5],[60.7,12.3],[55.1,18.1],[42.3,27.9],[48.5,32.1],[64,30],[75.1,33.8],[83.6,31.4],[35.3,41.3],[75.4,52.6],[80.6,61.8],[26.6,68.3],[45.9,76.7],[43.3,80.8],[12.6,80.4]]),
  laslan: points([[35.2,8.1],[20.2,17.1],[35.3,16.1],[47.7,26],[39.8,30.4],[58.4,33],[48,38.1],[68.4,51.8],[73.1,52.7],[96.3,56.8],[54.2,68.8],[62.2,76.2],[69.4,89.5]]),
  talandre: points([[4.4,10.9],[18.6,20],[11.2,32.2],[18.4,34.9],[50,23],[52.9,24],[63.7,15.7],[60.1,36.5],[64.7,61.3],[68.2,60],[61.9,75.9],[63.9,82.3],[83.8,86.6],[86.2,93.7]])
};

export const DUNGEONS = [
  ["laslan", "Syleus"],
  ["laslan", "Shadow Crypt"],
  ["stonegard", "Sylaveth"],
  ["stonegard", "Ant Nest"],
  ["stonegard", "Sanctum Desire"],
  ["stonegard", "Saurodoma"],
  ["talandre", "Temple of Truth"],
  ["talandre", "Bercant Estate"],
  ["talandre", "Crimson Estate"]
].map(([region, name, locationImage], index) => ({ id: 101 + index, region, name, ...(locationImage ? { locationImage } : {}) }));
