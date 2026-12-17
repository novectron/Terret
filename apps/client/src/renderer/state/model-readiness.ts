import { needsSandboxSetup, type DraftEffort, type HarnessCatalog, type HarnessInfo, type HarnessProbe } from "@terret/protocol";
import { useMemo, useState } from "react";
import { useConnection } from "./connection.ts";
import { useRequest } from "./use-request.ts";
import { composerAdapter, type PickerContext } from "./composer-adapters.ts";
import { errorText } from "../../shared/error-text.ts";


export function draftModelBlock(reading?: DraftEffort) {
  if (reading?.validated === false && reading.modelUnavailable) return reading.modelError;
}

export function modelReadiness(context: PickerContext, info: HarnessInfo | undefined, name: string, probe: HarnessProbe | undefined,
  probesChecked: boolean, catalogError: string | undefined, pendingModel: string | undefined, adapter = composerAdapter(info)) {
  const { catalog, reading, draft, settings, team } = context;
  const sandbox = info?.capabilities.presentation?.sandbox;
  const readiness = !team ? catalog?.windowsSandbox : undefined;
  const cliProblem = draft && probesChecked && !probe ? "CLI status unavailable. Check again in Settings → Harnesses."
    : draft && probe?.setup?.prerequisite?.required ? probe.setup.prerequisite.message
    : probe?.installed === false ? (probe.error && errorText(probe.error)) || "Install " + name + " to send a message."
    : probe?.versionStatus === "below-minimum" ? (probe.testedVersions ? "Update " + name + " to " + probe.testedVersions.minimum + " or later." : "Update " + name + " to send a message.")
    : probe?.auth.state === "signed-out" ? name + " is not signed in."
    : probe?.ready === false ? (probe.error && errorText(probe.error)) || name + " is not ready. Check its setup in Settings."
    : undefined;
  const permissionWarning = sandbox && needsSandboxSetup(readiness) && settings.mode !== sandbox.exemptMode
    ? sandbox.messages[readiness] : adapter.permissionWarning(context);
  const modelBlock = (draft ? catalogError || draftModelBlock(reading) : undefined) ||
    (pendingModel ? "Checking " + pendingModel + "…" : draft && !catalog ? "Loading model choices…" : undefined);
  return { cliProblem, permissionWarning, modelBlock, reason: cliProblem || permissionWarning || modelBlock };
}

/** A draft can receive either reading first. Discard replies from an earlier project or settings revision. */
export function useDraftPermission(harness: string, cwd: string, revision: number, enabled: boolean) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const request = useMemo(() => enabled && client ? { client, harness, cwd, revision } : undefined, [enabled, client, harness, cwd, revision]);
  const [reading, setReading] = useState<{ request: typeof request; mode: HarnessCatalog["defaultMode"] }>();
  useRequest([request], () => request ? request.client.request("harness.defaultMode", { harness, cwd: cwd || undefined }) : undefined,
    result => setReading({ request, mode: result.mode }));
  return request && reading?.request === request ? reading.mode : undefined;
}
