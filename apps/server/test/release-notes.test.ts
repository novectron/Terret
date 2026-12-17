import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "../../..");
const read = (name: string) => readFileSync(join(root, name), "utf8");

it("shows how to build and start Terret from source without a versioned installer", () => {
  const guide = read("README.md");
  expect(guide).toMatch(/npm ci\s+npm run build\s+npm run start -w @terret\/client/);
  expect(guide).not.toMatch(/Terret-\d+\.\d+\.\d+[^\s]*-setup\.exe/i);
});

it("explains how to preserve the data folder during an installer upgrade", () => {
  expect(read("docs/user/updates.md")).toMatch(/run the new installer.*Quit Terret.*Retry.*app\\.*keeps .*data\\/i);
});

it("explains when to restore a backup during rollback", () => {
  expect(read("docs/user/updates.md")).toMatch(/older installer.*refus.*version.*Restore backup/i);
});
