export function getMapUrl(base = import.meta.url) {
  return new URL("./assets/map.png", base).href;
}
