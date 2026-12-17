/** Codex keeps turn overrides on the native thread until a later turn replaces them. */
export type EffortState = {
  inherited?: { model: string; value: string; configured: string | null };
  /** A model-only change may proceed when Codex names the model but has no effort recommendation. */
  resetPending?: true | "model";
};

import type { EffortInfo, InheritedEffort, SessionSettings } from "@terret/protocol";
import type { ConfigReadResponse } from "./generated/protocol.ts";

export function configuredEffort({ config, origins }: ConfigReadResponse): InheritedEffort | undefined {
  const value = config.model_reasoning_effort;
  const origin = origins?.model_reasoning_effort?.name.type;
  if (!value || origin === "packagedDefaults") return;
  const source = origin === "project" ? "project" : origin === "sessionFlags" ? "launch"
    : origin && origin !== "user" ? "managed" : "user";
  return { value, source };
}

export function codexDefaultEffort(recommended?: string, configured?: InheritedEffort, reported?: string): InheritedEffort | undefined {
  if (reported && reported !== (configured?.value ?? recommended)) return { value: reported, source: "thread" };
  return configured ?? (recommended ? { value: recommended, source: "model" } : undefined);
}

export function codexAppliedEffort(override: string | null, inherited?: InheritedEffort, recommended?: string,
  reported?: string | null): EffortInfo {
  return { override, effective: override ?? reported ?? inherited?.value ?? null, inherited, recommended };
}

export function effortResetReason(state?: EffortState) {
  return state?.resetPending === true ? "overrideCleared" : state?.resetPending === "model" ? "modelChanged" : undefined;
}

/** Codex retains turn-level effort until a subsequent turn supplies its replacement. */
export function updateEffortState(previous: unknown, settings: SessionSettings, patch: Partial<Pick<SessionSettings, "effort" | "model">>) {
  const state = previous as EffortState | undefined;
  const effort = patch.effort === undefined ? settings.effort : patch.effort;
  const modelChanged = patch.model !== undefined && patch.model !== settings.model;
  if (effort === settings.effort && (!modelChanged || effort !== null)) return state;
  const resetOverride = settings.effort !== null || effortResetReason(state) === "overrideCleared";
  const resetPending = resetOverride ? true : "model";
  return { inherited: state?.inherited, ...(effort === null && { resetPending }) } satisfies EffortState;
}
