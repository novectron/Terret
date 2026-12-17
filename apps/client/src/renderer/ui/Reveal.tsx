import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";

/** Keep only the closing presentation mounted. Focus and hit testing follow open immediately. */
export function useExitPresence(open: boolean, ref: RefObject<HTMLElement | null>) {
  const [present, setPresent] = useState(open);
  useLayoutEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const transitions = ref.current?.getAnimations().filter(animation => animation instanceof CSSTransition);
    if (!transitions?.length) {
      setPresent(false);
      return;
    }
    let closing = true;
    void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
      if (closing) setPresent(false);
    });
    return () => { closing = false; };
  }, [open, ref]);
  return open || present;
}

export function Reveal({ open, className = "", children, ...props }: Omit<ComponentProps<"div">, "children"> & {
  open?: boolean; children: ReactNode | (() => ReactNode);
}) {
  const ref = useRef<HTMLDivElement>(null);
  const present = useExitPresence(open !== false, ref);
  if (!present) return null;
  return <div {...props} ref={ref} className={open === undefined ? className : "reveal " + className}
    inert={open === false}>{typeof children === "function" ? children() : children}</div>;
}
