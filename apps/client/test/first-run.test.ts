import { harnessInfo } from "./harness-fixture.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import type { TerretClient } from "@terret/client-sdk";
import { HarnessCatalog, HarnessProbe, SessionSummary } from "@terret/protocol";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";

const status = (signedIn: boolean) => HarnessProbe.parse({ installed: true, path: null, version: null,
  team: { capable: true }, auth: { state: signedIn ? "signed-in" : "signed-out" } });
const session = (id: string, harness: string, updatedAt: number, teamMember?: true) => SessionSummary.parse({
  id, harness, updatedAt, teamMember, title: id, projectId: "p", cwd: "project", nativeId: null, status: "idle",
  settings: { planMode: false, mode: "ask", model: null, effort: null }, archived: false, createdAt: 1, pendingRequests: 0,
});

function checks() {
  const workspace = useWorkspace.getState(), connection = useConnection.getState(), drafts = draftStore.getState();
  onTestFinished(() => {
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    draftStore.setState(drafts, true);
  });
  const pending = new Map<string, (value: HarnessProbe) => void>();
  const client = { request: vi.fn((_method: string, { harness }: { harness: string }) =>
    new Promise<HarnessProbe>(resolve => pending.set(harness, resolve))) };
  useConnection.setState({ client: client as unknown as TerretClient });
  draftStore.setState({ drafts: {} });
  draftStore.setState({ launch: { harness: "claude", projectId: null } });
  useWorkspace.setState({ loaded: true, probesChecked: false, probes: {},
    sessions: {}, harnesses: Object.values(harnessInfo) });
  return pending;
}

it("waits for both probes, selects the sole signed-in CLI and keeps the folder for the first prompt", async () => {
  const pending = checks();
  const checking = useWorkspace.getState().refreshProbes();
  pending.get("codex")!(status(true));
  await Promise.resolve();
  expect(useWorkspace.getState().probesChecked).toBe(false);
  pending.get("claude")!(status(false));
  await checking;
  expect(useWorkspace.getState().probesChecked).toBe(true);
  expect(draftStore.getState().launch.harness).toBe("codex");
  const project = { id: "p", name: "my folder", path: "C:/my folder", createdAt: 1 };
  vi.stubGlobal("window", { terret: { pickFolder: vi.fn().mockResolvedValue(project.path), confirmAddFolder: vi.fn().mockResolvedValue(true) } });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const request = vi.fn(async (method: string) => method === "project.add" ? project : session("first", "codex", 1));
  useConnection.setState({ client: { request } as unknown as TerretClient });
  await useWorkspace.getState().chooseFolder();
  const input = [{ type: "text" as const, text: "Read the file in this folder" }];
  await useWorkspace.getState().startSession(input);
  expect(request).toHaveBeenCalledWith("project.add", { path: project.path, pin: false });
  expect(request).toHaveBeenCalledWith("session.create", expect.objectContaining({ projectId: project.id, harness: "codex", input }));
});

it("uses the last active solo harness when both are ready and preserves a manual choice during a recheck", async () => {
  const pending = checks();
  useWorkspace.setState({ sessions: { a: session("a", "claude", 1), b: session("b", "codex", 2), c: session("c", "claude", 3, true) } });
  const checking = useWorkspace.getState().refreshProbes();
  for (const finish of pending.values()) finish(status(true));
  await checking;
  expect(draftStore.getState().launch.harness).toBe("codex");
  const again = useWorkspace.getState().refreshProbes();
  useWorkspace.getState().updateDraft({ harness: "claude" });
  for (const finish of pending.values()) finish(status(true));
  await again;
  expect(draftStore.getState().launch.harness).toBe("claude");
});

it.each([true, false])("waits for confirmation before adding a folder with pin=%s", async pin => {
  checks();
  const project = { id: "confirmed", name: "folder", path: "C:/folder", createdAt: 1 };
  const pickFolder = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(project.path);
  const confirmAddFolder = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  vi.stubGlobal("window", { terret: { pickFolder, confirmAddFolder } });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const request = vi.fn(async (method: string) => method === "project.folderNeedsTrust" ? true : project);
  useConnection.setState({ client: { request } as unknown as TerretClient });
  expect(await useWorkspace.getState().chooseFolder(pin)).toBeNull();
  expect(confirmAddFolder).not.toHaveBeenCalled();
  expect(await useWorkspace.getState().chooseFolder(pin)).toBeNull();
  expect(confirmAddFolder).toHaveBeenCalledExactlyOnceWith(project.path);
  expect(request).toHaveBeenCalledExactlyOnceWith("project.folderNeedsTrust", { path: project.path });
  expect(draftStore.getState().launch.projectId).toBeNull();
  expect(await useWorkspace.getState().chooseFolder(pin)).toBe(project);
  expect(request).toHaveBeenLastCalledWith("project.add", { path: project.path, pin });
  expect(draftStore.getState().launch.projectId).toBe(project.id);
});

it("preserves the harness and content of a restored draft during discovery", async () => {
  const pending = checks();
  setDrafts({ new: { text: "unfinished", mentions: {}, attachments: [] } });
  const checking = useWorkspace.getState().refreshProbes();
  pending.get("claude")!(status(false));
  pending.get("codex")!(status(true));
  await checking;
  expect(draftStore.getState().launch.harness).toBe("claude");
  expect(draftStore.getState().drafts.new?.text).toBe("unfinished");
});

it.each(["ask", "full-access"] as const)("uses the effective %s mode when the last-used CLI needs sandbox setup", async mode => {
  const pending = checks();
  draftStore.setState({ launch: { projectId: "p", harness: "codex" } });
  useWorkspace.setState({ sessions: { b: session("b", "codex", 2) },
    projects: [{ id: "p", name: "p", path: "C:/p", createdAt: 0, defaults: { codex: { mode } } }],
     });
  const catalog = HarnessCatalog.parse({ windowsSandbox: "notConfigured", defaultMode: "ask", models: [], commands: [],
    modes: ["ask", "full-access"].map(id => ({ id, native: id, label: id, description: "", dangerous: id === "full-access" })), });
  useConnection.setState({ state: "open" });
  const request = vi.mocked(useConnection.getState().client!.request);
  const probeRequest = request.getMockImplementation()!;
  request.mockImplementation((method, params) => method === "harness.catalog" ? Promise.resolve(catalog) : probeRequest(method, params));
  const checking = useWorkspace.getState().refreshProbes();
  for (const finish of pending.values()) finish(status(true));
  await checking;
  expect(request).toHaveBeenCalledWith("harness.catalog", { harness: "codex", cwd: "C:/p" });
  expect(draftStore.getState().launch.harness).toBe(mode === "ask" ? "claude" : "codex");
});

it.each([{ path: "new.exe", version: "1" }, { path: "old.exe", version: "2" }])("invalidates catalogs after a signed-in installation changes to %j", async changed => {
  const pending = checks();
  useWorkspace.setState({ probes: { claude: { ...status(true), path: "old.exe", version: "1" } }, catalogs: { "claude|": {} } });
  const checking = useWorkspace.getState().refreshProbes("claude");
  pending.get("claude")!({ ...status(true), ...changed });
  await checking;
  expect(useWorkspace.getState().catalogs["claude|"]).toMatchObject({ stale: true, revision: 1 });
});

it("retries all workspace lists after a failed initial load", async () => {
  checks();
  let failed = true;
  const request = vi.fn(async (method: string) => {
    if (method === "project.list" && failed) throw new Error("Project list unavailable");
    return [];
  });
  useConnection.setState({ client: { request } as unknown as TerretClient });
  await useWorkspace.getState().load();
  expect(useWorkspace.getState()).toMatchObject({ loaded: false, loadError: "Project list unavailable" });
  failed = false;
  await useWorkspace.getState().load();
  expect(useWorkspace.getState()).toMatchObject({ loaded: true, probesChecked: true, loadError: undefined });
  expect(request.mock.calls.map(([method]) => method)).toEqual(Array(2).fill(["harness.list", "project.list", "session.list"]).flat());
});

it("keeps the most recent ready CLI even when older than tested", async () => {
  const pending = checks();
  useWorkspace.setState({ sessions: { old: session("old", "codex", 5) } });
  useConnection.setState({ state: "open" });
  const request = vi.mocked(useConnection.getState().client!.request);
  const probeRequest = request.getMockImplementation()!;
  const catalog = HarnessCatalog.parse({ models: [], commands: [], modes: [] });
  request.mockImplementation((method, params) => method === "harness.catalog" ? Promise.resolve(catalog) : probeRequest(method, params));
  const checking = useWorkspace.getState().refreshProbes();
  pending.get("codex")!({ ...status(true), version: "0.1.0", testedVersion: "1.0.0" });
  pending.get("claude")!(status(true));
  await checking;
  expect(draftStore.getState().launch.harness).toBe("codex");
  expect(request).toHaveBeenCalledWith("harness.catalog", { harness: "codex", cwd: undefined });
});
