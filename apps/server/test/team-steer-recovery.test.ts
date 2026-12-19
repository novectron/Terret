import { expect, it, vi } from "vitest";
import { fixture, theo } from "./team-host-fixture.ts";
import { reconcileSteer } from "../src/team-steer-recovery.ts";

async function missed() {
  const f = await fixture();
  const team = await f.create([theo]);
  const sessionId = team.members[0]!.sessionId;
  const teamId = team.id;
  f.server.teams.advance(2000);
  await vi.waitFor(() => expect(f.presence(sessionId)).toBe("working"));
  f.rpc.on("turn/steer", () => { throw new Error("Lost response"); });
  await f.client.request("team.post", { teamId, thread: "general", text: "@Theo verify the change" });
  const sessions = f.server.sessions;
  const delivery = () => sessions.repos.teamDeliveries.unconfirmed(teamId)[0];
  await vi.waitFor(() => expect(delivery()?.sessionId).toBe(sessionId));
  const dispatchId = delivery()!.dispatchId;
  const resend = () => f.client.request("team.resend", { teamId, sessionId, dispatchId });
  return { ...f, sessions, sessionId, teamId, delivery, dispatchId, resend };
}

it("isolates an uncertain correction from restart replay and allows one explicit retry", async () => {
  const { sessions, sessionId, teamId, delivery, dispatchId, resend, client, rpc } = await missed();
  const queue = sessions.repos.queue;
  const detail = await client.request("team.get", { teamId });
  expect(detail.unconfirmed).toMatchObject([{ sessionId, dispatchId, thread: "general" }]);
  queue.updateQueueItem(dispatchId, { state: "dispatched" });
  queue.recoverDispatched([], sessionId);
  expect(delivery()?.dispatchId).toBe(dispatchId);
  await client.request("team.hold", { sessionId });
  await expect(resend()).rejects.toThrow();
  await client.request("team.resume", { sessionId });
  const attempts = await Promise.allSettled([resend(), resend()]);
  expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
  expect(queue.getQueueItem(dispatchId)).toMatchObject({ mode: "queue", state: "queued" });
  expect(delivery()).toBeUndefined();
  expect(rpc.calls("turn/steer")).toHaveLength(1);
});

it("removes the resend option when membership ends", async () => {
  const { sessions, sessionId, delivery, resend } = await missed();
  sessions.repos.queue.removeMemberInputs(sessionId, false, false);
  expect(delivery()).toBeUndefined();
  await expect(resend()).rejects.toThrow(/no longer/);
});

it("settles a matching late receipt instead of resending", async () => {
  const { sessions, dispatchId, delivery, codex, resend } = await missed();
  const attempt = delivery()!;
  const history = vi.spyOn(codex.history, "read").mockImplementation(async request => ({
    items: [], clientMessageTurns: request.includeCompletions ? new Map([[dispatchId, attempt.turnId]]) : undefined,
  }));
  expect(await reconcileSteer(sessions, attempt)).toBe("delivered");
  expect(history).toHaveBeenCalledWith(expect.objectContaining({ pendingPrompts: new Map([[dispatchId, { turnId: null, steer: true }]]) }));
  expect(delivery()).toBeUndefined();
  await expect(resend()).rejects.toThrow();
  expect(sessions.repos.queue.getQueueItem(dispatchId)).toMatchObject({ state: "done", turnId: attempt.turnId });
});
