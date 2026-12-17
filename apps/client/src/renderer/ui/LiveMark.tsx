import "./live-mark.css";

/** Marks work going on right here in the open chat. WorkingIndicator stands for a whole chat or agent in a list. */
export function LiveMark() {
  return <svg className="live-mark" viewBox="-12 -12 24 24" aria-hidden="true">
    {Array.from({ length: 6 }, (_, i) => <circle key={i} r={2.1} />)}
  </svg>;
}
