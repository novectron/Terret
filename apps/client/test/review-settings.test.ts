import { draftStore } from "../src/renderer/state/composer-drafts.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerretClient } from "@terret/client-sdk";
import { ClaudeHarness } from "@terret/harness-claude";
import type { ParamsOf } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { soloLaunchSettings } from "../../server/src/session-defaults.ts";
import { fakeQueryFactory, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";

it.each(["default", "dontAsk"] as const)("hydrates a Claude draft in Plan and restores Accept Edits with user default %s", async userMode => {
  const user = mkdtempSync(join(tmpdir(), "mgr-plan-test-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", user);
  writeFileSync(join(user, "settings.json"), JSON.stringify({ permissions: { defaultMode: userMode } }));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(user, { recursive: true, force: true }); });
  const connection = useConnection.getState(), workspace = useWorkspace.getState();
  const sdk = fakeQueryFactory();
  const cwd = join(user, "project");
  mkdirSync(cwd);
  const harness = new ClaudeHarness({ log() {} }, { executable: process.execPath, query: sdk.factory, getSessionInfo: sdk.getSessionInfo });
  onTestFinished(async () => {
    useConnection.setState(connection, true);
    useWorkspace.setState(workspace, true);
    await harness.dispose();
  });
  const first = [{ type: "text" as const, text: "Plan the first change" }];
  let sent: ParamsOf<"session.create"> | undefined;
  const request = vi.fn(async (method: string, params?: ParamsOf<"session.create">) => {
    if (method === "harness.list") return [{ id: "claude" }];
    if (method === "project.list" || method === "session.list") return [];
    if (method === "session.create") { sent = params; return { id: "new" }; }
  });
  useConnection.setState({ client: { request } as unknown as TerretClient });
  draftStore.setState({ launch: { projectId: null, harness: "claude", mode: "acceptEdits", planMode: true } });
  await useWorkspace.getState().load();
  await useWorkspace.getState().startSession(first);
  const settings = await soloLaunchSettings(harness, cwd, sent!.draft);
  const live = await harness.createSession({ ...settings, cwd });
  onTestFinished(() => live.close());
  await live.send(sent!.input!);
  const query = sdk.last();
  expect(query.options.permissionMode).toBe("plan");
  expect(query.inputs[0]?.message.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: first[0]!.text })]));
  const events: string[] = [];
  void (async () => { for await (const event of live.events()) events.push(event.type); })();
  query.emit(result());
  await vi.waitFor(() => expect(events).toContain("turn.completed"));
  expect(await live.updateSettings({ planMode: false })).toMatchObject({ mode: "acceptEdits", planMode: false });
  expect(query.calls).toContainEqual({ method: "setPermissionMode", args: ["acceptEdits"] });
  expect(await soloLaunchSettings(harness, cwd, { mode: "plan" })).toMatchObject({
    mode: userMode, planMode: true, inheritPermissionMode: true,
  });
  expect(await soloLaunchSettings(harness, cwd, { mode: "plan", planMode: false })).toMatchObject({
    mode: userMode, planMode: false, inheritPermissionMode: true,
  });
});

it("launches outside Plan after leaving a native Plan draft", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "mgr-inherited-plan-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(cwd, "user"));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude/settings.local.json"), '{"permissions":{"defaultMode":"plan"}}');
  const sdk = fakeQueryFactory();
  const harness = new ClaudeHarness({ log() {} }, { executable: process.execPath, query: sdk.factory, getSessionInfo: sdk.getSessionInfo });
  onTestFinished(async () => { await harness.dispose(); vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const settings = await soloLaunchSettings(harness, cwd, { planMode: false });
  const live = await harness.createSession({ ...settings, cwd });
  onTestFinished(() => live.close());
  await live.send([{ type: "text", text: "Start" }]);
  expect(sdk.last().options.permissionMode).toBe("default");
  expect(await soloLaunchSettings(harness, cwd, {})).toMatchObject({ planMode: true, inheritPermissionMode: true });
});

it("keeps progress spinners and request decoration out of the accent whitelist", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const docs = read("../../../docs/ui-guidelines.md");
  const whitelist = docs.split("\n").find(line => line.includes("**Accent and actions.**"));
  expect(whitelist).toContain("working indicator uses the accent as a status color");
  expect(whitelist).not.toMatch(/progress spinners|request highlights/);
  const quiet = {
    "transcript/transcript.css": [".request-card", ".question-header"],
    "shell/shell.css": [".meter-fill"],
    "ui/primitives.css": ['.spinner', '.status-dot[data-state="info"]'],
  };
  for (const [file, selectors] of Object.entries(quiet)) {
    const styles = read("../src/renderer/" + file);
    for (const selector of selectors) {
      const rule = styles.split(selector + " {")[1]?.split("}")[0];
      expect(rule).toBeTruthy();
      expect(rule).not.toContain("--accent");
    }
  }
});

it("requires onboarding on received settings and still permits loading settings", () => {
  const app = readFileSync(new URL("../src/renderer/App.tsx", import.meta.url), "utf8");
  expect(app).toContain("settings?.onboarding.completed");
});
