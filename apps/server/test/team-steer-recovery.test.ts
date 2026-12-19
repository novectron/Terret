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

it("settles a matching late receipt instead of resending", async () => {
  const { sessions, dispatchId, delivery, codex, resend } = await missed();
  const attempt = delivery()!;
  vi.spyOn(codex.history, "read").mockResolvedValue({ items: [], clientMessageTurns: new Map([[dispatchId, attempt.turnId]]) });
  expect(await reconcileSteer(sessions, attempt)).toBe("delivered");
  expect(delivery()).toBeUndefined();
  await expect(resend()).rejects.toThrow();
  expect(sessions.repos.queue.getQueueItem(dispatchId)).toMatchObject({ state: "done", turnId: attempt.turnId });
});
