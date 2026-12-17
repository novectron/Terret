import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { releaseVersion } from "../apps/client/build/check-version.mjs";
import { verifyRelease } from "./verify-release.mjs";

const directory = resolve(import.meta.dirname, "../release-pair/updates/N1");
const version = releaseVersion().replace(/\d+$/, patch => String(Number(patch) + 1));
const installer = `Terret-${version}-setup.exe`;
await verifyRelease(directory, version, true);
createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const name = url.pathname.slice(1);
  if (!["GET", "HEAD"].includes(request.method) || !["latest.yml", installer].includes(name)) {
    response.writeHead(404).end();
    return;
  }
  const file = join(directory, name);
  response.writeHead(200, {
    "Content-Type": name === installer ? "application/octet-stream" : "text/yaml",
    "Content-Length": statSync(file).size,
    "Cache-Control": "no-store",
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(file).pipe(response);
}).listen(47831, "127.0.0.1", () => console.log("Serving Terret " + version + " on http://127.0.0.1:47831/"));
