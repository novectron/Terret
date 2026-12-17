import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as gitTools from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { Repos, Store } from "@terret/store";
import { expect, it, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { threadStartResponse, turn } from "../../../packages/harness-codex/test/fake-codex.ts";
import { rewindTurnFiles } from "../src/session-history.ts";
import { Checkpointer } from "../src/checkpoints.ts";
import { silentLogger } from "../src/log.ts";
import { folder, setup } from "./fabric-fixture.ts";

async function repo() {
  const cwd = folder();
  await git(cwd, ["init", "-q", "-b", "main"]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  return cwd;
}
const wait = (check: () => void) => vi.waitFor(check, { timeout: 5000 });

it("records the Claude baseline on its confirming echo and excludes folded, late and compaction turns", async () => {
  const { member, deliver, sessions, sdk, repos } = setup(await repo());
  const id = await member();
  const confirmed = (await deliver(id, "first")).turnId!;
  const q = sdk.last();
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, confirmed)?.beforePretaken).toBe(false));
  q.emit(assistant("host turn", [], { user_message_uuid: confirmed }));
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, confirmed)?.beforePretaken).toBe(true));
  q.emit(result());
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, confirmed)?.endedAt).toBeTruthy());
  const folded = (await deliver(id, "folded")).turnId!;
  q.emit(assistant("autonomous", []), assistant("fold", [], { user_message_uuid: folded }), result());
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, folded)).toMatchObject({ beforePretaken: false, endedAt: expect.any(Number) }));
  const later = (await deliver(id, "delayed")).turnId!;
  q.emit(assistant("unrelated", []), result());
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, later)?.endedAt).toBeTruthy());
  q.emit(assistant("later", [], { user_message_uuid: later }), result());
  await wait(() => {
    const boundTurn = repos.queue.queueItemForMessage(id, later)?.turnId;
    expect(boundTurn).not.toBe(later);
    expect(repos.checkpoints.getCheckpoint(id, boundTurn!)).toMatchObject({ endedAt: expect.any(Number), beforePretaken: false });
  });
  await sessionOpsInput.compact(sessions, id);
  const compact = q.inputs.at(-1)!.uuid!;
  q.emit({ type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "manual" } }, result());
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, compact)).toMatchObject({ beforePretaken: false, endedAt: expect.any(Number) }));
});

it("uses the pre-send Codex tree when its echo follows turn start and flags a truncated diff", async () => {
  const cwd = await repo();
  const { member, deliver, rpc, repos, sessions } = setup(cwd);
  rpc.on("thread/start", () => ({ ...threadStartResponse(), cwd }));
  const id = await member("codex");
  const turnId = (await deliver(id, "edit")).turnId!;
  for (let i = 0; i < 301; i++) writeFileSync(join(cwd, `edit-${i}.txt`), "new\n");
  const threadId = "thr_1";
  rpc.notify("turn/started", { threadId, turn: turn(turnId) });
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, turnId)?.beforePretaken).toBe(false));
  rpc.echo(turnId, rpc.calls("turn/start")[0]);
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, turnId)?.beforePretaken).toBe(true));
  rpc.notify("turn/completed", { threadId, turn: turn(turnId, "completed") });
  await wait(() => expect(repos.checkpoints.getCheckpoint(id, turnId)?.overlapUnknown).toBe(true));
  expect(repos.checkpoints.getCheckpoint(id, turnId)?.files).toHaveLength(300);
  expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.turnChanges[turnId]).toHaveLength(300);
});

it("waits for snapshots in linked worktrees before packing, and lets a different repo pack independently", async () => {
  const cwd = await repo();
  const other = await repo();
  const linked = join(folder(), "linked");
  await gitTools.addWorktree(cwd, linked, "linked");
  for (const dir of [cwd, other]) await git(dir, ["update-ref", "refs/terret/drop", "HEAD"]);
  const store = Store.open(":memory:");
  const checkpoints = new Checkpointer(new Repos(store), silentLogger);
  const capture = gitTools.captureCheckpoint;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const snapshot = vi.spyOn(gitTools, "captureCheckpoint").mockImplementation(async (...args) => { await gate; return capture(...args); });
  const pack = vi.spyOn(gitTools, "packRefs");
  try {
    const running = checkpoints.snapshot("session", linked);
    await wait(() => expect(snapshot).toHaveBeenCalledOnce());
    const remove = checkpoints.removeRefs(cwd, "refs/terret/drop");
    await checkpoints.removeRefs(other, "refs/terret/drop");
    expect(pack.mock.calls.map(([dir]) => dir)).toEqual([other]);
    expect((await git(other, ["show-ref", "refs/terret/drop"], { allowFail: true }))).toBe("");
    expect((await git(cwd, ["show-ref", "refs/terret/drop"]))).toContain("refs/terret/drop");
    release();
    await Promise.all([running, remove]);
    expect(pack.mock.calls.map(([dir]) => dir)).toEqual([other, cwd]);
    expect((await git(cwd, ["show-ref", "refs/terret/drop"], { allowFail: true }))).toBe("");
  } finally {
    release();
    snapshot.mockRestore();
    pack.mockRestore();
    await checkpoints.drain("session");
    store.close();
  }
});

it("discovers repositories after Git init and reads the current branch and HEAD", async () => {
  const cwd = folder();
  const { sessions } = setup(cwd);
  const checkpointer = sessions.checkpoints;
  expect(await checkpointer.inRepo(cwd, async () => true)).toBeNull();
  await git(cwd, ["init", "-q", "-b", "main"]);
  expect(await checkpointer.inRepo(cwd, async () => true)).toBe(true);
  expect(await checkpointer.repo(cwd)).toMatchObject({ branch: "main", head: null });
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  await git(cwd, ["switch", "-c", "second"]);
  expect(await checkpointer.repo(cwd)).toMatchObject({ branch: "second", head: expect.any(String) });
});

it.each([true, false])("serializes native rewind with checkout work (Git %s)", async git => {
  const cwd = git ? await repo() : folder();
  const linked = git ? join(folder(), "linked") : cwd;
  if (git) await gitTools.addWorktree(cwd, linked, "linked");
  const { repos, sessions } = setup(cwd);
  const checkpoints = sessions.checkpoints;
  let release!: () => void, enter!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const order: string[] = [];
  const native = { rewindFiles: async () => {
    order.push("rewind");
    return { source: "native" as const, canRewind: true, filesChanged: [] };
  } };
  const first = checkpoints.restoreFiles(linked, async () => {
    order.push("first");
    enter();
    await gate;
    order.push("released");
  });
  await entered;
  const restore = rewindTurnFiles(repos, checkpoints, cwd, "s", "t", [], native, true, () => { order.push("idle"); });
  try {
    expect(order).toEqual(["first"]);
  } finally {
    release();
    await first;
  }
  expect(await restore).toMatchObject({ canRewind: true, source: "native" });
  expect(order).toEqual(["first", "released", "idle", "rewind"]);
});

it("pins the original after snapshot on replay and counts signs at the start of source lines", async () => {
  const cwd = await repo();
  const { member, repos, sessions } = setup(cwd);
  const id = await member();
  const file = join(cwd, "signs.txt");
  writeFileSync(file, "--original\n");
  const before = await sessions.checkpoints.snapshot(id, cwd);
  repos.checkpoints.setCheckpointBefore(id, "turn", before!, 1, false, null, cwd);
  writeFileSync(file, "++replacement\n");
  const first = await sessions.checkpoints.finish(id, cwd, "turn");
  expect(first?.files).toMatchObject([{ path: file, added: 1, removed: 1 }]);
  const original = repos.checkpoints.getCheckpoint(id, "turn");
  writeFileSync(file, "later work\n");
  expect(await sessions.checkpoints.finish(id, cwd, "turn")).toBeNull();
  expect(repos.checkpoints.getCheckpoint(id, "turn")).toEqual(original);
});
