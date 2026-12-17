import { appendFileSync, mkdirSync, renameSync, statSync, truncateSync } from "node:fs";
import { dirname } from "node:path";

const MAX_BYTES = 10 * 1024 * 1024;

/** Detached processes need bounded logs even if a single error fills a file. */
export function appendLog(file: string, line: string) {
  try {
    let entry: string | Buffer = line;
    let size = Buffer.byteLength(line);
    if (size > MAX_BYTES) {
      const buffer = Buffer.allocUnsafe(MAX_BYTES);
      const marker = " [truncated]\n";
      const end = buffer.write(line, 0, MAX_BYTES - marker.length, "utf8");
      size = end + buffer.write(marker, end);
      entry = buffer.subarray(0, size);
    }
    const current = statSync(file, { throwIfNoEntry: false });
    if (!current) mkdirSync(dirname(file), { recursive: true });
    else if (current.size + size > MAX_BYTES) {
      if (current.size > MAX_BYTES) truncateSync(file, MAX_BYTES);
      renameSync(file, file + ".1");
    }
    appendFileSync(file, entry);
  } catch {
    // Losing a log entry must never take down the server or open an Electron error dialog.
  }
}
