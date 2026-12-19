import type { HarnessInfo } from "@terret/protocol";
import type { Harness } from "./types.ts";

/** The public catalog of controls, before a live session negotiates overrides. */
export function describeHarness(h: Harness, customAgent = false): HarnessInfo {
  return {
    id: h.id,
    displayName: h.displayName,
    customAgent,
    capabilities: {
      ...h.capabilities,
      presentation: {
        ...h.capabilities.presentation,
        defaultPermission: h.defaultPermission,
        ...(h.planPermission && { planPermission: h.planPermission }),
        ...(h.teamPermissions && { teamPermissions: h.teamPermissions }),
      },
      instructionFiles: !!h.instructionFiles,
      updates: !!h.updates,
      editAgentFiles: !!h.agentFiles,
      presets: !!h.configuration?.presets,
      resumeInTerminal: !!h.resumeCommand,
      extensions: !!h.extensions,
      recap: !!h.recap,
      terretTools: !!h.toolTransport,
      sideQuestion: !!h.sideQuestion,
      plainTextExport: h.conversationExport === "text",
    },
    terminalCommands: h.terminalCommands,
    installInstructionsUrl: h.installInstructionsUrl,
    sessionOptions: h.sessionOptions && Object.keys(h.sessionOptions),
    nativeSettings: h.nativeSettings && Object.fromEntries(Object.entries(h.nativeSettings)
      .map(([key, descriptor]) => [key, { ...descriptor, ...(descriptor.values && { values: [...descriptor.values] }) }])),
    goalPolicy: h.goalPolicy,
  };
}
