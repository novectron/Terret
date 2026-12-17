import { effectiveCapabilities } from "../src/renderer/state/effective-capabilities.ts";
import { cliReadiness } from "../src/renderer/state/cli-readiness.ts";
import { HarnessProbe, isHarnessReady } from "@terret/protocol";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { agentDefinition } from "../src/renderer/shell/AcpAgentEditor.tsx";
import { AgentOptionFields } from "../src/renderer/shell/AgentOptions.tsx";
import { CliSignIn } from "../src/renderer/shell/CliSignIn.tsx";
import { ComposerPicker } from "../src/renderer/shell/ComposerPicker.tsx";
import { AutoTitleField } from "../src/renderer/shell/SettingsFields.tsx";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { HarnessLogo } from "../src/renderer/ui/HarnessLogo.tsx";
import { harnessInfo } from "./harness-fixture.ts";

const fields = { displayName: "Example", command: "example", args: ["acp", "--dir", "a b"], enabled: true };
const agent = { ...harnessInfo.codex!, id: "acp-example", displayName: fields.displayName,
  terminalCommands: { login: [], interactive: [] }, capabilities: {} };

it("keeps arguments literal and rejects ambiguous environment names and secrets", () => {
  expect(agentDefinition(fields, [["LANG", "en"]])).toEqual({ ...fields, env: { LANG: "en" } });
  expect(() => agentDefinition(fields, [["LANG", "en"], ["lang", "fr"]])).toThrow("unique");
  expect(() => agentDefinition(fields, [["API_KEY", "example"]])).toThrow("credentials");
  expect(() => agentDefinition(fields, [["__proto__", ""]])).toThrow();
  expect(() => agentDefinition({ ...fields, command: "example acp" }, [])).toThrow();
});

it("allows a ready CLI with unknown authentication and gives guidance without inventing a login command", () => {
  const probe = HarnessProbe.parse({ installed: true, ready: true, version: null, path: null,
    auth: { state: "unknown" }, team: { capable: false } });
  expect(isHarnessReady(probe)).toBe(true);
  expect(cliReadiness(agent, { ...probe, terminalLogin: true })).toMatchObject({ ready: true, needsLogin: false });
  const signedOut = { ...probe, auth: { ...probe.auth, state: "signed-out" as const } };
  expect(cliReadiness(agent, signedOut)).toMatchObject({ needsLogin: true, terminalLogin: false });
  const prerequisite = { required: true, message: "Install Git", label: "Git", url: "https://git-scm.com/" };
  expect(cliReadiness(agent, { ...signedOut, terminalLogin: true, setup: { prerequisite } }))
    .toMatchObject({ required: prerequisite, needsLogin: false, switchAccount: false });
  expect(isHarnessReady({ ...probe, auth: { ...probe.auth, state: "signed-out" } })).toBe(false);
  const html = renderToStaticMarkup(createElement(CliSignIn, { harness: agent }));
  expect(html).toContain("CLI");
  expect(html).not.toContain("<button");
});

it("reserves built-in marks for known CLIs", () => {
  const mark = (harness: string) => renderToStaticMarkup(createElement(HarnessLogo, { harness }));
  expect(mark(agent.id)).toContain("harness-dot");
  expect(mark("constructor")).toContain("harness-dot");
  for (const id of ["antigravity", "opencode", "claude", "codex"]) expect(mark(id)).toContain("harness-logo");
});

it("keeps agent selection on drafts without offering an empty model picker", () => {
  const props = { harness: agent.id, harnesses: [agent], options: { models: [] }, label: "Model",
    onChange() {}, onModel() {} };
  expect(renderToStaticMarkup(createElement(ComposerPicker, props))).toBe("");
  const draft = renderToStaticMarkup(createElement(ComposerPicker, { ...props, onHarness() {} }));
  expect(draft).toContain(agent.displayName);
  expect(draft).not.toContain("Model and effort");
});

it("renders the selected thinking level and switches from the session catalog", () => {
  const html = renderToStaticMarkup(createElement(AgentOptionFields, {
    options: [{ id: "thinking", control: "select", label: "Thinking",
      choices: [{ id: "light", label: "Light" }, { id: "deep", label: "Deep" }] },
      { id: "trace", control: "boolean", label: "Trace" }],
    values: { thinking: "deep", trace: true }, change() {},
  }));
  expect(html).toContain('value="deep" selected');
  expect(html).toContain("checked");
});

it("uses explicit session restrictions and preserves other negotiated choices on rediscovery", () => {
  const catalog = { models: [], modes: [], commands: [], availability: { nativeResume: true, attachmentTypes: [] } };
  const info = { ...agent, capabilities: { planMode: true, nativeResume: true } };
  expect(effectiveCapabilities(info, catalog, { ...catalog, availability: { nativeResume: false } }))
    .toEqual({ planMode: true, nativeResume: false, attachmentTypes: [] });
});

it("explains automatic titles once for agents that share the same help", () => {
  const workspace = useWorkspace.getState();
  onTestFinished(() => { useWorkspace.setState(workspace, true); vi.restoreAllMocks(); });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const withHelp = (id: string, autoTitleHelp: string) => ({ ...agent, id, capabilities: { presentation: { autoTitleHelp } } });
  useWorkspace.setState({ harnesses: [withHelp("acp-a", "Shared help."), withHelp("codex", "Codex help."), withHelp("acp-b", "Shared help.")] });
  const html = renderToStaticMarkup(createElement(AutoTitleField, { value: true, onChange: () => {} }));
  expect(html.split("Shared help.")).toHaveLength(2);
  expect(html).toContain("Codex help.");
});
