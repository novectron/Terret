import { isWindowsShim } from "@terret/platform";
import type { HarnessProbe } from "@terret/protocol";

export function missingExecutable(name: string, override?: string | null): string {
  if (override && isWindowsShim(override)) return `No ${name} executable found behind this shim: ${override}`;
  return override ? `${name} executable is missing or is not a file: ${override}` : `${name} was not found.`;
}

export function initialProbe(path: string | null): HarnessProbe {
  return { installed: !!path, path, version: null, team: { capable: false },
    auth: { state: "unknown", account: null, detail: null }, error: null };
}

export function gitPrerequisite(requiredBy?: string) {
  return { required: !!requiredBy, label: "Get Git for Windows", url: "https://git-scm.com/downloads/win",
    message: requiredBy ? "Install Git for Windows to use " + requiredBy + ", then check again." : "Install Git for worktrees and checkpoints." };
}
