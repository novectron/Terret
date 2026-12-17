import { useRef, useState } from "react";
import { errorText } from "../../shared/error-text.ts";

export function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const running = useRef<symbol | undefined>(undefined);
  const cancel = () => { running.current = undefined; setPending(false); };
  const reset = () => setError("");
  async function act(run: () => Promise<unknown>, onError?: (error: unknown) => void) {
    if (running.current) return;
    const request = running.current = Symbol();
    setPending(true);
    reset();
    try { await run(); }
    catch (error) {
      if (running.current === request) {
        if (onError) onError(error);
        else setError(errorText(error));
      }
    } finally { if (running.current === request) cancel(); }
  }
  return { pending, error, act, reset, setError, cancel };
}
