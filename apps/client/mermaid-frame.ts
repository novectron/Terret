import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Plugin } from "vite";

const name = "mermaid-frame.html";
const require = createRequire(import.meta.url);

/** Give the opaque frame its own CSP and a single local, self-contained script. */
export function mermaidFrame(): Plugin {
  let document: Promise<string> | undefined;
  const html = () => document ??= Promise.all([
    readFile(require.resolve("mermaid/dist/mermaid.min.js"), "utf8"),
    readFile(new URL("./src/renderer/transcript/mermaid-runtime.js", import.meta.url), "utf8"),
  ]).then(sources => {
    const script = sources.join("\n;\n").replace(/\r\n?/g, "\n").replace(/<\/script/ig, "<\\/script");
    const hash = createHash("sha256").update(script).digest("base64");
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><body style="margin:0"><script>${script}</script>`;
  });
  return {
    name: "mermaid-frame",
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: name, source: await html() });
    },
    configureServer(server) {
      server.middlewares.use("/" + name, (_request, response, next) => {
        void html().then(body => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(body);
        }, next);
      });
    },
  };
}
