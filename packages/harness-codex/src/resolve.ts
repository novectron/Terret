import { dirname, join } from "node:path";
import { executableCandidates, trustedFile, isWindowsShim } from "@terret/platform";

export type CodexLaunch = {
  /** The native codex executable. */
  file: string;
  /** Extra environment the npm launcher would normally set. */
  env: Record<string, string>;
};

const TRIPLES: Record<string, string> = {
  x64: "x86_64-pc-windows-msvc",
  arm64: "aarch64-pc-windows-msvc",
};

/**
 * Finds the native Codex binary. The npm install puts a `codex.cmd` shim on PATH
 * that runs `bin/codex.js` under Node, which then spawns the platform binary;
 * we skip both hops (Node can't spawn .cmd without a shell, and the extra Node
 * process would sit between us and the app-server for no benefit).
 */
export function resolveCodex(override?: string | null, env: NodeJS.ProcessEnv = process.env): CodexLaunch | null {
  for (const candidate of executableCandidates("codex", override, env)) {
    if (!isWindowsShim(candidate) && (override || /\.exe$/i.test(candidate))) return { file: candidate, env: {} };
    const fromNpm = resolveFromNpmPrefix(dirname(candidate));
    if (fromNpm) return fromNpm;
  }
  return null;
}

/** `<prefix>/node_modules/@openai/codex` → its platform package's vendored binary. */
function resolveFromNpmPrefix(prefix: string): CodexLaunch | null {
  const triple = TRIPLES[process.arch];
  if (!triple) return null;
  const pkgRoot = join(prefix, "node_modules", "@openai", "codex");
  const platformPkg = `codex-win32-${process.arch}`;
  const vendorRoots = [
    join(pkgRoot, "node_modules", "@openai", platformPkg, "vendor"),
    join(prefix, "node_modules", "@openai", platformPkg, "vendor"),
    join(pkgRoot, "vendor"),
  ];
  for (const root of vendorRoots) {
    const file = join(root, triple, "bin", "codex.exe");
    if (trustedFile(file)) {
      // Mirrors bin/codex.js so Codex knows how it was installed (update hints).
      return { file, env: { CODEX_MANAGED_PACKAGE_ROOT: pkgRoot, CODEX_MANAGED_BY_NPM: "1" } };
    }
  }
  return null;
}
