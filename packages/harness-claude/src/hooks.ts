import { HOOK_EVENTS } from "@anthropic-ai/claude-agent-sdk";
import { editableHook, editSettingsFile, hookExecutable, isObject, readSettingsFile, replaceHookFields, reviewVersion as fingerprint } from "@terret/harness-api";
import { claudeSettingsFile } from "./settings-files.ts";
import { hookTypeDescriptors, NativeScope, type HookChange, type HookInventory, type HookReveal } from "@terret/protocol";
import type { ClaudeCommand } from "./configuration.ts";

const sources = { user: "userSettings", project: "projectSettings", local: "localSettings" } as const;
const types = ["command", "http", "prompt", "agent", "mcp_tool"] as const;
type ListedHook = { event: string; matcher: string; source: string; sourceLabel: string; type: string;
  commandText: string; disabled?: boolean; editable?: { matcher: string; config: Record<string, unknown> } };
type Listing = {
  hooks: ListedHook[];
  eventCatalog: { name: string; supportsMatcher: boolean }[];
  policy: { disabledByPolicy?: boolean; managedOnly?: boolean; pluginOnly?: boolean; policyUnreadable?: boolean; allDisabled?: boolean };
  filesOnly?: boolean;
  bareMode?: { exitHint: string };
  errors?: readonly unknown[];
};
export type ClaudeHookQuery = { getHooksListing(): Promise<Listing>; allSettingSources?: boolean };

function fileHooks(data: Record<string, unknown>, scope: NativeScope) {
  return Object.entries(isObject(data.hooks) ? data.hooks : {}).flatMap(([event, groups]) =>
    Array.isArray(groups) ? groups.flatMap(group => isObject(group) && Array.isArray(group.hooks)
      ? group.hooks.flatMap(config => isObject(config) && typeof config.type === "string" ? [{
        event, matcher: typeof group.matcher === "string" ? group.matcher : "",
        source: sources[scope], sourceLabel: scope, type: config.type,
        commandText: typeof config.command === "string" ? config.command : config.type,
        editable: { matcher: typeof group.matcher === "string" ? group.matcher : "", config }, group,
      }] : []) : []) : []);
}

const fileHookKey = (hook: ListedHook) => JSON.stringify([hook.source, hook.event, hook.matcher]);

function hookReview(hook: ListedHook, definition: Record<string, unknown>, group?: Record<string, unknown>) {
  return JSON.stringify({ event: hook.event, matcher: hook.matcher, source: hook.sourceLabel,
    group: hook.type !== "http" && group && Object.fromEntries(Object.entries(group).filter(([key]) => key !== "hooks")),
    definition: hook.type === "http" ? editableHook(definition) : definition }, null, 2);
}

function hookSummary(hook: ListedHook) {
  return hook.type === "command" ? hookExecutable(hook.commandText) : hook.type;
}

async function read(q: ClaudeHookQuery | undefined, cwd: string) {
  const live = await q?.getHooksListing();
  const files = NativeScope.options.map(scope => ({ scope, ...readSettingsFile(claudeSettingsFile(scope, cwd)) }));
  const disabledScopes = files.filter(({ data }) => data.disableAllHooks === true).map(({ scope }) => scope);
  const configured = files.flatMap(({ scope, data }) => fileHooks(data, scope));
  type FileHook = (typeof configured)[number];
  const byKey = new Map<string, FileHook[]>();
  for (const hook of configured) {
    const key = fileHookKey(hook);
    const rows = byKey.get(key) ?? [];
    rows.push(hook);
    byKey.set(key, rows);
  }
  const result: Listing | undefined = q ? live : { hooks: configured, eventCatalog: HOOK_EVENTS.map(name => ({ name, supportsMatcher: true })),
    filesOnly: true, policy: { allDisabled: disabledScopes.length > 0 } };
  if (!result || !Array.isArray(result.hooks) || !Array.isArray(result.eventCatalog) || !result.policy)
    throw new Error("Claude Code did not report its hooks.");
  const { policy } = result;
  const locked = !!(policy.disabledByPolicy || policy.managedOnly || policy.pluginOnly || policy.policyUnreadable);
  const scopes = locked ? [] : [...NativeScope.options];
  const indexed = result.hooks.map((hook, index) => {
    const scope = NativeScope.options.find(scope => sources[scope] === hook.source);
    const config = hook.editable?.config;
    const definition = config && editableHook(config);
    const file = files.find(item => item.scope === scope);
    const sameDefinition = (candidate: Record<string, unknown>) => {
      const { headers: _headers, ...settings } = candidate;
      const { headers: _redacted, ...listed } = hook.editable?.config ?? {};
      return Object.keys(settings).length === Object.keys(listed).length &&
        Object.keys(settings).every(key => JSON.stringify(settings[key]) === JSON.stringify(listed[key]));
    };
    const matches = hook.editable ? byKey.get(fileHookKey(hook))?.filter(item => sameDefinition(item.editable.config)) : undefined;
    const match = q ? matches?.length === 1 ? matches[0] : undefined : configured[index];
    const full = match?.editable.config ?? config;
    const version = fingerprint([hook.event, hook.matcher, hook.source, hook.type, hook.commandText, index, config, file?.version]);
    const editable = !!(scope && definition && !locked);
    const canShowDetails = !!(scope && full && definition);
    const review = () => full && hookReview(hook, full, match?.group);
    return { hook, definition, review, fromFile: !!match, row: {
      id: String(index), version, event: hook.event, matcher: hook.editable?.matcher ?? hook.matcher, kind: hook.type,
      summary: hookSummary(hook), scope: scope ?? hook.source, source: hook.sourceLabel,
      editable, canShowDetails, nativeReview: !canShowDetails,
      file: scope && (hook.type === "http" || hook.type === "mcp_tool" || !editable) ? claudeSettingsFile(scope, cwd) : undefined,
      enabled: !hook.disabled && !policy.allDisabled,
    } };
  });
  // The SDK listing can omit disabled hooks and scopes excluded by launch settings.
  const nativeOnly = result.filesOnly ? [] : indexed.filter(({ fromFile }) => !fromFile);
  const scopeReview = (showDetails: boolean) => [
    ...configured.map(hook => showDetails ? hookReview(hook, hook.editable.config, hook.group) : hookSummary(hook)),
    ...nativeOnly.flatMap(({ row, review }) => {
      const text = showDetails && row.canShowDetails ? review() : row.summary;
      return text ? [text] : [];
    }),
  ];
  const scopeHasDetails = configured.length > 0 || nativeOnly.some(({ row }) => row.canShowDetails);
  const reviewVersion = fingerprint([nativeOnly.map(({ row }) => row.version), files.map(file => file.version)]);
  const complete = q?.allSettingSources && !result.filesOnly && !result.bareMode && !result.errors?.length;
  const reviewableScopes = complete && configured.every(hook => editableHook(hook.editable.config)) &&
      nativeOnly.every(({ row }) => !row.nativeReview)
    ? scopes.filter(scope => scope !== "user" && !disabledScopes.includes("user")) : [];
  return { result, files, indexed, scopes, disabledScopes, reviewVersion, reviewableScopes, scopeReview, scopeHasDetails, notices: [
    ...(locked ? ["Managed settings restrict edits to hooks."] : []),
    ...(result.filesOnly ? ["Showing hooks from settings files. Claude Code reports plugin and managed hooks during a session."] : []),
    ...(policy.allDisabled ? ["Claude Code reports that hooks are disabled for this session."] : []),
  ] };
}

export async function claudeHooks(q: ClaudeHookQuery | undefined, cwd: string, runs: HookInventory["runs"]): Promise<HookInventory> {
  const inventory = await read(q, cwd);
  return { rows: inventory.indexed.map(entry => entry.row), scopes: inventory.scopes, disabledScopes: inventory.disabledScopes,
    events: inventory.result.eventCatalog.map(event => event.name), types: [...types], hookTypes: hookTypeDescriptors(types),
    reviewVersion: inventory.reviewVersion, reviewableScopes: inventory.reviewableScopes, scopeReview: inventory.scopeReview(false),
    scopeHasDetails: inventory.scopeHasDetails,
    notices: inventory.notices, runs };
}

const hookProof = (cwd: string, id: string, version: string) => fingerprint(["claude hook", cwd, id, version]);
const scopeProof = (cwd: string, scope: NativeScope, version: string) => fingerprint(["claude scope", cwd, scope, version]);

export async function revealClaudeHook(q: ClaudeHookQuery | undefined, cwd: string, reveal: HookReveal) {
  const inventory = await read(q, cwd);
  if ("id" in reveal) {
    const current = inventory.indexed.find(({ row }) => row.id === reveal.id && row.version === reveal.version && row.canShowDetails);
    const review = current?.review();
    if (!current || !review) throw new Error("This hook changed or requires review in Claude Code.");
    return { definition: current.definition, review: [review], proof: hookProof(cwd, reveal.id, reveal.version) };
  }
  if (!inventory.reviewableScopes.includes(reveal.scope) || reveal.version !== inventory.reviewVersion)
    throw new Error("The affected hooks changed or require review in Claude Code.");
  return { review: inventory.scopeReview(true), proof: scopeProof(cwd, reveal.scope, reveal.version) };
}

export async function changeClaudeHook(q: ClaudeHookQuery | undefined, run: ClaudeCommand, cwd: string, change: HookChange) {
  const inventory = await read(q, cwd);
  if (!inventory.scopes.length) throw new Error("Managed settings restrict edits to hooks.");
  if (change.action === "scope") {
    if (change.enabled && !inventory.reviewableScopes.includes(change.scope))
      throw new Error("Review all affected hooks in Claude Code before enabling this setting.");
    if (change.enabled && (!change.confirmed || change.version !== inventory.reviewVersion)) throw new Error("Review the current hooks Claude Code will enable.");
    if (change.enabled && inventory.scopeHasDetails && change.proof !== scopeProof(cwd, change.scope, inventory.reviewVersion))
      throw new Error("Show the hook details before enabling these hooks.");
    const file = claudeSettingsFile(change.scope, cwd);
    editSettingsFile(file, inventory.files.find(item => item.scope === change.scope)!.version,
      ["disableAllHooks"], change.enabled ? undefined : true);
    return "Hook preference saved. Restart the session to apply.";
  }
  if (change.action === "trust" || change.action === "toggle") throw new Error("Claude Code enables settings hooks together.");
  const current = change.id === undefined ? undefined : inventory.indexed.find(({ row }) => row.id === change.id && row.version === change.version);
  if (change.id !== undefined && (!current?.row.editable || !current.hook.editable))
    throw new Error("This hook changed or is read-only. Refresh the hook list.");
  const target = current?.hook.editable && {
    event: current.hook.event, matcher: current.hook.editable.matcher, hook: current.hook.editable.config,
  };
  if (change.action === "remove") {
    await run(["edit-hook", "--json"], JSON.stringify({ op: "remove", source: current!.hook.source, target }));
  } else {
    if (current && current.hook.source !== sources[change.scope]) throw new Error("Choose the original hook scope.");
    const event = inventory.result.eventCatalog.find(event => event.name === change.event);
    if (!event || change.matcher && !event.supportsMatcher) throw new Error("Choose an event that accepts this matcher.");
    if (current && change.proof !== hookProof(cwd, current.row.id, current.row.version))
      throw new Error("Show the hook details before editing.");
    if (change.definition.type === "http" && current?.definition?.type !== "http" ||
        current?.definition?.type === "http" && change.definition.type !== "http")
      throw new Error("Open the settings file to set up the HTTP hook endpoint and headers.");
    const hook = target ? replaceHookFields(target.hook, change.definition) : { ...change.definition };
    // Claude preserves the configured headers if the replacement omits them.
    if (change.definition.type === "http" && "headers" in hook) delete hook.headers;
    await run(["edit-hook", "--json"], JSON.stringify({ op: target ? "replace" : "add", source: sources[change.scope],
      event: change.event, matcher: change.matcher, hook, target }));
  }
  return "Hook saved. Restart the session to apply.";
}
