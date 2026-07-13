import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";

const HOST = "127.0.0.1";
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml" };

function getPreferredPort(value = process.env.PORT) {
  const port = Number.parseInt(value ?? "", 10);
  return Number.isInteger(port) && port > 0 ? port : 0;
}

function buildApp() {
  return createServer((request, response) => {
    const requested = decodeURIComponent(request.url.split("?")[0]);
    let file = join(process.cwd(), requested === "/" ? "index.html" : requested);
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(process.cwd(), "index.html");
    response.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
    createReadStream(file).pipe(response);
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.listen(port, HOST, () => resolve(server.address().port));
    server.once("error", reject);
  });
}

export async function startServer() {
  const server = buildApp();
  const port = await listen(server, getPreferredPort());
  console.log(`Respawn Atlas: http://${HOST}:${port}${process.env.PORT ? "" : " (puerto libre automatico)"}`);
  return { server, port };
}

export const isMainModule = (importMetaUrl, scriptPath) => Boolean(scriptPath) && importMetaUrl === pathToFileURL(scriptPath).href;

if (isMainModule(import.meta.url, process.argv[1])) {
  startServer().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export { getPreferredPort };
