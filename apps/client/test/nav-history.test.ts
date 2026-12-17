import { expect, it, onTestFinished } from "vitest";
import { bindNavHistory, navigateHistory, useNavHistory } from "../src/renderer/state/nav-history.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";

function setup() {
  const initial = useWorkspace.getState();
  useWorkspace.setState({ sessions: Object.fromEntries(["a", "b"].map(id => [id, { id }])) as never, selectedSessionId: "a", selectedTeamId: null, screen: null });
  const unbind = bindNavHistory();
  onTestFinished(() => { unbind(); useWorkspace.setState(initial, true); useNavHistory.setState({ past: [], future: [] }); });
  const at = () => { const s = useWorkspace.getState(); return s.screen ?? s.selectedSessionId; };
  return { at, workspace: useWorkspace.getState() };
}

it("walks back and forward through chats and screens, and drops the way forward after a new choice", () => {
  const { at, workspace } = setup();
  workspace.openScreen("archive");
  expect(useWorkspace.getState().selectedSessionId).toBeNull();
  workspace.select("b");
  expect(useWorkspace.getState().screen).toBeNull();
  navigateHistory("past");
  expect(at()).toBe("archive");
  navigateHistory("past");
  expect(at()).toBe("a");
  navigateHistory("past");
  expect(at()).toBe("a");
  navigateHistory("future");
  expect(at()).toBe("archive");
  workspace.openScreen("schedules");
  navigateHistory("future");
  expect(at()).toBe("schedules");
  navigateHistory("past");
  expect(at()).toBe("archive");
});

it("skips a chat that was deleted", () => {
  const { at, workspace } = setup();
  workspace.select("b");
  workspace.openScreen("archive");
  useWorkspace.setState(({ sessions: { b: _, ...sessions } }) => ({ sessions }));
  navigateHistory("past");
  expect(at()).toBe("a");
  navigateHistory("future");
  expect(at()).toBe("archive");
});
