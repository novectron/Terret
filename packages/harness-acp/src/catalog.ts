import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { CommandOption, HarnessCatalog, SessionAvailability, SessionOptionDescriptor, SessionSettings, SessionSettingsPatch } from "@terret/protocol";
import { AcpError, type Connection } from "./connection.ts";

export function availability(caps: acp.AgentCapabilities): SessionAvailability {
  const attachmentTypes: NonNullable<SessionAvailability["attachmentTypes"]> = ["file"];
  if (caps.promptCapabilities?.image) attachmentTypes.push("image");
  if (caps.promptCapabilities?.embeddedContext) attachmentTypes.push("text/plain", "application/pdf");
  const nativeResume = !!(caps.loadSession || caps.sessionCapabilities?.resume);
  return {
    attachmentTypes, nativeResume, fork: nativeResume && !!caps.sessionCapabilities?.fork,
    // Loading history also takes ownership of a session.
    nativeImport: false,
  };
}

type Select = Extract<acp.SessionConfigOption, { type: "select" }>;

function choices(option?: Select) {
  return option?.options.flatMap(entry => "options" in entry ? entry.options : [entry])
    .filter(entry => entry.value && entry.name)
    .map(entry => ({ id: entry.value, label: entry.name, description: entry.description ?? undefined })) ?? [];
}

export type ConfigHooks = {
  options: (response: acp.SessionOptionsResponse) => acp.SessionConfigOption[];
  command: (command: acp.AvailableCommand) => CommandOption;
};

export class Catalog {
  private readonly hooks: ConfigHooks;
  private readonly caps: acp.AgentCapabilities;
  private options: acp.SessionConfigOption[] = [];
  private modes?: acp.SessionModeState | null;
  private commands: CommandOption[] = [];

  constructor(caps: acp.AgentCapabilities, hooks: ConfigHooks) {
    this.caps = caps;
    this.hooks = hooks;
  }

  replace(response: acp.SessionOptionsResponse) {
    if ("modes" in response) this.modes = response.modes;
    this.options = this.hooks.options(response);
  }

  update(update: acp.SessionUpdate) {
    switch (update.sessionUpdate) {
      case "config_option_update":
        this.replace(update);
        break;
      case "available_commands_update":
        this.commands = update.availableCommands.map(this.hooks.command);
        break;
      case "current_mode_update": {
        const mode = this.select("mode");
        if (mode) mode.currentValue = update.currentModeId;
        if (this.modes) this.modes.currentModeId = update.currentModeId;
        break;
      }
      default: return false;
    }
    return true;
  }

  private select(category: string) {
    return this.options.find((o): o is Select => o.type === "select" && o.category === category);
  }

  private get fallbackMode() {
    return !this.select("mode") && !this.options.some(o => o.id === "mode") ? this.modes : undefined;
  }

  private get additional() {
    const model = this.select("model");
    const effort = model && this.select("thought_level");
    return this.options.filter(o => o !== model && o !== effort && o.id && o.name && o.id !== "__proto__");
  }

  get settings(): SessionSettings {
    const model = this.select("model")?.currentValue;
    const adapterOptions = Object.fromEntries(this.additional.map(o => [o.id, o.currentValue]));
    if (this.fallbackMode) adapterOptions.mode = this.fallbackMode.currentModeId;
    return { mode: "default", planMode: false, adapterOptions,
      model: model ?? null, effort: model ? this.select("thought_level")?.currentValue ?? null : null };
  }

  get value(): HarnessCatalog {
    const model = this.select("model");
    const thought = this.select("thought_level");
    const sessionOptions: SessionOptionDescriptor[] = [];
    for (const o of this.additional) {
      const fields = { id: o.id, label: o.name, description: o.description ?? undefined };
      if (o.type === "boolean") sessionOptions.push({ ...fields, control: "boolean" });
      else if (choices(o).length) sessionOptions.push({ ...fields, control: "select", choices: choices(o) });
    }
    if (this.fallbackMode?.availableModes.length) {
      sessionOptions.push({ id: "mode", label: "Mode", control: "select",
        choices: this.fallbackMode.availableModes.map(m => ({ id: m.id, label: m.name })) });
    }
    return {
      availability: availability(this.caps), modes: [], commands: this.commands, sessionOptions,
      configuredModel: model?.currentValue,
      models: choices(model).map(entry => {
        const current = entry.id === model?.currentValue;
        return { ...entry, isDefault: current, efforts: current ? choices(thought) : [],
          defaultEffort: current ? thought?.currentValue ?? null : null };
      }),
    };
  }

  async apply(connection: Connection, sessionId: string, patch: SessionSettingsPatch) {
    if (patch.mode && patch.mode !== "default" || patch.planMode || patch.nativePermission)
      throw new AcpError("This agent does not expose that permission setting.");
    const set = async (option: acp.SessionConfigOption | undefined, value: unknown) => {
      if (!option || (option.type === "boolean" ? typeof value !== "boolean" : !choices(option).some(o => o.id === value)))
        throw new AcpError("This setting is no longer available.");
      if (value === option.currentValue) return;
      const configId = option.id;
      this.replace(await connection.request("session/set_config_option", typeof value === "boolean"
        ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, value: String(value) }));
    };
    if (patch.model != null) await set(this.select("model"), patch.model);
    if (patch.effort != null) await set(this.select("thought_level"), patch.effort);
    for (const [key, value] of Object.entries(patch.adapterOptions ?? {})) {
      if (key !== "mode" || !this.fallbackMode) {
        await set(this.additional.find(o => o.id === key), value);
      } else {
        if (typeof value !== "string" || !this.fallbackMode.availableModes.some(m => m.id === value))
          throw new AcpError("That mode is no longer available.");
        if (value !== this.fallbackMode.currentModeId) {
          await connection.request("session/set_mode", { sessionId, modeId: value });
          this.fallbackMode.currentModeId = value;
        }
      }
    }
  }
}
