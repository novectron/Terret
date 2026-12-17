import * as sessionOpsConfig from "./session-config.ts";
import * as sessionOpsRegistry from "./harness-registry.ts";
import * as sessionOpsProjects from "./projects.ts";
import type { AgentScope } from "@terret/protocol";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";

export function registerExtensions(router: Router, sessions: SessionCore, changed: (harness: string) => void) {
  router.handle("extensions.list", async context => {
    const project = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness);
    if (!cli.extensions) throw new Error("Extension discovery is unavailable.");
    return cli.extensions(context.kind, project, project ?? sessionOpsProjects.chatDirectory(sessions));
  });
  const agentLocation = async (context: { harness: string; projectId?: string; sessionId?: string; scope: AgentScope }) => {
    const adapter = sessions.harnesses.get(context.harness);
    if (!adapter?.agentFiles) throw new Error("Agent file editing is unavailable for this harness.");
    const project = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    if (context.sessionId) sessionOpsConfig.instructionContext(sessions, context.sessionId);
    return { project, files: adapter.agentFiles };
  };
  router.handle("extensions.agentRead", async context => {
    const { project, files } = await agentLocation(context);
    return files.read(context.scope, project, context.filename);
  });
  router.handle("extensions.agentSave", async context => {
    const { project, files } = await agentLocation(context);
    await files.save(context.scope, project, context.filename, context.version, context.text);
    changed(context.harness);
    return context.text === null ? "Agent deleted. Applies on next start." : "Agent saved. Applies on next start.";
  });
  router.handle("extensions.inspect", async context => {
    const project = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    const cli = sessionOpsRegistry.harness(sessions, context.harness);
    if (!cli.inspectExtension) throw new Error("Plugin details are unavailable.");
    return cli.inspectExtension(context.id, context.scope, project, project ?? sessionOpsProjects.chatDirectory(sessions));
  });
  router.handle("extensions.change", async context => {
    const { action } = context, project = await sessionOpsConfig.nativeSettingsFolder(sessions, context), cli = sessionOpsRegistry.harness(sessions, context.harness);
    const cwd = project ?? sessionOpsProjects.chatDirectory(sessions);
    if (!cli.changeExtension) throw new Error("This action is unavailable.");
    const result = await cli.changeExtension(action, project, cwd);
    changed(context.harness);
    const reload = cli.extensionReload?.(action, project);
    return reload ? result + " " + await sessionOpsConfig.reloadExtensions(sessions, cli.id, reload.kind, reload.project) : result;
  });
}
