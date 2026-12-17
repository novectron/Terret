import { expect, it } from "vitest";
import {
  AcpAgent, applySessionEvent, applySettingsPatch, defaultSettings, emptyView, HarnessProbe,
  isHarnessReady, Methods, newAcpAgentId, SessionEvent, SessionView, Settings, SettingsPatch,
} from "../src/index.ts";

const agent = {
  displayName: "Local", command: "C:\\My Tools\\agent.exe", args: ["acp", "--profile", "two words", ""],
  env: { AGENT_PROFILE: "local", MAX_TOKENS: "4096" }, enabled: true,
};

it("tests an unsaved command and keeps literal argument boundaries", () => {
  expect(Methods["harness.testAcp"].params.parse({ agent })).toEqual({ agent });
  for (const edit of [
    { displayName: " " }, { command: "agent --acp" }, { command: ".\\agent.exe" },
    { env: { API_KEY: "x" } }, { env: { github_token: "x" } }, { env: { Password: "x" } },
    { env: { AUTHORIZATION: "x" } },
    { env: { OAUTH_CODE: "x" } }, { args: ["--api-key=x"] }, { args: ["--token", "x"] },
  ]) expect(AcpAgent.safeParse({ ...agent, ...edit }).success).toBe(false);
});

it("reserves built-in identities for both storage and edits", () => {
  for (const id of ["claude", "codex", "antigravity", "opencode", "__proto__", "acp-", "acp-../x"]) {
    const acpAgents = { [id]: agent };
    expect(Settings.safeParse({ ...defaultSettings(), acpAgents }).success).toBe(false);
    expect(SettingsPatch.safeParse({ acpAgents }).success).toBe(false);
  }
});

it("replaces a definition without losing its ID, favorites or unrelated agents", () => {
  const id = newAcpAgentId();
  const other = "acp-93f2a47e";
  const saved = applySettingsPatch(defaultSettings(), SettingsPatch.parse({
    acpAgents: { [id]: agent, [other]: agent }, modelFavorite: { harness: id, model: "m", favorite: true },
  }));
  const changed = { ...agent, displayName: "Renamed", enabled: false, env: {} };
  const next = applySettingsPatch(saved, { acpAgents: { [id]: changed } });
  expect(next.acpAgents[id]).toEqual(changed);
  expect(saved.acpAgents[id]).toEqual(agent);
  expect(next.modelFavorites[id]).toEqual(["m"]);
  expect(applySettingsPatch(next, { acpAgents: { [id]: null } }).acpAgents).toEqual({ [other]: agent });
});

it("accepts explicit readiness with unknown auth while respecting sign-out", () => {
  const probe = HarnessProbe.parse({
    installed: true, path: null, version: null, team: { capable: false }, auth: { state: "unknown" },
  });
  expect(isHarnessReady(probe)).toBe(false);
  expect(isHarnessReady({ ...probe, ready: true })).toBe(true);
  expect(isHarnessReady({ ...probe, ready: true, auth: { ...probe.auth, state: "signed-out" } })).toBe(false);
  const signedIn = { ...probe, auth: { ...probe.auth, state: "signed-in" as const } };
  expect(isHarnessReady(signedIn)).toBe(true);
  expect(isHarnessReady({ ...signedIn, ready: false })).toBe(false);
});

it("replaces only the live session catalog and round-trips negotiated choices", () => {
  const method = Methods["harness.catalog"];
  expect(method.params.parse({ harness: "agent", sessionId: "s" }).sessionId).toBe("s");
  const base = { models: [], modes: [], commands: [] };
  const catalog = method.result.parse({
    ...base, commands: [{ name: "check", kind: "command" }],
    availability: { nativeResume: false, attachmentTypes: ["image"] },
    sessionOptions: [
      { control: "boolean", id: "fast", label: "Fast" },
      { control: "select", id: "style", label: "Style", choices: [{ id: "brief", label: "Brief" }] },
    ],
  });
  const view = emptyView({ model: null, effort: null, mode: "default", planMode: false, adapterOptions: { fast: true } });
  const event = SessionEvent.parse(JSON.parse(JSON.stringify({ type: "catalog.updated", catalog })));
  const next = SessionView.parse(applySessionEvent(view, event));
  expect(next.catalog?.availability?.nativeResume).toBe(false);
  expect(next.catalog?.sessionOptions).toHaveLength(2);
  expect(next.settings).toEqual(view.settings);
  expect(applySessionEvent(next, { type: "catalog.updated", catalog: base }).catalog).toEqual(base);
  expect(view.catalog).toBeUndefined();
});

it("requires an explicit stop choice and reports work blocking an update", () => {
  const method = Methods["server.prepareUpdate"];
  expect(method.params.safeParse({}).success).toBe(false);
  expect(method.params.parse({ stopWork: false })).toEqual({ stopWork: false });
  expect(method.result.parse({ accepted: false, turns: 1, teams: 0, terminals: 2 }).accepted).toBe(false);
  expect(method.result.parse({ accepted: true }).accepted).toBe(true);
});
