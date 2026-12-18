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
