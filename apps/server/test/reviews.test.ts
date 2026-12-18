import { expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "@terret/git";
import { fixture } from "./team-host-fixture.ts";

it("requires confirmation, rechecks the diff and stores a single report", async () => {
  const f = await fixture();
  await git(f.project.path, ["init", "-q"]);
  writeFileSync(join(f.project.path, "sample.txt"), "first");
  const source = await f.client.request("session.create", { harness: "codex", projectId: f.project.id, draft: {} });
  vi.spyOn(f.claude, "catalog").mockResolvedValue({ models: [], modes: [], commands: [] });
  const selection = { kind: "uncommitted" as const };
  const params = { sessionId: source.id, selection };
  const first = await f.client.request("review.preview", params);
  expect(first.paths).toContain("sample.txt");
  const request = { ...params, digest: first.digest, harness: "claude", instructions: "", scope: "referenced", allowWrites: false };
  await expect(f.client.request("review.start", request)).rejects.toThrow(/Confirm/);
  request.allowWrites = true;
  writeFileSync(join(f.project.path, "sample.txt"), "second");
  await expect(f.client.request("review.start", request)).rejects.toThrow(/changed/);
  request.digest = (await f.client.request("review.preview", params)).digest;
  const reviewer = await f.client.request("review.start", request);
  const tools = await f.claudeTools();
  const submit = (summary: string) => tools.callTool({ name: "submit_review", arguments: { summary, findings: [] } });
  await vi.waitFor(async () => expect((await submit("Checked")).isError).toBeFalsy());
  expect((await submit("Checked")).isError).toBeFalsy();
  expect((await submit("Different")).isError).toBe(true);
  expect(await f.client.request("review.list", { sessionId: source.id })).toMatchObject([
    { reviewer: reviewer.id, summary: "Checked", findings: [] },
  ]);
});

it("only accepts outcomes for delivered findings and preserves the user's decision", async () => {
  const f = await fixture();
  const projectId = f.project.id;
  const source = await f.client.request("session.create", { harness: "codex", projectId, draft: {} });
  const tools = await f.codexTools();
  const reviewer = await f.client.request("session.create", { harness: "claude", projectId, draft: {} });
  const [included, removed] = [crypto.randomUUID(), crypto.randomUUID()] as const;
  const { reviews } = f.server.sessions.repos;
  reviews.save({ source: source.id, reviewer: reviewer.id, dispatch: crypto.randomUUID(), selection: { kind: "uncommitted" },
    snapshot: { digest: "sample", patch: "", paths: [], omissions: [] }, summary: "Two issues",
    findings: [included, removed].map(id => ({ id, title: "Check input", severity: "low", explanation: "Check this input.", decision: "accepted" })) });
  const changed = vi.fn();
  f.client.on("review.changed", changed);
  const report = (id: string, outcome = "fixed") => tools.callTool({ name: "report_fixes",
    arguments: { fixes: [{ id, outcome, explanation: "Verified." }] } });
  expect((await report(included)).isError).toBe(true);
  const sent = await f.client.request("session.send", { sessionId: source.id, input: [
    { type: "text", text: "Check input", finding: { reviewer: reviewer.id, id: included } },
  ] });
  f.rpc.echo(sent.turnId!, f.rpc.calls("turn/start").at(-1));
  await vi.waitFor(async () => expect((await report(included)).isError).toBeFalsy());
  expect((await report(included)).isError).toBeFalsy();
  expect((await report(included, "skipped")).isError).toBe(true);
  expect((await report(removed)).isError).toBe(true);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith({ source: source.id, reviewer: reviewer.id }));
  expect(reviews.get(reviewer.id)?.findings[0]).toMatchObject({ decision: "accepted", fix: { outcome: "fixed" } });
});
