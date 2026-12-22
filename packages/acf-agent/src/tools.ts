import { raiseWhen } from "./guide.ts";

type Properties = Record<string, Record<string, unknown>>;
function input(properties: Properties, required: string[] = []) {
  return { type: "object" as const, properties, required, additionalProperties: false };
}

const string = { type: "string" };
const strings = { type: "array", items: string };
const boolean = { type: "boolean" };
import { decisionKinds, voteAnswers } from "./domain.ts";

type Args = Record<string, unknown>;
export type ToolCall = { op: string; args: Args };
type TranslationError = { error: { code: string; message: string } };
type Route = string | ((args: Args, turnThreads?: readonly string[], threadlessStart?: boolean) => ToolCall | TranslationError);
type ToolSpec = { description: string; inputSchema: ReturnType<typeof input> & Record<string, unknown>; route: Route };
const workTarget = input({ kind: { enum: ["task", "chunk", "review"] }, id: string }, ["kind", "id"]);
const criterion = input({ criterion: string, passed: boolean, evidence: string,
  findings: { ...strings, description: "Describe each problem or reuse its finding id on re-review." } }, ["criterion", "passed", "evidence"]);

/** One route per advertised tool. Only the host supplies turn context and replay keys. */
const toolMap = {
  send_message: {
    description: "Post to a thread or DM.",
    inputSchema: input({
      thread: string, text: string, needs_reply: boolean,
      refs: { ...strings, description: "Optional references: #42 in this thread, decision:<id>, #thread-name, or path:src/index.ts." },
    }, ["text"]),
    route({ needs_reply, ...message }, turnThreads, threadlessStart) {
      return { op: "messages.send", args: {
        ...message, needsReply: needs_reply, context: turnThreads && { turnThreads, ...(threadlessStart && { threadlessStart }) },
      } };
    },
  },
  read: {
    description: "Read threads, a task, a decision, a submission or its diff. For a diff, supply the revision or submission id. Omit file to list changed files, then request one listed path. Use checkout with your claimed review id to run checks in a detached copy.",
    inputSchema: {
      ...input({ kind: { enum: ["thread", "decision", "threads", "task", "submission", "diff", "checkout"] }, thread: string, id: string, file: string,
        after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1 } }, ["kind"]),
      oneOf: [
        { properties: { kind: { const: "thread" } }, required: ["thread"] },
        { properties: { kind: { enum: ["decision", "task", "submission", "diff", "checkout"] } }, required: ["id"] },
        { properties: { kind: { const: "threads" } } },
      ],
    },
    route({ kind, thread, after, limit, id, file }) {
      switch (kind) {
        case "thread": return { op: "messages.read", args: { thread, after, limit } };
        case "decision": return { op: "decisions.get", args: { id } };
        case "threads": return { op: "threads.list", args: {} };
        case "task": return { op: "tasks.get", args: { id } };
        case "submission": return { op: "submissions.get", args: { id } };
        case "checkout": return typeof id === "string" && id ? { op: "work.checkout", args: { id } } : invalidArgs("Supply your claimed review id.");
        case "diff": return typeof id === "string" && id && (file === undefined || typeof file === "string")
          ? { op: "work.diff", args: { id, file } } : invalidArgs("Supply the revision or submission id and optionally one file.");
        default: return invalidArgs("Choose thread, threads, decision, task, submission, diff or checkout for read.");
      }
    },
  },
  my_status: {
    description: "Show your roster, permissions, inbox, attention settings and Planning modes. New items reach you by delivery, even mid-turn, so don't call this to check for news.",
    inputSchema: input({}), route: "my_status",
  },
  set_attention: {
    description: "Follow a thread or change how it reaches you.",
    inputSchema: { ...input({ thread: string, follow: boolean, preference: { enum: ["wake", "steer", "wait", null] } }, ["thread"]),
      anyOf: [{ required: ["follow"] }, { required: ["preference"] }] },
    route: "set_attention",
  },
  create_thread: {
    description: "Start a named thread.",
    inputSchema: input({ name: string, members: { ...strings, description: "Participant IDs." } }, ["name"]),
    route: "threads.create",
  },
  raise: {
    description: ["Propose a decision.",
      ...decisionKinds.map(kind => `${kind}: ${raiseWhen[kind]}`)].join("\n"),
    inputSchema: {
      ...input({ kind: { enum: decisionKinds }, body: {
        description: [
          "The body for each kind:",
          "new_task: { title, acceptanceCriteria: string[], expectedPaths?: string[], dependencies?: task ids, requiredReviews?: number }.",
          "plan: { tasks: the new_task fields, each with an optional key that later tasks' dependencies can name; vote?: boolean }.",
          "change_task: { task, then any of title, acceptanceCriteria, expectedPaths, dependencies, requiredReviews }.",
          "dismiss_task: { task, reason }. join: { task }. chunks: { task, chunks: [{ title, expectedPaths? }] }.",
          "assign: { kind: 'task' | 'chunk' | 'review', id, agent (null releases), expectedOwner (null when unclaimed) }.",
          "role: { agent, role }. dispute: { finding }. goal: { text }. finish: { answer }.",
          "switch_mode: { scope: 'team' | 'thread', thread?: string, on: boolean }, where on: true starts Planning and false ends it.",
          "new_task and change_task can name affected agent ids in subjects. A body takes only its listed fields.",
        ].join(" "),
      } }, ["kind", "body"]),
      if: { properties: { kind: { const: "switch_mode" } } },
      then: { properties: { body: { oneOf: [
        input({ scope: { const: "team" }, on: boolean }, ["scope", "on"]),
        input({ scope: { const: "thread" }, thread: { ...string, minLength: 1 }, on: boolean }, ["scope", "thread", "on"]),
      ] } } },
    },
    route: "raise",
  },
  vote: {
    description: "Cast a ballot or rule as a single approver with yes or no. In a dispute, yes upholds the finding and no dismisses it.",
    inputSchema: input({ decision: string, answer: { enum: voteAnswers }, reason: string }, ["decision", "answer"]),
    route: "vote",
  },
  escalate: {
    description: "Send an open decision to the user.",
    inputSchema: input({ id: string }, ["id"]), route: "escalate",
  },
  claim: {
    description: "Claim a task, chunk, or dispute by id. For a review, claim the task id and use the returned review id.",
    inputSchema: input({ kind: { enum: ["task", "chunk", "review", "dispute"] }, id: string }, ["kind", "id"]), route: "claim",
  },
  release: {
    description: "Release your task, chunk or review by id.", inputSchema: workTarget, route: "release",
  },
  submit: {
    description: "Submit a task or chunk with the files you changed and a summary in text, or submit a review that judges every acceptance criterion in criteria. Put review findings in each criterion.",
    inputSchema: {
      ...input({ kind: { enum: ["task", "chunk", "review"] }, id: string, text: { ...string, description: "Summary of the submitted work." }, files: strings,
        criteria: { type: "array", items: criterion } }, ["kind", "id"]),
      oneOf: [
        { properties: { kind: { enum: ["task", "chunk"] } }, anyOf: [{ required: ["files"] }, { required: ["text"] }] },
        { properties: { kind: { const: "review" } }, required: ["criteria"] },
      ],
    }, route: "submit",
  },
} satisfies Record<string, ToolSpec>;

export type TeamToolName = keyof typeof toolMap;
export const teamTools = Object.entries(toolMap).map(([name, { description, inputSchema }]) => ({
  name: name as TeamToolName, description, inputSchema,
}));

function invalidArgs(message: string): TranslationError {
  return { error: { code: "invalid_args", message } };
}

export function mapToolCall(name: string, args: unknown, turnThreads?: readonly string[], threadlessStart?: boolean): ToolCall | TranslationError {
  if (!Object.hasOwn(toolMap, name)) {
    return { error: { code: "unknown_tool", message: `Unknown team tool "${name}".` } };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) return invalidArgs("Supply tool arguments as an object.");
  const spec: ToolSpec = toolMap[name as TeamToolName];
  const extra = Object.keys(args).find(key => !Object.hasOwn(spec.inputSchema.properties, key));
  if (extra !== undefined) return invalidArgs(`Unknown argument "${extra}" for ${name}.`);
  const fields = args as Args;
  return typeof spec.route === "string" ? { op: spec.route, args: fields } : spec.route(fields, turnThreads, threadlessStart);
}
