import { TERRET_SERVER_NAME } from "./session-mcp.ts";
import * as sessionOpsConfig from "./session-config.ts";
import * as sessionOpsRegistry from "./harness-registry.ts";
import * as sessionOpsProjects from "./projects.ts";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";

export function registerConfiguration(router: Router, sessions: SessionCore, changed: (harness: string) => void) {
  router.handle("presets.list", async context => {
    const cwd = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (!cli?.presets) throw new Error("Presets are unavailable.");
    return cli.presets(cwd);
  });
  router.handle("presets.change", async context => {
    const cwd = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (!cli?.changePreset) throw new Error("Presets are unavailable.");
    return cli.changePreset(context.change, cwd);
  });
  router.handle("hooks.list", async context => {
    const { cwd, live } = await sessionOpsConfig.configurationTarget(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (live?.configuration?.hooks) return live.configuration.hooks();
    if (cli?.hooks) return cli.hooks(cwd);
    throw new Error("Hook inventory is unavailable.");
  });
  router.handle("hooks.reveal", async context => {
    const { cwd, live } = await sessionOpsConfig.configurationTarget(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (live?.configuration?.revealHook) return live.configuration.revealHook(context.reveal);
    if (cli?.revealHook) return cli.revealHook(cwd, context.reveal);
    throw new Error("Hook details are unavailable.");
  });
  router.handle("hooks.change", async context => {
    const { cwd, live } = await sessionOpsConfig.configurationTarget(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (live?.configuration?.changeHook) return live.configuration.changeHook(context.change);
    if (cli?.changeHook) return cli.changeHook(cwd, context.change);
    throw new Error("Hook configuration is unavailable.");
  });
  router.handle("mcp.config", async context => {
    const project = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (!cli?.mcpConfig) throw new Error("MCP configuration is unavailable.");
    return cli.mcpConfig(project ?? sessionOpsProjects.chatDirectory(sessions), project);
  });
  router.handle("mcp.inspect", async context => {
    const live = await sessionOpsConfig.configurationSession(sessions, context);
    if (!live.configuration?.mcpDetails) throw new Error("MCP inventory is unavailable.");
    return live.configuration.mcpDetails(context.name);
  });
  router.handle("mcp.change", async context => {
    if (context.change.action === "save" && !context.change.version && context.change.name === TERRET_SERVER_NAME)
      throw new Error("This server name is reserved by Terret.");
    const project = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    if (context.sessionId) sessionOpsConfig.instructionEntry(sessions, context.sessionId);
    const cli = sessionOpsRegistry.harness(sessions, context.harness).configuration;
    if (!cli?.changeMcp) throw new Error("MCP configuration is unavailable.");
    const result = await cli.changeMcp(context.change, project ?? sessionOpsProjects.chatDirectory(sessions), project);
    changed(context.harness);
    return result;
  });
}
