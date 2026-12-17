import { readToolOutput } from "@terret/platform";

export type SetupTool = (name: string) => Promise<string | undefined>;

export type UpdateSource =
  | { kind: "npm"; executable: string; package: string; tag: "latest" | "stable" }
  | { kind: "winget"; executable: string; id: string }
  | { kind: "text"; url: string }
  | { kind: "json"; url: string; parse(value: unknown): string | undefined };

export type UpdateRoute = {
  route: "self" | "npm" | "winget" | "manual";
  source?: UpdateSource;
  action?: { hint?: string; restartNote?: string } & (
    | { command: string[]; executablePolicy?: "configured-cli"; updateUrl?: never }
    | { updateUrl: string; command?: never }
  );
};

export type UpdateInstallation = UpdateRoute & { path: string; version: string | null };

export interface UpdateProvider {
  /** Inspect local installation evidence only. Missing executables return undefined. */
  probe(tool: SetupTool): Promise<UpdateInstallation | undefined>;
}

/** A portable package can appear on PATH as a link or as the installed binary. */
export async function wingetRoute(path: string, id: string, alias: string, tool: SetupTool, instructions?: string): Promise<UpdateRoute | undefined> {
  const file = path.replaceAll("\\", "/").toLowerCase();
  if (!file.endsWith("/winget/links/" + alias + ".exe") && !file.includes("/winget/packages/" + id.toLowerCase() + "_")) return;
  const executable = await tool("winget");
  const source = executable ? { kind: "winget" as const, executable, id } : undefined;
  // Some CLIs handle the upgrade themselves even when WinGet supplies the release.
  if (!instructions) return { route: "winget", source };
  return { route: "winget", source, action: executable
    ? { command: [executable, "upgrade", "--id", id, "--exact", "--source", "winget"] }
    : { hint: "WinGet is unavailable. Follow the vendor’s update instructions.", updateUrl: instructions } };
}

function release(value: unknown) {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value) ? value : undefined;
}

/** Keep the confirmed version even when the installed release is newer. */
export async function lookupRelease(source: UpdateSource, signal: AbortSignal): Promise<string | undefined> {
  const timeout = 18_000;
  switch (source.kind) {
    case "npm": {
      const output = await readToolOutput(source.executable,
        ["view", source.package, "dist-tags." + source.tag, "--json", "--fetch-retries=0"], { signal, timeout });
      try { return release(JSON.parse(output)); } catch { return; }
    }
    case "winget": {
      const output = await readToolOutput(source.executable,
        ["search", "--id", source.id, "--exact", "--source", "winget", "--disable-interactivity"], { signal, timeout });
      // Headers are localized. Require a complete package ID and an unambiguous version column.
      const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(row => row.includes(source.id));
      if (rows.length !== 1) return;
      const row = rows[0]!;
      return row.length >= 3 && row.at(-2) === source.id ? release(row.at(-1)) : undefined;
    }
    case "json":
    case "text": {
      const response = await fetch(source.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), redirect: "error" });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Release lookup failed.");
      }
      const limit = source.kind === "text" ? 128 : 16_384;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let size = 0, text = "";
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) return;
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      if (source.kind === "text") return release(text.trim());
      try { return release(source.parse(JSON.parse(text))); } catch { return; }
    }
  }
}
