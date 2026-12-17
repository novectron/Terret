import { z } from "zod";
import { PullRequestRepository } from "./code-review.ts";

export const ScriptName = z.enum(["dev", "test", "build"]);
export type ScriptName = z.infer<typeof ScriptName>;
export const ProjectScripts = z.partialRecord(ScriptName, z.string().trim().min(1).max(8000).regex(/^[^\0]+$/));
export type ProjectScripts = z.infer<typeof ProjectScripts>;
const ProjectRef = z.object({ projectId: z.string().min(1) });
const Session = z.object({ sessionId: z.string().min(1) });
const File = z.object({ path: z.string().min(1), line: z.number().int().positive().default(1) });
export const FileLocation = z.union([
  Session.extend({ ...File.shape, childId: z.string().min(1).optional() }).strict(),
  ProjectRef.extend(File.shape).strict(),
]);

const Remote = z.string().min(1);
const Branch = z.string().min(1);
const Checkout = Session.extend({ remote: Remote, branch: Branch, head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  destination: Branch, targetId: z.string().min(1) });
const Status = z.object({
  branch: Branch.nullable(), head: z.string().nullable(), remotes: z.array(Remote), remote: Remote.nullable(),
  destination: Branch.nullable(), targetId: z.string().nullable(), tracks: z.boolean(), published: z.boolean(),
  ahead: z.int().nonnegative().nullable(), behind: z.int().nonnegative().nullable(), github: z.boolean(),
});
const PR = z.object({ url: z.url({ protocol: /^https$/ }), number: z.int().positive() });
export const ProjectToolMethods = {
  "files.list": {
    params: z.object({ root: z.union([Session.strict(), ProjectRef.strict()]), directory: z.string().default(""),
      query: z.string().trim().optional(), refresh: z.boolean().optional() }),
    result: z.object({ entries: z.array(z.object({ path: z.string(), directory: z.boolean() })), truncated: z.boolean() }),
  },
  "project.scripts": { params: ProjectRef, result: z.object({ saved: ProjectScripts, suggested: ProjectScripts }) },
  "project.setScripts": { params: ProjectRef.extend({ scripts: ProjectScripts }), result: ProjectScripts },
  "git.status": { params: Session.extend({ remote: Remote.optional() }), result: Status.nullable() },
  "git.fetch": { params: Checkout, result: Status },
  "git.push": { params: Checkout, result: Status },
  "git.pull": { params: Checkout, result: Status },
  "git.pullRequest": {
    params: Checkout,
    result: z.object({ repository: PullRequestRepository, base: Branch, title: z.string(), body: z.string(), existing: PR.nullable() }),
  },
  "git.createPullRequest": {
    params: Checkout.extend({ repository: PullRequestRepository, base: Branch, title: z.string().trim().min(1).max(256),
      body: z.string().max(65536), draft: z.boolean() }),
    result: PR,
  },
};
