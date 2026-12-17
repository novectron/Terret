import { expect, it } from "vitest";
import { markdownBlocks, revealStep } from "../src/renderer/transcript/streaming.ts";
import { highlight } from "../src/renderer/ui/highlight.ts";

it("paces uneven bursts, accelerates as the backlog grows and clamps a delayed frame", () => {
  let received = 90, shown = 0;
  const steps = [16, 17, 16, 17, 16].map((elapsed, index) => {
    if (index === 3) received += 90;
    const step = revealStep(received - shown, elapsed);
    shown += step;
    return step;
  });
  expect(steps).toEqual([10, 10, 8, 18, 15]);
  expect(revealStep(150, 1000)).toBe(32);
  expect(revealStep(1, 1)).toBe(1);
});

it("retains finished blocks, fenced blank lines, list continuation and document-wide references", () => {
  const source = "One.\n\n```ts\nlet x\n\nlet y\n```\n\n- one\n\n- two\n\nMore.";
  const parts = markdownBlocks(source);
  expect(parts).toEqual(["One.\n\n", "```ts\nlet x\n\nlet y\n```\n\n", "- one\n\n- two\n\n", "More."]);
  expect(markdownBlocks(source + " Next.").slice(0, -1)).toEqual(parts.slice(0, -1));
  const reference = "[source]\n\nAnswer\n\n[source]: https://example.com";
  expect(markdownBlocks(reference)).toEqual([reference]);
});

it("continues the grammar across streamed multiline tokens and keeps the original text in both themes", async () => {
  const first = await highlight("typescript", "const message = `first\nst");
  const code = first.code + "ill a string`;\nconst ok = true;";
  const next = await highlight("typescript", code, first);
  expect(next.lines[0]).toBe(first.lines[0]);
  expect(next.lines.map(line => line.map(t => t.content).join("")).join("\n")).toBe(code);
  const string = next.lines[1]![0]!;
  expect(string.htmlStyle?.["--shiki-light"]).toBe(first.lines[1]![0]!.htmlStyle?.["--shiki-light"]);
  expect(string.htmlStyle?.["--shiki-light"]).not.toBe(string.htmlStyle?.["--shiki-dark"]);
  expect(await highlight("typescript", code)).toBe(next);
});
