import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function releaseVersion(root = resolve(import.meta.dirname, "../../..")) {
  const version = path => JSON.parse(readFileSync(resolve(root, path), "utf8")).version;
  const app = version("apps/client/package.json");
  const server = version("package.json");
  if (app !== server || !/^\d+\.\d+\.\d+$/.test(app))
    throw new Error(`Expected matching stable versions in package.json (${server}) and apps/client/package.json (${app}).`);
  return app;
}

export function beforePack() {
  releaseVersion();
}
