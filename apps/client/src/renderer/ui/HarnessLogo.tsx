import { harnessBranding } from "../harness-presentation.ts";

// Each symbol stays a trademark, shown only to say which CLI runs a conversation. From Wikimedia Commons:
// Claude uses "Claude AI symbol.svg" (CC0). Codex uses "OpenAI logo 2025 (symbol).svg" (public domain).
// Antigravity uses the arch from "Google Antigravity Logo.svg" (public domain).
// OpenCode uses packages/identity/mark.svg (MIT, github.com/anomalyco/opencode).
/** CLI identity stays visible even when chat accents are off. */
export function HarnessLogo({ harness, size = 14 }: { harness: string; size?: number }) {
  const mark = Object.hasOwn(harnessBranding, harness) ? harnessBranding[harness]?.mark : undefined;
  if (!mark) return <span aria-hidden="true" className="harness-dot"
    style={{ backgroundColor: "var(--label-secondary)" }} />;
  if ("src" in mark) return <img aria-hidden="true" alt="" className="harness-logo" width={size} height={size} src={mark.src} />;
  return <svg aria-hidden="true" className="harness-logo" width={size} height={size} viewBox={mark.viewBox} style={{ fill: mark.fill }}>
    <path d={mark.d} fillRule={mark.fillRule} />
    {mark.inner && <path opacity={0.4} d={mark.inner} />}
  </svg>;
}
