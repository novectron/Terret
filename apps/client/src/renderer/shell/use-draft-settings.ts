import type { Project, ProjectGit } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import type { DraftLaunch } from "@terret/protocol";
import { type useCatalog } from "../state/workspace.ts";
import type { ComposerAdapter } from "../state/composer-adapters.ts";
import { useDraftPermission } from "../state/model-readiness.ts";
import { draftSettings } from "../state/draft-settings.ts";
import type { ComposerTarget } from "./Composer.tsx";

export function useDraftSettings({ target, adapter, draft, project, projectGit, harness, cwd, catalogState }: {
  target: ComposerTarget; adapter: ComposerAdapter; draft: DraftLaunch; project?: Project; projectGit?: ProjectGit;
  harness: string; cwd: string | null; catalogState: ReturnType<typeof useCatalog>;
}) {
  const defaults = useConnection(s => s.settings?.defaults);
  const launch = target.kind === "new" ? draftSettings(draft, project, projectGit, defaults, catalogState?.catalog ?? null, adapter) : undefined;
  const nativeMode = useDraftPermission(harness, cwd ?? "", catalogState?.revision ?? 0,
    target.kind === "new" && !!adapter.readDraftPermission && !launch?.newWorktree);
  if (target.kind === "session") return { settings: target.settings, workspace: undefined, nativePlan: false, inheritedMode: undefined };
  return { ...launch!.resolve(nativeMode), workspace: launch!.workspace };
}
