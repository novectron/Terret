import { expect, it } from "vitest";
import { collectPages, cursorPages } from "../src/index.ts";

it("stops a cursor cycle instead of requesting the same page again", async () => {
  const pages = cursorPages(async cursor => ({ data: [cursor], nextCursor: cursor === "a" ? "b" : "a" }));
  await expect(collectPages(pages)).rejects.toThrow("repeated a pagination cursor");
});
