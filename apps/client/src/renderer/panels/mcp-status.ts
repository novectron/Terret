import { useWorkspace } from "../state/workspace.ts";
import type { TerretClient } from "@terret/client-sdk";
import type { McpServer, SessionStatus } from "@terret/protocol";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { errorText } from "../../shared/error-text.ts";

type Operation = { name: string; action: "login" | "reconnect" | "toggle" | "restart" };
type State = { servers?: McpServer[]; loading?: boolean; error?: string; operation?: Operation; failure?: { name: string; reason: string } };
const empty = createStore<State>(() => ({}));

const readers = new WeakMap<TerretClient, Map<string, ReturnType<typeof createReader>>>();
const listening = new WeakSet<TerretClient>();

function createReader(client: TerretClient, sessionId: string) {
  const store = createStore<State>(() => ({}));
  const watchers = new Map<symbol, SessionStatus | undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> | undefined;
  let invalidated = false;

  function schedule() {
    clearTimeout(timer);
    const { servers, operation, error } = store.getState();
    const active = [...watchers.values()].some(status => status !== "closed" && status !== "error");
    if (!active || operation || reading) return;
    if (invalidated) void load();
    else if (!error && servers?.some(s => s.restartQueued || s.status === "pending")) {
      timer = setTimeout(() => void load(), 2000);
    }
  }

  function load() {
    if (reading) return reading;
    invalidated = false;
    store.setState({ loading: true, error: undefined });
    reading = client.request("session.mcpStatus", { sessionId }).then(servers => {
      store.setState({ servers });
    }).catch(error => store.setState({ error: errorText(error) })).finally(() => {
      reading = undefined;
      store.setState({ loading: false });
      schedule();
    });
    return reading;
  }

  async function act(name: string, action: Operation["action"], enabled = false) {
    if (store.getState().operation) return;
    clearTimeout(timer);
    store.setState({ operation: { name, action }, failure: undefined });
    try {
      await reading;
      if (action === "login") {
        await client.request("cli.openNative", { purpose: "mcp-login", sessionId, name });
      } else if (action === "toggle") {
        await client.request("session.mcpToggle", { sessionId, name, enabled });
      } else if (action === "restart") {
        await client.request("session.restartForSettings", { sessionId });
      } else {
        await client.request("session.mcpReconnect", { sessionId, name });
      }
    } catch (error) {
      store.setState({ failure: { name, reason: errorText(error) } });
    } finally {
      await load();
      store.setState({ operation: undefined });
      schedule();
    }
  }

  function watch(status: SessionStatus | undefined) {
    const token = Symbol();
    watchers.set(token, status);
    const { servers, operation, error } = store.getState();
    if (status && !["idle", "closed", "error"].includes(status) && !servers && !operation && !error) void load();
    else schedule();
    return () => { watchers.delete(token); schedule(); };
  }
  function refresh() {
    if (store.getState().operation) return;
    store.setState({ failure: undefined });
    return load();
  }
  function invalidate() {
    if (!reading && !store.getState().servers) return;
    invalidated = true;
    schedule();
  }
  return { store, act, watch, refresh, invalidate };
}

function readerFor(client: TerretClient, sessionId: string) {
  let sessions = readers.get(client);
  if (!sessions) readers.set(client, sessions = new Map());
  let reader = sessions.get(sessionId);
  if (!reader) sessions.set(sessionId, reader = createReader(client, sessionId));
  return reader;
}

export function invalidateMcpStatus(client: TerretClient, sessionId: string) {
  readers.get(client)?.get(sessionId)?.invalidate();
}

export function useMcpStatus(client: TerretClient | undefined, sessionId: string, status?: SessionStatus) {
  const reader = client ? readerFor(client, sessionId) : undefined;
  const state = useStore(reader?.store ?? empty);
  useEffect(() => {
    if (!client || !reader) return;
    if (!listening.has(client)) {
      listening.add(client);
      client.on("harness.changed", ({ harness, cliChanged }) => {
        if (cliChanged) return;
        const { sessions } = useWorkspace.getState();
        for (const [id, cached] of readers.get(client)!) if (sessions[id]?.harness === harness) cached.invalidate();
      });
    }
    return reader.watch(status);
  }, [client, reader, status]);
  return { ...state, act: reader?.act, refresh: reader?.refresh };
}
