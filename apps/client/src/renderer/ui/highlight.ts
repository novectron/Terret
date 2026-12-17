import type { GrammarState, ThemedToken } from "shiki/core";

const languages = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
};
const aliases: Record<string, string> = { ts: "typescript", js: "javascript", sh: "shellscript", bash: "shellscript", shell: "shellscript",
  zsh: "shellscript", ps1: "powershell", pwsh: "powershell", py: "python", yml: "yaml", md: "markdown", cs: "csharp", "c++": "cpp" };
export function languageId(label: string) {
  const id = aliases[label.toLowerCase()] ?? label.toLowerCase();
  return Object.hasOwn(languages, id) ? id as keyof typeof languages : undefined;
}

async function createHighlighter() {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] = await Promise.all([
    import("shiki/core"), import("shiki/engine/javascript"), import("shiki/themes/github-light-default.mjs"), import("shiki/themes/github-dark.mjs"),
  ]);
  return createHighlighterCore({ themes: [light.default, dark.default], langs: [], engine: createJavaScriptRegexEngine() });
}
let core: ReturnType<typeof createHighlighter> | undefined;
type Engine = Awaited<ReturnType<typeof createHighlighter>>;
const loaded = new Map<string, Promise<Engine>>();
function load(lang: keyof typeof languages) {
  let pending = loaded.get(lang);
  if (!pending) {
    pending = Promise.all([core ??= createHighlighter(), languages[lang]()]).then(async ([engine, grammar]) => {
      await engine.loadLanguage(grammar.default);
      return engine;
    });
    loaded.set(lang, pending);
  }
  return pending;
}

export type Highlighted = { lang: string; code: string; lines: ThemedToken[][]; prefix: string; state?: GrammarState };
const cache = new Map<string, Highlighted>();
let cachedLength = 0;

/** Resume at the start of the unfinished line, preserving multiline strings and comments. */
export async function highlight(lang: keyof typeof languages, code: string, previous?: Highlighted): Promise<Highlighted> {
  const key = lang + "\0" + code;
  const cached = cache.get(key);
  if (cached) return cached;
  const engine = await load(lang);
  const old = previous?.lang === lang && code.startsWith(previous.prefix) ? previous : undefined;
  const lines = old?.lines.slice(0, -1) ?? [];
  let state = old?.state;
  const end = code.lastIndexOf("\n") + 1;
  const start = old?.prefix.length ?? 0;
  const tokenize = (text: string) => engine.codeToTokens(text, { lang, themes: { light: "github-light-default", dark: "github-dark" },
    defaultColor: false, grammarState: state });
  if (end > start) {
    const chunk = tokenize(code.slice(start, end - 1));
    for (const line of chunk.tokens) lines.push(line);
    state = chunk.grammarState;
  }
  lines.push(tokenize(code.slice(end)).tokens[0] ?? []);
  const result = { lang, code, prefix: code.slice(0, end), state, lines };
  if (code.length <= 100_000 && !cache.has(key)) {
    cache.set(key, result);
    cachedLength += code.length;
    while (cache.size > 96 || cachedLength > 250_000) {
      const oldest = cache.keys().next().value!;
      cachedLength -= cache.get(oldest)!.code.length;
      cache.delete(oldest);
    }
  }
  return result;
}
