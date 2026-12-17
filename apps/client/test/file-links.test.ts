import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { fileReference, fileUrlTransform, remarkFileLinks } from "../src/renderer/transcript/file-links.ts";
import { Markdown } from "../src/renderer/transcript/Markdown.tsx";
import { TranscriptActionsContext } from "../src/renderer/transcript/actions.ts";
import { selectedFiles } from "../src/renderer/panels/CommitFiles.tsx";

it("keeps local citations through react-markdown and preserves web and in-document anchors", () => {
  const text = "[drive](C:/work/a.ts:9) [file](file:///C:/work/a%20b.ts#L3) [bare](a.ts:12) " +
    "[bad](javascript:alert) [web](https://example.com) [section](#examples) " +
    "\x60src/b.ts:2\x60 \x601 + 2\x60 @with spaces.ts\n\n\x60\x60\x60\nnot-a-link.ts\n\x60\x60\x60";
  const html = renderToStaticMarkup(createElement(TranscriptActionsContext.Provider, { value: { openFile() {} } },
    createElement(Markdown, { text, mentions: { "with spaces.ts": "C:/work/with spaces.ts" } })));
  expect(html.match(/class="link-button"/g)).toHaveLength(5);
  expect(html.match(/<a href=/g)).toHaveLength(2);
  expect(html).toContain('<a href="#examples">section</a>');
  expect(html).toContain('href="https://example.com"');
  expect(html).not.toContain("javascript:");
  expect(fileReference("file:///C:/work/a%20b.ts#L3")).toEqual({ path: "C:/work/a b.ts", line: 3 });
  expect(fileReference("résumé.ts:27", true)).toEqual({ path: "résumé.ts", line: 27 });
  expect(fileReference("資料/概要.ts:3", true)).toEqual({ path: "資料/概要.ts", line: 3 });
  expect(fileReference("a.ts:12:4")).toEqual({ path: "a.ts", line: 12 });
  expect(fileReference("C:%5Cwork%5Ca.ts:4")).toEqual({ path: "C:\\work\\a.ts", line: 4 });
  for (const href of ["javascript:12", "JAVASCRIPT:alert(1)", "data:text/html,x", "vscode://file/a.ts", "vbscript:1", "mailto:a@b.com"]) {
    expect(fileUrlTransform(href, "href")).toBe("");
  }
  expect(fileUrlTransform("file:///C:/private.png", "src")).toBe("");
});

it("links a structured mention with spaces to its selected path and line", () => {
  const tree: import("mdast").Root = { type: "root", children: [{ type: "text", value: "Open @my file.ts:27." }] };
  remarkFileLinks({ mentions: { "my file.ts": "C:/work/my file.ts" } })(tree);
  const link = tree.children.find(n => n.type === "link");
  expect(fileReference(link!.url)).toEqual({ path: "C:/work/my file.ts", line: 27 });
});

it("preselects reviewed paths including renames and honors explicit deselection", () => {
  const reviewed = new Set(["new name.ts"]);
  const file = { path: "C:/repo/old name.ts", movePath: "C:/repo/new name.ts", kind: "update" as const, diff: "" };
  expect(selectedFiles([file], "C:/repo", reviewed, {})).toEqual([file]);
  expect(selectedFiles([file], "C:/repo", reviewed, { [file.path]: false })).toEqual([]);
});
