import { selectedModel, type HarnessCatalog, type SessionSettings } from "@terret/protocol";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { errorText } from "../../shared/error-text.ts";
import { pickerOptions, type ComposerAdapter, type PickerChoice } from "../state/composer-adapters.ts";
import { useDraftEffort } from "./use-draft-effort.ts";

export function useModelSelection({ adapter, harness, cwd, settings, catalog, revision, isNew, team, change, clearError }: {
  adapter: ComposerAdapter; harness: string; cwd: string | null; settings: SessionSettings; catalog: HarnessCatalog | null; revision?: number;
  isNew: boolean; team: boolean; change(patch: Partial<SessionSettings>): void; clearError(): void;
}) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const model = selectedModel(catalog, settings.model ?? settings.appliedModel);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const { key: effortKey, reading: readingForDraft, check } = useDraftEffort({
    harness, cwd, model: settings.model, catalog, revision, enabled: isNew && !!adapter.probeDraftModel && !!model, poll: modelPickerOpen,
  });
  const scope = useMemo(() => ({ client, effortKey }), [client, effortKey]);
  const [selection, setSelection] = useState<{
    scope: typeof scope;
    result: { pending: string } | { error: { message: string; choice: PickerChoice } };
  }>();
  const current = selection?.scope === scope ? selection.result : undefined;
  const pendingModel = current && "pending" in current ? current.pending : undefined;
  const modelError = current && "error" in current ? current.error : undefined;
  const effectiveModel = model?.label ?? settings.model ?? settings.appliedModel ?? "Default model";
  const modelRequest = useRef(0);
  useLayoutEffect(() => () => { modelRequest.current++; }, [scope]);
  const pickerContext = { catalog, model, settings, team, draft: isNew, reading: readingForDraft };
  const options = pickerOptions(adapter, pickerContext);
  const latestModels = useRef(options.models);
  latestModels.current = options.models;
  const selectPickerModel = async (choice: PickerChoice) => {
    const { patch, selected } = choice;
    const model = patch.model ?? null;
    const next = selectedModel(catalog, model);
    const label = next?.label ?? choice.label;
    const request = ++modelRequest.current;
    setSelection(undefined);
    if (selected) {
      if (model !== settings.model || Object.keys(patch).some(key => key !== "model" && key !== "suspendedControls")) change(patch);
      return;
    }
    if (!isNew || !adapter.probeDraftModel) { change(patch); return; }
    clearError();
    setSelection({ scope, result: { pending: label } });
    try {
      const result = await check(model, true);
      if (request !== modelRequest.current) return;
      if (!result.validated) {
        if (result.creditGated) useWorkspace.getState().invalidateCatalogs(harness);
        throw new Error(result.modelError || "The CLI could not validate this model.");
      }
      const latest = latestModels.current.find(row => row.id === choice.id && row.modelId === choice.modelId);
      if (latest) change(latest.patch);
      setSelection(undefined);
    } catch (err) {
      if (request === modelRequest.current) setSelection({ scope, result: {
        error: { choice, message: `Couldn’t select ${label}. Using ${effectiveModel}. ${errorText(err)}` },
      } });
    }
  };
  return { model, effectiveModel, pendingModel, pickerContext, options, setModelPickerOpen, selectPickerModel,
    modelError };
}
