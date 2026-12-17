import * as sessionOpsConfig from "./session-config.ts";
import * as sessionOpsRegistry from "./harness-registry.ts";
import * as sessionOpsProjects from "./projects.ts";
import type { SessionCore } from "./session-core.ts";
import type { Router } from "./router.ts";

export function registerNativeSettings(router: Router, sessions: SessionCore) {
  router.handle("nativeSettings.read", async context => {
    const cwd = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    if (!sessionOpsRegistry.harness(sessions, context.harness).configuration?.layers) throw new Error("CLI settings are unavailable.");
    return sessionOpsConfig.readNativeSettings(sessions, context, cwd);
  });
  router.handle("nativeSettings.write", async context => {
    const { edit, sessionId } = context;
    const cwd = await sessionOpsConfig.nativeSettingsFolder(sessions, context);
    const adapter = sessionOpsRegistry.harness(sessions, context.harness);
    if (!adapter.configuration?.write) throw new Error("CLI settings are unavailable.");
    return { message: await adapter.configuration?.write(cwd, edit, {
      chatDirectory: sessionOpsProjects.chatDirectory(sessions),
      readLayers: () => sessionOpsConfig.readNativeSettings(sessions, context, cwd),
      applyLive: async edit => !!(sessionId && cwd && await sessionOpsConfig.applyLiveConfig(sessions, sessionId, cwd, edit)),
    }) };
  });
}
