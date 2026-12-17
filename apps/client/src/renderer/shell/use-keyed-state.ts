import { useState } from "react";

export function useKeyedState<T>(key: unknown, initial: T) {
  const [state, setState] = useState({ key, value: initial });
  if (state.key !== key) setState({ key, value: initial });
  const set = (value: T) => setState(current =>
    current.key === key && !Object.is(current.value, value) ? { key, value } : current);
  return [state.key === key ? state.value : initial, set] as const;
}
