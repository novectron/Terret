import { errorText } from "../../shared/error-text.ts";
import { TerretClient } from "@terret/client-sdk";
import { watchUpdates } from "../../shared/updates.ts";
import type { HarnessUpdateTarget, ServerInfo, Settings, SettingsPatch } from "@terret/protocol";
import { connectDrafts } from "./draft-sync.ts";
import { create } from "zustand";
import type { TerretBridge } from "../../shared/bridge.ts";

declare global {
  interface Window {
    terret: TerretBridge;
  }
}

type ConnectionStore = {
  state: "starting" | "open" | "reconnecting" | "closed";
  error: string | undefined;
  draftError?: string;
  server: ServerInfo | undefined;
  settings: Settings | undefined;
  updates: HarnessUpdateTarget[];
  client: TerretClient | undefined;
  updateSettings(patch: SettingsPatch): Promise<void>;
};

export const useConnection = create<ConnectionStore>()((set, get) => ({
  state: "starting",
  error: undefined,
  server: undefined,
  settings: undefined,
  updates: [],
  client: undefined,
  async updateSettings(patch) {
    const client = get().client;
    if (!client || get().state !== "open") throw new Error("Waiting for the server connection.");
    await client.request("settings.set", patch);
  },
}));

let connecting: Promise<void> | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let backoff = 500;

function reconnect() {
  if (retry) return;
  retry = setTimeout(() => { retry = undefined; void connect(); }, backoff);
  backoff = Math.min(10_000, backoff * 2);
}

/** Rediscover the port and token after a crash as well as after a requested restart. */
export function connect(): Promise<void> {
  if (useConnection.getState().state === "open") return Promise.resolve();
  clearTimeout(retry);
  retry = undefined;
  return connecting ??= attach().finally(() => { connecting = undefined; });
}

async function attach(): Promise<void> {
  const set = useConnection.setState;
  set({ state: useConnection.getState().server ? "reconnecting" : "starting", error: undefined });
  try {
    const endpoint = await window.terret.getEndpoint();
    const client = new TerretClient({
      url: endpoint.url,
      token: endpoint.token,
      client: { kind: "desktop", name: "Terret Desktop", terretPid: endpoint.terretPid },
    });
    client.onState(state => {
      const current = useConnection.getState();
      // Failed handshakes reach attach's catch; only an established connection can drop here.
      if (current.client === client && current.state === "open" && state === "closed") {
        set({ state: "reconnecting" });
        reconnect();
      }
    });
    let liveSettings: Settings | undefined;
    client.on("settings.changed", settings => {
      liveSettings = settings;
      if (useConnection.getState().client === client) set({ settings });
    });
    client.on("server.stopping", () => {
      // An explicit shutdown also closes the tray. Only a crash should start a replacement.
      set({ state: "closed" });
      client.close();
    });
    const hello = await client.connect();
    try {
      await connectDrafts(client, hello.server.restoreGeneration, message => {
        if (useConnection.getState().client === client) set({ draftError: message });
      });
    } catch (err) {
      client.close();
      throw err;
    }
    backoff = 500;
    set({ client, updates: [], state: "open", server: hello.server, settings: liveSettings ?? hello.settings, error: undefined, draftError: undefined });
    void watchUpdates(client, updates => {
      if (useConnection.getState().client === client) set({ updates });
    }).catch(() => {});
  } catch (err) {
    set({ state: "closed", error: errorText(err) });
    // Stay on recovery until the user retries or restores a backup.
  }
}

export const client = () => {
  const c = useConnection.getState().client;
  if (!c) throw new Error("Not connected");
  return c;
};
