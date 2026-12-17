import { useState, type ReactNode } from "react";
import { useDisplayPath } from "./path-display.ts";
import { Button, PathText } from "./primitives.tsx";

function Disclosure({ label, message, value, preview, show, hide, confirm }: {
  label: string; message: string; value: ReactNode; preview?: ReactNode;
  show: string; hide: string; confirm: string;
}) {
  const [state, setState] = useState<"hidden" | "confirm" | "visible">("hidden");
  const visible = state === "visible";
  return <span>
    {visible ? value : preview}
    {state === "confirm" ? <span role="group" aria-label={"Show " + label + " confirmation"}>
      <span>{message}</span>
      <Button autoFocus onClick={() => setState("hidden")}>Cancel</Button>
      <Button variant="gray" onClick={() => setState("visible")}>{confirm}</Button>
    </span> : <Button variant={visible || preview ? "plain" : "gray"} onClick={() => setState(visible ? "hidden" : "confirm")}>
      {visible ? hide : show}
    </Button>}
  </span>;
}

/** A new value requires fresh consent. */
export function PrivateValue({ value, harness, compactLabel }: { value: string; harness: string; compactLabel?: boolean }) {
  return <Disclosure key={JSON.stringify([harness, value])} label="account" value={value}
    show={compactLabel ? "Show…" : "Show account"} hide={compactLabel ? "Hide" : "Hide account"} confirm="Show"
    message={"Show the account signed in to " + harness + "? Its email address will be visible on screen."} />;
}

export function PrivatePath({ path }: { path: string }) {
  const display = useDisplayPath(true);
  const abbreviated = display(path);
  if (abbreviated === path) return <PathText path={path} />;
  return <Disclosure key={path} label="full path" preview={<PathText path={abbreviated} />} value={<PathText path={path} />}
    show="Show full path…" hide="Hide full path" confirm="Show full path"
    message="The full path may show your Windows account name." />;
}
