import { expect, it } from "vitest";
import { fixture, text } from "./team-host-fixture.ts";

it("switches once, holding a limited chat without discarding its queue", async () => {
  const { client, project, server } = await fixture();
  const source = await client.request("session.create", { projectId: project.id, harness: "claude", draft: {} });
  const core = server.sessions;
  const entry = core.entry(source.id);
  core.updateSummary(entry, { rateLimitResetAt: Date.now() + 60000, autoResume: true }, false);
  await client.request("session.send", { sessionId: source.id, input: text("Follow up") });
  const nextDue = Date.now() + 120000;
  const schedule = core.repos.schedules.save("scheduled", { title: "Inspect", target: { sessionId: source.id },
    timezone: "UTC", at: nextDue, intervalMinutes: null, prompt: "Check" }, nextDue, false);
  const request = { projectId: project.id, harness: "codex", draft: {}, input: text("Continue"),
    continuation: { sourceId: source.id, cwd: source.cwd, requestId: crypto.randomUUID(),
      reset: entry.summary.rateLimitResetAt, held: null, schedules: [{ id: schedule.id, title: schedule.title, nextDue, pause: true }] } };
  expect(core.repos.schedules.get(schedule.id)?.paused).toBe(false);
  const next = await client.request("session.create", request);
  expect(next).toMatchObject({ cwd: source.cwd, continuedFrom: source.id });
  expect(core.repos.schedules.get(schedule.id)?.paused).toBe(true);
  expect(entry.summary.autoResume).toBe(false);
  expect((await client.request("session.create", request)).id).toBe(next.id);
  expect(await client.request("session.queue.list", { sessionId: source.id })).toHaveLength(1);
  await expect(client.request("session.create", { ...request, continuation: { ...request.continuation,
    reset: 0, requestId: crypto.randomUUID() } })).rejects.toThrow(/changed/);
});
