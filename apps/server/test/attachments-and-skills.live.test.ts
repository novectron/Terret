import { folderKey, insideFolder } from "@terret/platform";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { type PersistenceHandle } from "@terret/harness-api";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { UserInput, type CodeReview, type HarnessCatalog, type SessionEvent } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { saveAttachment } from "../../client/src/main/attachments.ts";
import { parseDiffLines, reviewComment } from "../../client/src/renderer/ui/diff-lines.ts";
import { emptyDraft, selectCommand } from "../../client/src/renderer/shell/composer-input.ts";
import { buildInput } from "../../client/test/harness-fixture.ts";
import type { ReviewStartParams, TurnStartParams } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { CodexRpc } from "../../../packages/harness-codex/src/rpc.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

const clis = ["claude", "codex"] as const;
type Cli = typeof clis[number];
const wait = { timeout: 240_000, interval: 200 };
const author = ["-c", "user.name=Attachments and skills", "-c", "user.email=attachments@example.invalid"];
const base = "refs/heads/main";
const echo = "Answer with only the word $ARGUMENTS and nothing else.";
const skillName = "attachments-read-word";
const skillFile = join(".agents", "skills", skillName, "SKILL.md");

function write(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

async function seed(cwd: string, cli: Cli) {
  mkdirSync(cwd);
  await git(cwd, ["init", "-qb", "main"]);
  write(join(cwd, "sum.mjs"), "export const sum = (a, b) => a + b;\n");
  write(join(cwd, "sum.test.mjs"), 'import assert from "node:assert/strict";\nimport { sum } from "./sum.mjs";\nassert.equal(sum(2, 3), 5);\n');
  if (cli === "claude") write(join(cwd, ".claude", "commands", "echo-word.md"), echo);
  else write(join(cwd, skillFile), `---\nname: ${skillName}\ndescription: Return the Attachments and skills verification word when requested.\n---\nAnswer with only the word TOPAZ and nothing else.\n`);
  await git(cwd, ["add", "."]);
  await git(cwd, [...author, "commit", "--no-gpg-sign", "-qm", "Seed"]);
  await git(cwd, ["switch", "-qc", "topic"]);
  write(join(cwd, "branch.txt"), "OAK\nELM\n");
  await git(cwd, ["add", "--", "branch.txt"]);
  await git(cwd, [...author, "commit", "--no-gpg-sign", "-qm", "Add branch words"]);
  write(join(cwd, "sum.mjs"), "export const sum = (a, b) => a - b;\n");
  await git(cwd, ["add", "--", "sum.mjs"]);
  write(join(cwd, "working.txt"), "GOLD\nSILVER\n");
}

class LiveRun {
  readonly root = realpathSync(mkdtempSync(join(homedir(), "terret-attachments-live-")));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  readonly owned = { claude: new Map<string, PersistenceHandle>(), codex: new Map<string, PersistenceHandle>() };
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  readonly claudeInputs = new Map<string, SDKUserMessage>();
  readonly wire = vi.spyOn(CodexRpc.prototype, "request");
  claudeQuery?: Query;
  checkingReview = false;
  adapter!: ClaudeHarness | CodexHarness;
  server!: TerretServer;
  client!: TerretClient;
  sessionId!: string;
  nativeId!: string;

  guard(cli: Cli, id: string) {
    if (!this.owned[cli].has(id)) {
      const error = `Refusing to change unowned ${cli} conversation ${id}`;
      this.guardFailures.push(error);
      throw new Error(error);
    }
    return id;
  }

  async *observeClaude(input: AsyncIterable<SDKUserMessage>) {
    for await (const message of input) {
      if (this.checkingReview) {
        // Check the outbound command before the SDK can execute any options.
        expect(message.message.content).toEqual([{ type: "text", text: "/code-review low" }]);
      }
      if (message.uuid) this.claudeInputs.set(message.uuid, message);
      yield message;
    }
  }

  async start(cli: Cli) {
    const ctx = { log() {} };
    const h = this.adapter = cli === "claude" ? new ClaudeHarness(ctx, {
      query: ({ prompt, options }) => this.claudeQuery = query({ prompt: this.observeClaude(prompt), options }),
    }) : new CodexHarness(ctx);
    const create = h.createSession.bind(h), resume = h.resumeSession.bind(h);
    const rename = h.history.rename.bind(h), archive = h.history.archive.bind(h), remove = h.history.delete.bind(h);
    h.createSession = async config => {
      expect(insideFolder(this.root, config.cwd)).toBe(true);
      const session = await create(config);
      const handle = session.handle();
      this.owned[cli].set(handle.nativeId, handle);
      return session;
    };
    h.resumeSession = async (handle, config) => {
      this.guard(cli, handle.nativeId);
      const session = await resume(handle, config);
      const next = session.handle();
      if (cli === "codex" && config.mayStartFresh) this.owned.codex.set(next.nativeId, next);
      else this.guard(cli, next.nativeId);
      return session;
    };
    h.history.rename = (handle, title) => { this.guard(cli, handle.nativeId); return rename(handle, title); };
    h.history.archive = (handle, archived) => { this.guard(cli, handle.nativeId); return archive(handle, archived); };
    h.history.delete = handle => { this.guard(cli, handle.nativeId); return remove(handle); };

    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: [h] });
    await this.server.start();
    this.client = new TerretClient({ url: `ws://127.0.0.1:${this.server.port}`, token: this.server.token,
      client: { kind: "test", name: "Attachments and skills live" }, requestTimeoutMs: wait.timeout });
    await this.client.connect();
    const probe = await this.client.request("harness.probe", { harness: cli });
    this.report.version = probe.version;
    expect(probe.version, probe.error ?? cli).toBeTruthy();
    const project = await this.client.request("project.add", { path: this.cwd });
    const catalog = await this.client.request("harness.catalog", { harness: cli, cwd: this.cwd });
    const models = catalog.models;
    const model = cli === "claude"
      ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + " " + m.label))
      : models.find(m => /-nano\b/.test(m.id)) ?? models.find(m => /-luna\b/.test(m.id)) ?? models.find(m => /-mini\b/.test(m.id));
    if (!model) throw new Error(`No inexpensive ${cli} model in the catalog`);
    const draft = { model: model.id, effort: "low", mode: cli === "claude" ? "default" as const : "read-only" as const };
    this.report.draft = draft;
    this.sessionId = (await this.client.request("session.create", { harness: cli, projectId: project.id, workspace: "local", draft })).id;
    this.nativeId = await vi.waitUntil(async () => {
      const { summary, view } = await this.read();
      if (view.status === "error" || view.status === "closed") throw new Error(view.statusMessage ?? view.status);
      return view.status === "idle" && summary.nativeId && this.guard(cli, summary.nativeId);
    }, wait);
    return catalog;
  }

  read() { return this.client.request("session.subscribe", { sessionId: this.sessionId }); }

  lastCodexTurn() {
    const calls = this.wire.mock.calls.filter(([method]) => method === "turn/start").map(([, p]) => p as TurnStartParams);
    const turn = calls.findLast(p => p.threadId === this.nativeId);
    if (!turn) throw new Error("No turn/start for this Codex thread");
    return turn;
  }

  /** Review has no turn id in its RPC result. Subscribe before dispatch, even for very short turns. */
  async turn(action: { input: UserInput } | { review: CodeReview }) {
    const sessionId = this.sessionId;
    const events: SessionEvent[] = [];
    const off = this.client.on("session.event", e => { if (e.sessionId === sessionId) events.push(e.event); });
    try {
      const sent = "review" in action
        ? await this.client.request("session.review", { sessionId, ...action })
        : await this.client.request("session.send", { sessionId, ...action });
      const start = await vi.waitUntil(() => events.find(e => e.type === "turn.started"), wait);
      const turnId = start.turnId;
      if ("turnId" in sent) expect(sent.turnId).toBe(turnId);
      const answered = new Set<string>();
      const end = await vi.waitUntil(() => {
        const pending = events.find(e => e.type === "request.opened" && e.request.turnId === turnId && !answered.has(e.request.id));
        if (pending?.type === "request.opened") {
          const request = pending.request;
          // A review may ask to run Git in the test's own project (for example `cd <project> && git diff`).
          // Allow exactly that once; anything else is still unexpected.
          const ownGit = "review" in action && request.kind === "command" && /\bgit\b/.test(request.command ?? "")
            && (!request.cwd || insideFolder(this.root, realpathSync(request.cwd)));
          if (!ownGit) throw new Error(`Unexpected ${request.kind}: ${request.reason}`);
          answered.add(request.id);
          void this.client.request("session.respond", { sessionId, requestId: request.id, response: { kind: "decision", decision: "allow" } });
          (this.report.reviewApprovals ??= []) as unknown[];
          (this.report.reviewApprovals as unknown[]).push(request.command);
          return false;
        }
        return events.find((e): e is Extract<SessionEvent, { type: "turn.completed" }> => e.type === "turn.completed" && e.turnId === turnId);
      }, wait);
      expect(end.outcome, end.error ?? turnId).toBe("completed");
      const view = await vi.waitUntil(async () => {
        const { view } = await this.read();
        return view.status === "idle" && !view.activeTurnId && view;
      }, wait);
      const items = view.items.filter(i => i.turnId === turnId);
      const reply = items.filter(i => i.kind === "assistant_message").at(-1)?.text.trim();
      return { turnId, reply, items };
    } finally { off(); }
  }
}

async function selectedLines(f: LiveRun, cli: Cli, cached: string) {
  const ref = { sessionId: f.sessionId };
  expect((await f.client.request("diff.bases", ref))?.refs).toContain(base);
  for (const [kind, file, first, second] of [
    ["base", "branch.txt", "OAK", "ELM"], ["index", "working.txt", "GOLD", "SILVER"],
  ] as const) {
    const target = kind === "base" ? { kind, ref: base } : { kind };
    const { files } = await f.client.request("diff.workingTree", { ...ref, target });
    const paths = files.map(change => basename(change.path));
    if (kind === "base") expect(paths).toEqual(expect.arrayContaining(["branch.txt", "sum.mjs", "working.txt"]));
    else expect(paths).toEqual(["working.txt"]);
    const change = files.find(change => basename(change.path) === file);
    const { lines } = parseDiffLines(change?.diff ?? "");
    const added = lines.filter(line => line.kind === "add");
    expect(added.map(l => l.text)).toEqual([first, second]);
    const comment = reviewComment(lines, { side: "new", anchor: added[0]!.id, end: added[1]!.id }, file);
    if (!comment) throw new Error("Empty line selection");
    const input = buildInput({ ...emptyDraft, reviewComments: [{ ...comment, id: "review" }],
      text: "Answer with only the second quoted line, exactly. Omit the quote marker and line number. Output only the word." }, cli);
    // The Terret's job: send both lines with the file and line numbers. Check that in the text itself.
    const sent = JSON.stringify(input);
    expect(sent).toContain(file);
    for (const word of [first, second]) expect(sent).toContain(word);
    const { reply } = await f.turn({ input: UserInput.parse(input) });
    // The model saw the quote. Which line it picks when counting varies (Haiku once answered the first).
    expect([first, second]).toContain(reply);
    expect(await git(f.cwd, ["diff", "--cached"])).toBe(cached);
    f.report[kind + "Selection"] = { label: comment.label, reply };
  }
}

async function reviews(f: LiveRun, cli: Cli, catalog: HarnessCatalog) {
  f.report.reviewActionShown = catalog.nativeReview === true;
  if (cli === "claude") {
    const commands = await f.claudeQuery!.supportedCommands();
    const listed = commands.some(c => c.name === "code-review" && c.builtin !== false);
    f.report.codeReviewListed = listed;
    expect(catalog.nativeReview).toBe(listed);
    expect(listed, "Claude supportedCommands() must list /code-review").toBe(true);
    f.checkingReview = true;
    try {
      const { turnId, reply } = await f.turn({ review: { harness: cli, effort: "low", target: { type: "currentDiff" } } });
      const content = f.claudeInputs.get(turnId)?.message.content;
      expect(content).toEqual([{ type: "text", text: "/code-review low" }]);
      expect(reply).toBeTruthy();
      f.report.currentDiff = { turnId, reply };
    } finally { f.checkingReview = false; }
    return;
  }
  expect(catalog.nativeReview).toBe(true);
  const sha = (await git(f.cwd, ["rev-parse", "HEAD"])).trim();
  for (const target of [{ type: "uncommittedChanges" }, { type: "baseBranch", branch: base }, { type: "commit", sha },
    { type: "custom", instructions: "Review only the local change to sum.mjs for arithmetic correctness." }] as const) {
    const offset = f.wire.mock.calls.length;
    const { turnId, reply } = await f.turn({ review: { harness: cli, target } });
    const requests = f.wire.mock.calls.slice(offset).filter(([method]) => method === "review/start").map(([, p]) => p as ReviewStartParams);
    expect(requests.filter(p => p.threadId === f.nativeId).map(p => p.target)).toEqual([expect.objectContaining(target)]);
    if (target.type === "uncommittedChanges") {
      expect(reply).toMatch(/subtract|subtraction|a\s*-\s*b|difference|minus/i);
    }
    f.report[target.type] = { turnId, reply };
  }
}

async function commands(f: LiveRun, cli: Cli, catalog: HarnessCatalog) {
  const { commands } = catalog;
  if (cli === "codex") {
    const skills = commands.filter(c => c.kind === "skill" && c.path);
    const own = skills.find(c => c.name === skillName && folderKey(c.path!) === folderKey(join(f.cwd, skillFile)));
    const skill = own ?? skills[0];
    if (!skill) throw new Error("No selectable Codex skill in the installed catalog");
    const picked = selectCommand(emptyDraft, skill, f.cwd);
    const args = own ? "Return the verification word specified in the skill. Output only that word."
      : "This is a read-only selection check. Take no actions. Answer with only the word READY and nothing else.";
    const input = buildInput({ ...picked, text: picked.text + args }, cli, commands, false, f.cwd);
    const { reply } = await f.turn({ input: UserInput.parse(input) });
    expect(f.lastCodexTurn().input).toContainEqual({ type: "skill", name: skill.name, path: skill.path });
    if (own) expect(reply).toBe("TOPAZ");
    f.report.skill = { name: skill.name, source: own ? "project" : "catalog", reply };
  }
  // Codex reads saved prompts only from its home folder. The test never writes there or copies its login,
  // so the Codex prompt is covered by unit tests (prompt-arguments) rather than live.
  if (cli === "codex") { f.report.savedPrompt = "not run live: Codex prompts live in the real Codex home"; return; }
  const name = "echo-word";
  const command = commands.find(c => c.name === name);
  if (!command) throw new Error(`Missing /${name} in the ${cli} catalog`);
  const picked = selectCommand(emptyDraft, command, f.cwd);
  const input = buildInput({ ...picked, text: picked.text + "BLUE" }, cli, commands, false, f.cwd);
  expect(input).toEqual([{ type: "text", text: cli === "claude" ? "/echo-word BLUE" : echo.replace("$ARGUMENTS", "BLUE") }]);
  const { reply } = await f.turn({ input: UserInput.parse(input) });
  expect(reply).toBe("BLUE");
  f.report.savedPrompt = { name, reply };
}

/** ASCII objects keep PDF cross-reference offsets equal to string offsets. */
function wordPdf(word: string) {
  const stream = `BT /F1 18 Tf 40 100 Td (${word}) Tj ET\n`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${stream.length} >>\nstream\n${stream}endstream`];
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f \n"];
  for (const [i, obj] of objects.entries()) {
    offsets.push(pdf.length.toString().padStart(10, "0") + " 00000 n \n");
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const xref = pdf.length;
  return Buffer.from(pdf + `xref\n0 6\n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "ascii");
}

async function documents(f: LiveRun, cli: Cli) {
  const status = () => git(f.cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  const before = await status();
  for (const [name, mime, word, bytes] of [
    ["page.pdf", "application/pdf", "ORCHID", wordPdf("ORCHID")],
    ["note.txt", "text/plain", "MARBLE", Buffer.from("MARBLE\n")],
  ] as const) {
    const document = await saveAttachment(f.dataDir, bytes, name, mime);
    expect(insideFolder(f.cwd, document.path)).toBe(false);
    const input = buildInput({ ...emptyDraft, attachments: [{ id: "chip-1", part: document }],
      text: "Read the attached document. Answer with only the single word it contains and nothing else." }, cli);
    const { turnId, items, reply } = await f.turn({ input: UserInput.parse(input) });
    expect(reply).toBe(word);
    expect(items.filter(i => i.kind === "user_message").flatMap(i => i.input)).toContainEqual(expect.objectContaining(document));
    if (cli === "claude") {
      expect(f.claudeInputs.get(turnId)?.message.content).toContainEqual({
        type: "document", title: name, source: mime === "application/pdf"
          ? { type: "base64", media_type: mime, data: bytes.toString("base64") }
          : { type: "text", media_type: mime, data: bytes.toString() },
      });
    } else {
      const mention = f.lastCodexTurn().input.find(p => p.type === "mention");
      if (!mention) throw new Error("No Codex document mention");
      expect(mention.name).toBe(name);
      expect(folderKey(dirname(mention.path))).toBe(folderKey(join(f.cwd, ".terret-attachments")));
      expect(readFileSync(mention.path)).toEqual(bytes);
      const ignored = await git(f.cwd, ["check-ignore", "-v", "--", mention.path]);
      expect(ignored).toContain(".terret-attachments/.gitignore:");
      expect(await status()).toBe(before);
    }
    f.report[name] = { turnId, reply };
  }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Attachments and skills live", () => {
  it.each(clis)("checks diff comments, code review, commands and documents on %s", async cli => {
    const f = new LiveRun(), started = performance.now();
    try {
      await seed(f.cwd, cli);
      const cached = await git(f.cwd, ["diff", "--cached"]);
      expect(cached).toContain("a - b");
      const catalog = await f.start(cli);
      await selectedLines(f, cli, cached);
      await reviews(f, cli, catalog);
      await commands(f, cli, catalog);
      await documents(f, cli);
      expect(await git(f.cwd, ["diff", "--cached"])).toBe(cached);
    } catch (err) {
      f.report.error = String(err);
      throw err;
    } finally {
      const errors: unknown[] = [];
      f.wire.mockRestore();
      try { f.client?.close(); } catch (err) { errors.push(err); }
      try { if (f.server) await stopTestServer(f.server, f.dataDir); } catch (err) { errors.push(err); }
      for (const handle of f.owned[cli].values()) {
        try { await f.adapter.history.delete(handle); } catch (err) { errors.push(err); }
      }
      try { await f.adapter?.dispose(); } catch (err) { errors.push(err); }
      try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (err) { errors.push(err); }
      errors.push(...f.guardFailures);
      console.info(JSON.stringify({ cli, ...f.report, owned: [...f.owned[cli].keys()], cleanupErrors: errors.map(String),
        wallSeconds: Math.round((performance.now() - started) / 1000) }, null, 1));
      if (errors.length) throw new AggregateError(errors, `Attachments and skills cleanup or ownership check failed: ${errors.join(", ")}`);
    }
  }, 3_600_000);
});
