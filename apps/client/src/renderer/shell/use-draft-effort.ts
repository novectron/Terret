import type { TerretClient } from "@terret/client-sdk";
import { selectedModel, type DraftEffort, type HarnessCatalog } from "@terret/protocol";
import { create } from "zustand";
import { useRequest } from "../state/use-request.ts";
import { useConnection } from "../state/connection.ts";

const useReadings = create<{ client?: TerretClient; entries: Record<string, DraftEffort> }>(() => ({ entries: {} }));
const requests = new WeakMap<TerretClient, Map<string, Promise<DraftEffort>>>();

export function useDraftEffort({ harness, cwd, model, catalog, revision, enabled, poll = true }: {
  harness: string; cwd: string | null; model: string | null; catalog: HarnessCatalog | null;
  revision?: number; enabled: boolean; poll?: boolean;
}) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const cli = useConnection(s => s.settings?.agents[harness]);
  const resolve = (choice: string | null) => {
    const resolved = selectedModel(catalog, choice);
    return resolved?.resolvedModel ?? resolved?.id ?? choice;
  };
  const keyFor = (resolved: string | null) => JSON.stringify([harness, cwd, resolved, revision, cli]);
  const key = keyFor(resolve(model));
  const reading = useReadings(s => client && s.client === client ? s.entries[key] : undefined);

  function check(choice: string | null, refresh = false) {
    if (!client) return Promise.reject(new Error("Disconnected from the server."));
    const resolved = resolve(choice);
    const key = keyFor(resolved);
    const cache = useReadings.getState();
    if (!refresh && cache.client === client && cache.entries[key]) return Promise.resolve(cache.entries[key]);
    const inFlight = requests.get(client) ?? new Map<string, Promise<DraftEffort>>();
    requests.set(client, inFlight);
    const current = inFlight.get(key);
    if (current) return current;
    const request = client.request("harness.draftEffort", { harness, cwd: cwd ?? undefined, model: resolved })
      .then(result => {
        const active = useConnection.getState();
        if (active.state === "open" && active.client === client) useReadings.setState(s => ({
          client, entries: { ...(s.client === client ? s.entries : {}), [key]: result },
        }));
        return result;
      }).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }

  useRequest([client, key, enabled, poll], () => client && enabled ? check(model, poll) : undefined,
    () => {}, () => {}, { interval: poll ? 2500 : undefined });
  return { key, reading: enabled ? reading : undefined, check };
}
