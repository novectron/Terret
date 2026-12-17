import { preferredMode, resolveDefaults, type DraftLaunch, type HarnessCatalog, type Project, type ProjectGit, type SessionSettings, type Settings } from "@terret/protocol";
import { supportsAdapterOption, type ComposerAdapter } from "./composer-adapters.ts";

export const canUseWorktree = (git?: ProjectGit) => !!git?.isRepo && git.hasCommits;

export function draftSettings(draft: DraftLaunch, project: Project | undefined, git: ProjectGit | undefined,
  defaults: Settings["defaults"] | undefined, catalog: HarnessCatalog | null, adapter: ComposerAdapter) {
  const { harness } = draft;
  const canWorktree = canUseWorktree(git);
  const choice = resolveDefaults(harness, draft, project?.defaults, defaults, catalog, undefined, { supportsOption: supportsAdapterOption });
  const workspace = canWorktree ? choice.workspace : "local";
  const newWorktree = !!project && choice.workspace === "worktree" && (!git || canWorktree);
  const draftMode = adapter.permissionMenu && choice.mode === adapter.permissionMenu.planMode
    ? resolveDefaults(harness, draft, project?.defaults, defaults, catalog, mode => mode !== adapter.permissionMenu?.planMode).mode
    : choice.mode;
  return { workspace, newWorktree, resolve(nativeMode?: HarnessCatalog["defaultMode"]) {
    const effective = draftMode ?? (adapter.readDraftPermission ? nativeMode : catalog?.defaultMode);
    const nativePlan = !!adapter.permissionMenu && effective === adapter.permissionMenu.planMode;
    // With no mode in Terret or the CLI's own settings, the server starts in Auto where the CLI can run it.
    const inheritedMode = nativePlan ? adapter.defaultPermission
      : effective ?? (draft.planMode || catalog?.defaultMode ? undefined : preferredMode(catalog, choice.model));
    const settings: SessionSettings = { ...choice, suspendedControls: draft.suspendedControls,
      model: choice.model ?? null, effort: choice.effort ?? null,
      mode: draft.mode === "custom" ? "custom" : inheritedMode ?? adapter.defaultPermission,
      launch: draft.launch, nativePermission: draft.nativePermission,
      planMode: draft.planMode ?? (nativePlan || !!adapter.permissionMenu && choice.mode === adapter.permissionMenu.planMode) };
    return { settings, nativePlan, inheritedMode };
  } };
}
