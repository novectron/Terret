export function prefersReducedMotion() {
  return typeof document !== "undefined" && document.documentElement?.dataset.reducedMotion === "true";
}
