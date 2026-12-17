import { isFormAlreadySettledError, isFormNotFoundError, isPermissionNotFoundError,
  type FormAnswer, type FormInfo, type OpenCodeClient, type PermissionRequest } from "@opencode/client";
import { RequestNotPendingError, type HarnessEvent } from "@terret/harness-api";
import type { PendingRequest, QuestionAnswers, QuestionSpec, RequestResponse } from "@terret/protocol";
import { editChanges } from "./edits.ts";
import type { Turn } from "./events.ts";

function permission(data: PermissionRequest, turn: Turn): PendingRequest {
  const { id, source, action, metadata, resources } = data;
  const item = source && turn.items.get(source.messageID + ":tool:" + source.id);
  const base = { id, turnId: turn.id, itemId: item?.id ?? null, defaultToNo: false, reason: data.message ?? null,
    rememberedRule: data.save?.join("\n"),
    choices: [{ id: "allow", label: "Allow once" }, { id: "always", label: "Always allow" }, { id: "deny", label: "Deny" }] };
  if (action === "edit") {
    const tool = item?.kind === "tool" ? item : undefined;
    const changes = editChanges(tool?.input, metadata, resources);
    if (changes.length) {
      if (tool) turn.publish({ ...tool, changes });
      return { ...base, kind: "file_change", changes };
    }
  }
  return { ...base, kind: "tool", name: action, title: action, input: resources };
}

function questions(form: FormInfo): QuestionSpec[] {
  return form.fields.flatMap(field => {
    if (field.type === "external" || field.hidden) return [];
    const choices = field.type === "boolean" ? [{ label: "Yes" }, { label: "No" }]
      : "options" in field ? field.options ?? [] : [];
    return [{
      id: field.key, header: form.title, question: field.title ?? field.description ?? field.key,
      options: choices.map(c => ({ label: c.label, description: "description" in c ? c.description ?? "" : "" })),
      allowOther: !choices.length || ("custom" in field && field.custom === true),
      multiSelect: field.type === "multiselect", secret: false,
    }];
  });
}

function formAnswer(form: FormInfo, answers: QuestionAnswers) {
  const result: FormAnswer = Object.create(null);
  for (const field of form.fields) {
    if (field.type === "external" || field.hidden) continue;
    const values = answers[field.key];
    if (!values?.length) continue;
    const value = values[0]!;
    if (field.type === "integer" || field.type === "number") {
      if (!Number.isFinite(Number(value))) throw new Error("Enter a number.");
      result[field.key] = Number(value);
    } else if (field.type === "boolean") result[field.key] = value === "Yes";
    else {
      const resolved = values.map(v => field.options?.find(o => o.label === v)?.value ?? v);
      result[field.key] = field.type === "multiselect" ? resolved : resolved[0]!;
    }
  }
  return result;
}

export class Requests {
  private readonly pending = new Map<string, FormInfo | PermissionRequest>();
  private readonly emit: (event: HarnessEvent) => void;

  constructor(emit: (event: HarnessEvent) => void) {
    this.emit = emit;
  }

  open(data: FormInfo | PermissionRequest, turn: Turn) {
    if (this.pending.has(data.id)) return;
    const request: PendingRequest = "fields" in data
      ? { id: data.id, turnId: turn.id, itemId: null, defaultToNo: false, reason: null, kind: "question", questions: questions(data) }
      : permission(data, turn);
    this.pending.set(data.id, data);
    this.emit({ type: "request.opened", request });
  }

  get waiting() { return this.pending.size > 0; }

  resolve(id: string) {
    if (this.pending.delete(id)) this.emit({ type: "request.resolved", requestId: id });
  }

  reconcile(current: (PermissionRequest | FormInfo)[], turn?: Turn) {
    for (const id of this.pending.keys()) if (!current.some(r => r.id === id)) this.resolve(id);
    if (turn) for (const request of current) this.open(request, turn);
  }

  async respond(api: OpenCodeClient, id: string, response: RequestResponse) {
    const request = this.pending.get(id);
    if (!request) throw new RequestNotPendingError(id);
    const { sessionID } = request;
    try {
      if ("fields" in request) {
        if (response.kind === "answers")
          await api.session.form.reply({ sessionID, formID: id, answer: formAnswer(request, response.answers) });
        else await api.session.form.cancel({ sessionID, formID: id });
      } else {
        const choice = response.kind === "decision" ? response.decision : response.kind === "approval_choice" ? response.id : null;
        await api.permission.reply({ sessionID, requestID: id, decision: choice === "allow" ? "once" : choice === "always" ? "always" : "reject",
          message: response.kind === "decision" ? response.message : undefined });
      }
    } catch (error) {
      if (!isPermissionNotFoundError(error) && !isFormNotFoundError(error) && !isFormAlreadySettledError(error)) throw error;
      this.resolve(id);
      throw new RequestNotPendingError(id);
    }
    this.resolve(id);
  }
}
