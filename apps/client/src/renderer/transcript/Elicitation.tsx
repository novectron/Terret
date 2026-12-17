import { useAction } from "../ui/use-action.ts";
import { McpBrowserUrl, readMcpAnswers, readMcpForm, type McpField, type PendingRequest, type RequestResponse } from "@terret/protocol";
import { useState, type FormEvent } from "react";
import { Button } from "../ui/primitives.tsx";

function defaultValue({ choices, spec }: McpField) {
  if (!choices) return String(spec.default ?? "");
  const index = choices.findIndex(o => o.value === spec.default);
  return index < 0 ? "" : String(index);
}

function Field({ field, disabled }: { field: McpField; disabled: boolean }) {
  const { name, spec, required, choices } = field;
  const props = { name, required, disabled, className: "request-input" };
  const format = "format" in spec ? spec.format : undefined;
  const selected = defaultValue(field);
  const min = "minLength" in spec ? spec.minLength : undefined;
  const max = "maxLength" in spec ? spec.maxLength : undefined;
  const lengthHint = min !== undefined && max !== undefined ? `${min}–${max} characters`
    : min !== undefined ? `At least ${min} characters` : max !== undefined ? `Up to ${max} characters` : undefined;
  return (
    <label className="question">
      <span>{spec.title || name}{required ? " (required)" : ""}</span>
      {spec.description && <span className="request-reason">{spec.description}</span>}
      {lengthHint && <span className="request-reason">{lengthHint}</span>}
      {spec.type === "boolean" && !choices ? (
        <select {...props} defaultValue={selected}>
          <option value="">{required ? "Choose…" : "Unanswered"}</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      ) : choices ? (
        <select {...props} defaultValue={selected}>
          <option value="">Choose…</option>
          {choices.map((o, i) => <option key={i} value={i}>{o.label}</option>)}
        </select>
      ) : spec.type === "number" || spec.type === "integer" ? (
        <input {...props} type="number" step={spec.type === "integer" ? 1 : "any"}
          min={spec.type === "integer" && spec.minimum !== undefined ? Math.ceil(spec.minimum) : spec.minimum}
          max={spec.maximum} defaultValue={spec.default} />
      ) : (
        <input {...props} type={format === "uri" ? "url" : format === "date-time" ? "text" : format ?? "text"}
          placeholder={format === "date-time" ? "YYYY-MM-DDThh:mm:ss±hh:mm" : undefined} defaultValue={String(spec.default ?? "")} />
      )}
    </label>
  );
}

type Props = {
  titleId?: string;
  request: Extract<PendingRequest, { kind: "mcp_elicitation" }>;
  busy: boolean;
  onRespond(response: RequestResponse): void;
};

export function Elicitation({ request, busy, onRespond, titleId }: Props) {
  const [error, setError] = useState("");
  const fields = request.mode === "form" ? readMcpForm(request.schema) : null;
  const link = useAction();
  const url = request.mode === "url" ? McpBrowserUrl.safeParse(request.url).data : undefined;
  const supported = !!fields || !!url;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !supported) return;
    if (!fields) return onRespond({ kind: "elicitation", action: "accept" });
    const result = readMcpAnswers(fields, new FormData(event.currentTarget));
    if ("error" in result) {
      setError(result.error);
      return;
    }
    onRespond({ kind: "elicitation", action: "accept", content: result.content });
  };
  return (
    <form className="elicitation-form" onSubmit={submit} onChange={() => setError("")}>
      <div className="request-head">
        <div className="request-title" id={titleId}>{request.server} needs your input</div>
      </div>
      <p className="request-reason selectable">{request.message}</p>
      {fields?.map(field => <Field key={field.name} field={field} disabled={busy} />)}
      {url && <Button variant="gray" disabled={busy || link.pending} onClick={() => void link.act(() => window.terret.openExternal(url))}>Open link</Button>}
      {!supported && <p className="request-reason">Terret can’t display this request.</p>}
      {(error || link.error) && <p className="request-reason sheet-error" role="alert">{error || link.error}</p>}
      <div className="request-actions">
        {supported && <Button disabled={busy} onClick={() => onRespond({ kind: "elicitation", action: "cancel" })}>Cancel</Button>}
        <Button disabled={busy} onClick={() => onRespond({ kind: "elicitation", action: "decline" })}>Decline</Button>
        {supported && <Button type="submit" variant="filled" disabled={busy}>{url ? "Done" : "Submit"}</Button>}
      </div>
    </form>
  );
}
