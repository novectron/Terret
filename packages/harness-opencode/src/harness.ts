import { homedir } from "node:os";
import type { OpenCodeClient } from "@opencode/client";
import { cursorPages, initialProbe, toolServerBinding } from "@terret/harness-api";
import type { CapabilityFlags, CliOverrides, Harness, NativeHistoryRequest, NativeSessionQuery, PersistenceHandle,
  SessionConfig } from "@terret/harness-api";
import { executableCandidates, isWindowsShim } from "@terret/platform";
import type { HarnessProbe, Item, NativeSessionRef } from "@terret/protocol";
import { readChildren } from "./children.ts";
import { catalog, listModels } from "./catalog.ts";
import { history, messages } from "./history.ts";
import { cliVersion, startServer, UnsupportedVersion, type Server } from "./server-process.ts";
import { OpenCodeSession } from "./session.ts";

export class OpenCodeHarness implements Harness {
  readonly id = "opencode";
  readonly displayName = "OpenCode";
  readonly defaultPermission = "ask";
  readonly teamPermissions = { ask: "ask", "full-access": "full-access" } as const;
  readonly toolTransport = "http";
  readonly teamContract = {} as const;
  readonly terminalCommands = {
    login: ["opencode", "auth", "login"], interactive: ["opencode"], loginExecutablePolicy: "configured-cli" as const,
  };
  readonly installInstructionsUrl = "https://opencode.ai/docs/";
  readonly testedVersions = { minimum: "2.0.0", latest: "2.4.3" };
  setup(probe: HarnessProbe): NonNullable<HarnessProbe["setup"]> {
    return probe.installed ? { command: ["opencode", "upgrade"], executablePolicy: "configured-cli",
      hint: "Run opencode upgrade to check for updates.", restartNote: "Restart the OpenCode server to use the updated version in existing sessions." } : {};
  }
  readonly capabilities: CapabilityFlags = {
    dynamicConfiguration: true, nativeImport: true, nativeResume: true, steer: true,
    fork: true, rewindConversation: true, rewindFiles: false, compact: true, planMode: false,
    attachmentTypes: ["image", "application/pdf", "text/plain", "file"],
    // OpenCode's rename event does not say whether OpenCode or the user chose the name, so Terret keeps every rename.
    presentation: { autoTitleHelp: "OpenCode names conversations itself; this switch does not change that." },
  };
  private cli: CliOverrides = {};
  private readonly servers = new Set<Server>();

  configureCli(cli: CliOverrides) { this.cli = cli; }
  cliExecutable() {
    return executableCandidates("opencode", this.cli.executable, process.env).find(p => !isWindowsShim(p));
  }

  private async launch(config?: SessionConfig) {
    const { revoke } = toolServerBinding(config);
    try {
      const executable = this.cliExecutable();
      if (!executable) throw new Error("Install OpenCode 2 to continue.");
      const server = await startServer(executable, config?.extraArgs ?? this.cli.extraArgs ?? [], config?.env);
      this.servers.add(server);
      void server.exited.then(() => { this.servers.delete(server); revoke(); });
      return server;
    } catch (error) {
      revoke();
      throw error;
    }
  }

  private async run<T>(task: (api: OpenCodeClient) => Promise<T>) {
    const server = await this.launch();
    try { return await task(server.api); } finally { await server.close(); }
  }

  async probe(): Promise<HarnessProbe> {
    const path = this.cliExecutable() ?? null;
    const probe = initialProbe(path);
    probe.ready = false;
    if (!path) return probe;
    let server: Server | undefined;
    try {
      server = await this.launch();
      probe.version = server.version;
      const models = await listModels(server.api, homedir());
      probe.ready = models.length > 0;
      probe.team.capable = probe.ready;
      if (!probe.ready) {
        probe.auth.state = "signed-out";
        probe.auth.detail = "Connect a model provider in OpenCode.";
      }
    } catch (error) {
      probe.version ??= error instanceof UnsupportedVersion ? error.version : await cliVersion(path).catch(() => null);
      probe.error = error instanceof UnsupportedVersion ? error.message : "Could not start the OpenCode 2 server or load models.";
    } finally { await server?.close(); }
    return probe;
  }

  catalog(cwd: string) { return this.run(api => catalog(api, cwd)); }
  createSession(config: SessionConfig) {
    return new OpenCodeSession(config, current => this.launch(current)).connect();
  }
  resumeSession(handle: PersistenceHandle, config: SessionConfig) {
    return new OpenCodeSession(config, current => this.launch(current)).connect(handle.nativeId);
  }

  private async *listNativeSessions(query: NativeSessionQuery = {}): AsyncIterable<NativeSessionRef[]> {
    const server = await this.launch();
    try {
      const pages = cursorPages(async cursor => {
        const page = await server.api.session.list(cursor ? { cursor } : { directory: query.cwd, order: "desc",
          archived: query.archived === "all" ? undefined : query.archived ?? false }, { signal: query.signal });
        return { data: page.data, nextCursor: page.cursor.next || null };
      });
      for await (const rows of pages) {
        yield rows.filter(s => !s.parentID).map(s => ({
          nativeId: s.id, title: s.title ?? "OpenCode", customTitle: s.title ?? null, summary: null, firstPrompt: null,
          cwd: s.location.directory, createdAt: s.time.created, updatedAt: s.time.updated, branch: null,
          archived: s.time.archived != null, createdByTerret: s.metadata?.terret === true,
        }));
      }
    } finally { await server.close(); }
  }

  readonly history = {
    list: this.listNativeSessions.bind(this),
    readChildren: (handle: PersistenceHandle, parents: readonly Item[]) =>
      this.run(api => readChildren(api, handle.nativeId, parents)),
    read: (request: NativeHistoryRequest) => {
      return this.run(async api => {
        const info = await api.session.get({ sessionID: request.nativeId });
        return history(await messages(api, info), request.resumeFrom);
      });
    },
    rename: (handle: PersistenceHandle, title: string) => {
      return this.run(api => api.session.update({ sessionID: handle.nativeId, title }));
    },
    archive: (handle: PersistenceHandle, archived: boolean) => {
      return this.run(api => api.session.update({ sessionID: handle.nativeId, archived }));
    },
    delete: (handle: PersistenceHandle) => {
      return this.run(api => api.session.remove({ sessionID: handle.nativeId }));
    },
  };
  async dispose() { await Promise.all([...this.servers].map(server => server.close())); }
}
