import { readToolOutput } from "@terret/platform";

export type SetupTool = (name: string) => Promise<string | undefined>;

export type UpdateSource =
  | { kind: "npm"; executable: string; package: string; tag: "latest" | "stable" }
  | { kind: "winget"; executable: string; id: string }
  | { kind: "text"; url: string };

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
    case "text": {
      const response = await fetch(source.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), redirect: "error" });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Release lookup failed.");
      }
      // A channel file contains one version number. Bound even chunked responses.
      let text = "";
      for await (const chunk of response.body) {
        if (text.length + chunk.length > 128) return;
        text += Buffer.from(chunk).toString("utf8");
      }
      return release(text.trim());
    }
  }
}
