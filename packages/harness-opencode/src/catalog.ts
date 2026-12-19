import { setTimeout as delay } from "node:timers/promises";
import type { ModelRef, OpenCodeClient, PermissionRuleset, SessionInfo } from "@opencode/client";
import type { SessionConfig } from "@terret/harness-api";
import { defaultEffortLabel, type HarnessCatalog, type SessionSettings } from "@terret/protocol";

export function qualified(model: ModelRef) {
  return model.providerID + "/" + model.id;
}

// OpenCode 2.4 can serve /info before provider discovery populates /model.
export async function listModels(api: OpenCodeClient, directory: string) {
  const input = { location: { directory } };
  let models = await api.model.list(input);
  for (const ms of [100, 200, 400, 800]) {
    if (models.data.length) break;
    await delay(ms);
    models = await api.model.list(input);
  }
  return models.data.filter(m => m.enabled !== false && (!m.type || m.type === "chat"));
}

export async function catalog(api: OpenCodeClient, directory: string, limits?: Map<string, number>): Promise<HarnessCatalog> {
  const input = { location: { directory } };
  const models = await listModels(api, directory);
  limits?.clear();
  for (const model of models) limits?.set(qualified(model), model.limit.context);
  const [providers, agents, commands, preferred] = await Promise.all([
    api.provider.list(input), api.agent.list(input), api.command.list(input), api.model.default(input),
  ]);
  const names = new Map(providers.data.map(p => [p.id, p.name]));
  const choices = agents.data.filter(a => !a.hidden && a.mode !== "subagent").map(a => ({ id: a.id, label: a.name }));
  const configuredModel = preferred.data ? qualified(preferred.data) : undefined;
  return {
    models: models.map(m => ({
      id: qualified(m), label: m.name, provider: names.get(m.providerID) ?? m.providerID,
      acceptsImages: m.capabilities?.input?.includes("image"),
      isDefault: configuredModel === qualified(m), older: m.status === "deprecated",
      efforts: m.variants.map(({ id }) => ({ id, label: defaultEffortLabel(id) })), defaultEffort: null,
    })),
    configuredModel, defaultMode: "ask",
    sessionOptions: choices.length ? [{ id: "agent", label: "Agent", control: "select", choices }] : [],
    commands: commands.data.filter(c => !["share", "unshare"].includes(c.name))
      .map(c => ({ name: c.name, kind: "command", description: c.description ?? "" })),
    modes: [
      { id: "ask", native: "ask", label: "Ask first", description: "Ask before running tools.", dangerous: false },
      { id: "full-access", native: "allow", label: "Full access", description: "Allow tools without asking.", dangerous: true },
    ],
  };
}

export function permissions(mode: string, config: SessionConfig): PermissionRuleset {
  if (mode !== "ask" && mode !== "full-access") throw new Error("Unsupported OpenCode permission mode.");
  const rules: PermissionRuleset = [{ action: "*", resource: "*", effect: mode === "ask" ? "ask" : "allow" }];
  for (const server of config.toolServers ?? []) {
    for (const tool of server.preapprovedTools ?? []) {
      if (!/^[\w.-]+$/.test(tool)) throw new Error("Invalid tool name.");
      rules.push({ action: server.name + "_" + tool, resource: "*", effect: "allow" });
    }
  }
  return rules;
}

// OpenCode reports an omitted variant as "default", outside the model's variant list.
export function effortFor(model?: ModelRef) {
  return model?.variant === "default" ? null : model?.variant ?? null;
}

export function settings(info: SessionInfo, mode: string): SessionSettings {
  return {
    mode, planMode: false, model: info.model ? qualified(info.model) : null,
    effort: effortFor(info.model), adapterOptions: info.agent ? { agent: info.agent } : {},
  };
}

export function modelRef(catalog: HarnessCatalog, choice: string | null, effort: string | null) {
  const key = choice ?? catalog.configuredModel;
  const model = catalog.models.find(m => m.id === key);
  if (!model || !key) throw new Error("Select an available OpenCode model.");
  if (effort && !model.efforts.some(v => v.id === effort)) throw new Error("Unsupported OpenCode variant.");
  const split = key.indexOf("/");
  return { providerID: key.slice(0, split), id: key.slice(split + 1), variant: effort ?? undefined };
}

export function selectedAgent(catalog: HarnessCatalog, agent: unknown) {
  if (agent === undefined) return;
  const option = catalog.sessionOptions?.find(o => o.id === "agent");
  if (typeof agent !== "string" || option?.control !== "select" || !option.choices.some(c => c.id === agent))
    throw new Error("Select an available primary agent.");
  return agent;
}
