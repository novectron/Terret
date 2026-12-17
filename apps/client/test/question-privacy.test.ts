import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { QuestionForm } from "../src/renderer/transcript/QuestionForm.tsx";

const questions = [{ id: "secret", question: "Which token?", header: "", secret: true, options: [], multiSelect: false, allowOther: true }];

it("masks a secret answer without reading a saved draft", () => {
  const getItem = vi.fn();
  vi.stubGlobal("sessionStorage", { getItem });
  try {
    const html = renderToStaticMarkup(createElement(QuestionForm, { questions, draftKey: "question", busy: false, onSubmit: vi.fn() }));
    expect(html).toContain("type=\"password\"");
    expect(getItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("never shows a submitted secret answer", () => {
  const html = renderToStaticMarkup(createElement(QuestionForm, {
    questions, readOnly: true, submitted: { secret: ["private-value"] }, busy: false, onSubmit: vi.fn() }));
  expect(html).not.toContain("private-value");
  expect(html).toContain("Hidden");
});
