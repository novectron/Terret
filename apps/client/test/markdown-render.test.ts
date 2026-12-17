import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Markdown } from "../src/renderer/transcript/Markdown.tsx";
import { allowsMermaidSource } from "../src/renderer/transcript/mermaid-source.ts";

const reply = (text: string, streaming = false) => renderToStaticMarkup(createElement(Markdown, { text, replyId: "reply", streaming }));

it("typesets inline and display math in replies and preserves MathML", () => {
  const html = reply("Solve $x^2$ and $2 + 2$.\n\n$$\\frac{1}{2}$$\n\n$$\n\\begin{aligned}\na &= b \\\\\n\nc &= d\n\\end{aligned}\n$$\n\nDone.");
  expect(html.match(/<math[\s>]/g)).toHaveLength(4);
  expect(html.match(/class="katex-display"/g)).toHaveLength(2);
  expect(html).toContain('<annotation encoding="application/x-tex">x^2</annotation>');
});

it("leaves prices as text even alongside equations and Markdown links", () => {
  const prices = "$5 and $10";
  expect(reply(prices)).toContain(`<p>${prices}</p>`);
  const html = reply("$5 and $10, or $20 via [this link](https://example.com). Solve $x+1$. Range $5–$10.");
  expect(html).toContain(prices);
  expect(html).toContain('$20 via <a href="https://example.com" target="_blank" rel="noopener noreferrer">this link</a>');
  expect(html).toContain("$5–$10");
  expect(html.match(/<math[\s>]/g)).toHaveLength(1);
});

it("keeps prompt text, code fences, and untrusted KaTeX commands inert", () => {
  const text = "$x^2$";
  expect(renderToStaticMarkup(createElement(Markdown, { text, prompt: true }))).toContain(text);
  const html = reply("`$a$`\n\n```math\n$b$\n```\n\n```js\n'$c$'\n```\n\n$\\href{https://example.com}{x}$");
  expect(html.match(/class="code-block"/g)).toHaveLength(2);
  expect(html).toContain("<code>$a$</code>");
  expect(html).toContain("<code>$b$</code>");
  expect(html).not.toContain("href=");
});

it("caps authored KaTeX dimensions and stops recursive macros", () => {
  const height = reply("$$\\rule{1em}{9999em}$$");
  expect(height).toContain("height:20em");
  expect(height).not.toContain("height:9999em");
  expect(reply("$\\def\\loop{\\loop}\\loop$")).toContain("Too many expansions");
});

it("arms the diagram only after a matching Mermaid close during streaming", () => {
  const open = "````mermaid\nflowchart TD\nA --> B";
  for (const tail of ["", "\n```", "\n    ````", "\n~~~~", "\n```` with text"]) {
    const html = reply(open + tail, true);
    expect(html).toContain('class="code-block"');
    expect(html).not.toContain('class="mermaid-block"');
  }
  expect(reply(open + "\n`````", true)).toContain('class="mermaid-block"');
  expect(reply("> ~~~mermaid\r\n> flowchart TD\r\n> A --> B\r\n> ~~~", true)).toContain('class="mermaid-block"');
});

it.each([
  'flowchart TD\nA@{ img: "https://example.com/image.png" }',
  '%%{init: {"securityLevel": "loose"}}%%\nflowchart TD',
  '---\nconfig:\n  securityLevel: loose\n---\nflowchart TD',
  'flowchart TD\nA["<img src=https://example.com/image.png>"]',
  'flowchart TD\nA["text"]\nstyle A fill:url(https://example.com/image.svg)',
])("falls back before rendering resource-capable Mermaid source %s", source => {
  expect(allowsMermaidSource(source)).toBe(false);
  const html = reply("```mermaid\n" + source + "\n```");
  expect(html).toContain('class="mermaid-note"');
  expect(html).toContain('class="code-block"');
});
