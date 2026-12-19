import { safeMcpEndpoint, type McpInventory, type NativeScope } from "@terret/protocol";
import { checkVersion, editSettingsFileValues, isObject, readSettingsFile } from "./settings-json.ts";
import type { Harness } from "./types.ts";

export type McpFile = { file: string; scope: NativeScope; required?: boolean };
type Entry = Record<string, unknown>;
type Shape = {
  files(project?: string): McpFile[];
  path: string[];
  kind(entry: Entry): "stdio" | "http" | undefined;
  url(entry: Entry): string;
  remote(key: string, url?: string): Entry;
  local(command?: string, args?: string[], existing?: Entry): Entry;
};

export function jsonMcp(shape: Shape): NonNullable<Harness["configuration"]> {
  function read(target: McpFile) {
    const { data, version } = readSettingsFile(target.file, { allowBlank: !target.required });
    let entries = data;
    for (const key of shape.path) {
      const child = entries[key];
      if (child === undefined && !target.required) return { entries: {} as Entry, version };
      if (!isObject(child)) throw new Error("Unsupported MCP settings. Manage this file in the CLI.");
      entries = child;
    }
    return { entries, version };
  }
  return {
    async mcpConfig(_, project) {
      const files = shape.files(project);
      const inventory: McpInventory = { rows: [], scopes: [...new Set(files.map(f => f.scope))] };
      for (const target of files) {
        const { file, scope } = target;
        if (files.filter(f => f.scope === scope).length > 1) (inventory.addTargets ??= []).push({ scope, file });
        const { entries, version } = read(target);
        for (const [name, value] of Object.entries(entries)) {
          const entry = isObject(value) ? value : {};
          const transport = shape.kind(entry);
          const url = entry[shape.url(entry)];
          inventory.rows.push({ name, scope, transport: transport ?? "unknown", editable: !!transport,
            version: transport ? version : undefined, file, layerFile: file, endpoint: safeMcpEndpoint(url),
            credentialsSet: !!(entry.env || entry.environment || entry.headers || entry.oauth || entry.authProviderType ||
              typeof url === "string" && /[?#@$]/.test(url)) });
        }
      }
      return inventory;
    },
    async changeMcp(change, _, project) {
      if (change.action === "web") throw new Error("Choose an MCP transport.");
      const targets = shape.files(project).filter(t => t.scope === change.scope);
      const target = change.layerFile ? targets.find(t => t.file === change.layerFile) : targets.length === 1 && targets[0];
      if (!target) throw new Error("Choose a current settings file for this scope.");
      const { entries, version } = read(target);
      const { name } = change;
      if (change.version) checkVersion(version, change.version);
      if (!!change.version !== Object.hasOwn(entries, name)) throw new Error("The server changed. Refresh the configuration.");
      const existing = change.version ? entries[name] : undefined;
      const kind = isObject(existing) ? shape.kind(existing) : undefined;
      if (change.version && !kind) throw new Error("This entry is read-only.");
      const path = [...shape.path, name];
      const write = (edits: { path: string[]; value: unknown }[]) => editSettingsFileValues(target.file, version, edits,
        { preserveComments: true, allowBlank: !target.required });
      if (change.action === "remove") write([{ path, value: undefined }]);
      else {
        const t = change.transport;
        if (t.type === "sse" || kind && kind !== t.type) throw new Error("Choose a supported transport.");
        const old = isObject(existing) ? existing : {};
        const key = shape.url(old);
        const fields = t.type === "stdio" ? shape.local(t.command, t.args, old) : shape.remote(key, t.url);
        if (!kind) write([{ path, value: fields }]);
        else {
          const replaced = t.type === "stdio" ? t.command !== undefined || t.args !== undefined : t.url && t.url !== old[key];
          if (replaced) for (const key of ["env", "environment", "headers", "oauth", "authProviderType"]) {
            if (Object.hasOwn(old, key)) fields[key] = undefined;
          }
          write(Object.entries(fields).map(([key, value]) => ({ path: [...path, key], value })));
        }
      }
      return { message: "Saved. Restart the session to apply." };
    },
  };
}
