import { defaultEffortLabel, type InheritedEffort, type ModelOption } from "@terret/protocol";

export function effortLabel(model: ModelOption | undefined, value?: string | null) {
  if (!value) return;
  return model?.efforts.find(e => e.id === value)?.label ?? defaultEffortLabel(value);
}

export function effortSource(source: InheritedEffort["source"]) {
  switch (source) {
    case "model": return "CLI default";
    case "user": return "from your CLI config";
    case "project": return "from project config";
    case "managed": return "from managed settings";
    case "launch": return "from CLI launch settings";
    case "environment": return "from the CLI environment";
    case "thread": return "from this thread";
  }
}
