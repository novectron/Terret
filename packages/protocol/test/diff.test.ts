import { expect, it } from "vitest";
import { Methods } from "../src/index.ts";

it("validates working-tree comparisons and diff results", () => {
  const session = { sessionId: "s" };
  const params = Methods["diff.workingTree"].params;
  for (const target of [{ kind: "uncommitted" }, { kind: "index" }, { kind: "base", ref: "refs/remotes/origin/trunk" }]) {
    expect(params.parse({ ...session, target })).toEqual({ ...session, target });
  }
  for (const target of [undefined, { kind: "base" }, { kind: "base", ref: "HEAD~1" }, { kind: "staged" }]) {
    expect(params.safeParse({ ...session, target }).success).toBe(false);
  }
  const oldDiff = { files: [{ kind: "update", path: "old", movePath: "new", diff: "" }], truncated: false };
  expect(Methods["diff.workingTree"].result.parse(oldDiff)).toEqual(oldDiff);
});
