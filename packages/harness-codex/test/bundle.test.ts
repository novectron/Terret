import { describe, expect, it } from "vitest";
import { bundle } from "../scripts/bundle.ts";

describe("Codex type consolidation", () => {
  it("keeps private aliases local to each declaration and preserves comments in sorted output", () => {
    const files = new Map([
      ["SessionSource.ts", 'export type SessionSource = "cli";'],
      ["v2/SessionSource.ts", 'export type SessionSource = "desktop";'],
      ["Ref.ts", 'import type { SessionSource } from "./v2/SessionSource";\n/** Source. */\nexport type Ref = SessionSource;'],
    ]);
    const result = bundle(files);
    expect(result.source).toEqual(bundle(new Map([...files].reverse())).source);
    expect(result.source).toContain("type SessionSource = V2.SessionSource;\n/** Source. */");
    expect(result.source).toContain("export type Ref = Root.Ref;");
    expect(result.declarations.size).toBe(3);
    files.delete("v2/SessionSource.ts");
    expect(() => bundle(files)).toThrow(/Unresolved/);
  });

  it("fails on unexpected generator output", () => {
    expect(() => bundle(new Map([["Item.ts", "export interface Item {}"]]))).toThrow(/Unsupported/);
  });
});
