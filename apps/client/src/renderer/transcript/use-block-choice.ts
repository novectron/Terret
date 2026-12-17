import { useState } from "react";
import { useOpen } from "../state/transcript-state.ts";

export function useBlockChoice(action: string, key?: string) {
  const local = useState(false);
  const saved = useOpen(key === undefined ? "" : action + ":" + key);
  return key === undefined ? local : saved;
}
