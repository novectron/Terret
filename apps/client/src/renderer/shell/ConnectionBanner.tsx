import { useShallow } from "zustand/react/shallow";
import { connect, useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";

export function ConnectionBanner() {
  const { state, error, draftError } = useConnection(useShallow(s => ({ state: s.state, error: s.error, draftError: s.draftError })));
  if (state === "open") return draftError ? <div className="banner" role="status" data-state="error">
    <span>Could not save drafts. Retrying. {draftError}</span>
  </div> : null;
  const message =
    state === "starting"
      ? "Starting the Terret server…"
      : state === "reconnecting"
        ? "Lost connection to the server. Reconnecting…"
        : `Not connected${error ? `: ${error}` : ""}`;
  return (
    <div className="banner" role="status" data-state={state === "closed" ? "error" : "info"}>
      <span>{message}</span>
      {state === "closed" && (
        <Button variant="gray" onClick={() => void connect()}>
          Retry
        </Button>
      )}
    </div>
  );
}
