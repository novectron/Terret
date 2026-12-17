import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { claudeTranscript } from "./transcripts.ts";

/** --from-pr uses the most recent pr-link record. The SDK list omits that field. */
export async function linkedPr(cwd: string, nativeId: string, signal?: AbortSignal) {
  const path = await claudeTranscript(cwd, nativeId);
  if (!path) throw new Error("The Claude transcript is unavailable.");
  const stream = createReadStream(path, { encoding: "utf8", signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let last;
    for await (const line of lines) {
      if (!line.includes('"pr-link"')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type === "pr-link" && row.sessionId === nativeId && Number.isSafeInteger(row.prNumber) && typeof row.prUrl === "string") {
        last = { number: row.prNumber as number, url: row.prUrl as string };
      }
    }
    return last;
  } finally { lines.close(); stream.destroy(); }
}
