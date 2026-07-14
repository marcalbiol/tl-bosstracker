import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const localAssetsRoot = resolve(root, ".local-assets");
const localAssetsDir = resolve(localAssetsRoot, `run-${Date.now()}`);
const wranglerBin = resolve(root, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
const frontendPaths = ["index.html", "app.js", "logic.js", "zones.js", "styles.css", "assets"];

function run(command, args) {
  const result = process.platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", command, ...args], {
        cwd: root,
        stdio: "inherit",
        shell: false
      })
    : spawnSync(command, args, { cwd: root, stdio: "inherit", shell: false });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

mkdirSync(localAssetsRoot, { recursive: true });
mkdirSync(localAssetsDir, { recursive: true });

for (const relativePath of frontendPaths) {
  const from = resolve(root, relativePath);
  const to = resolve(localAssetsDir, relativePath);
  if (!existsSync(from)) {
    console.error(`Missing local asset source: ${relativePath}`);
    process.exit(1);
  }
  cpSync(from, to, { recursive: true });
}

run(wranglerBin, ["d1", "migrations", "apply", "tl-boss-tracker", "--local"]);
run(wranglerBin, ["d1", "execute", "tl-boss-tracker", "--local", "--command", "PRAGMA foreign_key_check;"]);
run(wranglerBin, ["dev", "--assets", localAssetsDir]);
