import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";

const scopes = [
  { id: "session", label: "Remember for this session" },
  { id: "localSettings", label: "Save in this project’s local settings" },
  { id: "userSettings", label: "Save in my user settings" },
] as const;

function describe(update: PermissionUpdate): string | undefined {
  switch (update.type) {
    case "addRules":
    case "removeRules":
    case "replaceRules": {
      const rules = update.rules.map(r => r.ruleContent === undefined ? `all uses of ${r.toolName}` : `${r.toolName} matching ${JSON.stringify(r.ruleContent)}`);
      const action = update.type === "addRules" ? "Add" : update.type === "removeRules" ? "Remove" : "Replace all";
      return `${action} “${update.behavior}” rules ${update.type === "replaceRules" ? "with" : "for"} ${rules.join(", ") || "an empty list"}.`;
    }
    case "setMode": return `Set the permission mode to ${update.mode}.`;
    case "addDirectories": return `Add working directories ${update.directories.map(d => JSON.stringify(d)).join(", ")}.`;
    case "removeDirectories": return `Remove working directories ${update.directories.map(d => JSON.stringify(d)).join(", ")}.`;
  }
}

/** A remembered answer applies the whole suggestion set to the single destination shown. */
export function toolApproval(offered: PermissionUpdate[] = []) {
  const suggestions = structuredClone(offered);
  const descriptions = suggestions.map(describe);
  const rememberedRule = descriptions.length && descriptions.every(Boolean) ? descriptions.join("\n") : undefined;
  const destinations = rememberedRule ? scopes.filter(({ id }) => {
    if (id === "session") return true;
    return suggestions.every(({ type, destination }) => type === "addRules" && (
      destination === undefined || destination === "userSettings" ||
      (id === "localSettings" && (destination === "localSettings" || destination === "projectSettings"))
    ));
  }) : [];
  return {
    menu: { choices: [{ id: "allow", label: "Allow once" }, ...destinations, { id: "deny", label: "Deny" }], denialFeedback: true, rememberedRule },
    permissionsFor(id: string) {
      const destination = destinations.find(scope => scope.id === id)?.id;
      return destination && suggestions.map(update => ({ ...update, destination }));
    },
  };
}
