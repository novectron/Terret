import type { LimitReading } from "@terret/protocol";
import { useEffect, useState } from "react";
import { errorText } from "../../shared/error-text.ts";
import { useConnection } from "../state/connection.ts";

export type LimitState = { reading?: LimitReading | null; error?: string };

/** Reads each agent on its own, so a slow CLI doesn't hold back the others. */
export function useUsageLimits(harnesses: string[], revision: number) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const [limits, setLimits] = useState<Record<string, LimitState | undefined>>({});
  const key = harnesses.join("\n");
  useEffect(() => {
    if (!client || !key) return;
    let active = true;
    for (const harness of key.split("\n")) {
      const accept = (state: LimitState) => { if (active) setLimits(all => ({ ...all, [harness]: state })); };
      client.request("usage.limits", { harness }).then(reading => accept({ reading }), err => accept({ error: errorText(err) }));
    }
    return () => { active = false; };
  }, [client, key, revision]);
  return limits;
}
