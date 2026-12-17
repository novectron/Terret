import type { Root, RootContent } from "mdast";
import type { Processor } from "unified";
import type {} from "remark-parse";
import remarkMath from "remark-math";

/** Reject price delimiters during parsing so the next dollar can still open a formula. */
export function remarkReplyMath(this: Processor) {
  remarkMath.call(this, { singleDollarTextMath: true });
  const dollars = this.data().micromarkExtensions?.at(-1)?.text?.[36];
  if (dollars && !Array.isArray(dollars)) {
    const tokenize = dollars.tokenize;
    dollars.tokenize = function (effects, ok, nok) {
      return tokenize.call(this, effects, next => {
        const source = this.sliceSerialize(this.events.at(-1)![1]);
        // A single dollar after a space or before a digit may start a price instead of closing a formula.
        const price = !source.startsWith("$$") && (/ \$$/.test(source) || (next !== null && next >= 48 && next <= 57));
        return price ? nok(next) : ok(next);
      }, nok);
    };
  }

  return (tree: Root, file: import("vfile").VFile) => {
    const source = String(file).replace(/^\uFEFF/, "");
    function visit(node: Root | RootContent) {
      if (node.type === "inlineMath" && source.startsWith("$$", node.position?.start.offset ?? source.length)) {
        node.data!.hProperties = { className: ["language-math", "math-display"] };
      } else if (node.type === "code" && node.lang === "math") {
        // Keep existing fenced examples copyable. KaTeX also recognizes language-math on its own.
        node.data = { ...node.data, hProperties: { className: [], "data-code-language": "math" } };
      }
      if ("children" in node) node.children.forEach(visit);
    }
    visit(tree);
  };
}
