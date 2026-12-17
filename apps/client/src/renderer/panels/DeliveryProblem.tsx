import { errorText } from "../../shared/error-text.ts";
import { DeliveryFailure, RpcError } from "@terret/protocol";

export function DeliveryProblem({ error }: { error: unknown }) {
  const failure = error instanceof RpcError ? DeliveryFailure.safeParse(error.data).data : undefined;
  return <>
    <p className="sheet-error" role="alert">{errorText(error)}</p>
    {failure && <details>
      <summary>{failure.output ? "Command output" : "Failure details"}</summary>
      <p>{failure.operation} · {failure.category}{failure.exitCode === null ? "" : " · Exit code " + failure.exitCode}</p>
      {failure.output && <pre className="diff-body selectable">{failure.output}</pre>}
    </details>}
  </>;
}
