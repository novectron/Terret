import { useState } from "react";
import { useRequest } from "../state/use-request.ts";

export function displayPath(path: string, home: string) {
  if (/[\x00-\x1f\x7f]/.test(path)) return "Unavailable";
  if (home) {
    const normalized = path.replaceAll("/", "\\").toLowerCase();
    const prefix = home.replaceAll("/", "\\").replace(/\\$/, "").toLowerCase();
    if (normalized === prefix || normalized.startsWith(prefix + "\\")) return "~" + path.slice(prefix.length);
  }
  return path;
}

let homeDirectory: Promise<string> | undefined;

/** Wait for the actual home directory before displaying informational paths. */
export function useHomeDir() {
  const [home, setHome] = useState<string>();
  useRequest([], () => homeDirectory ??= window.terret.getDiagnosticPaths().then(paths => paths.homeDir, error => {
    homeDirectory = undefined;
    throw error;
  }),
    setHome, () => {});
  return home;
}

const profile = /[a-z]:[\\/]Users[\\/][^\\/]+/gi;

export function useDisplayPath(): (path?: string) => string | undefined;
export function useDisplayPath(maskProfiles: true): (path: string) => string;
export function useDisplayPath(maskProfiles = false): (path: string) => string | undefined {
  const home = useHomeDir();
  return (path?: string) => {
    if (maskProfiles && path !== undefined) return displayPath(path, home ?? "").replace(profile, "~");
    return path && home !== undefined ? displayPath(path, home) : undefined;
  };
}
