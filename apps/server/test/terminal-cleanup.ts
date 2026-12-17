import { parse } from "node:path";
import { expect, vi } from "vitest";
import { isProcessAlive, readWorker } from "../src/discovery.ts";
import type { TerretServer } from "../src/server.ts";

/** A stopped test server can leave a real worker holding the temporary folder. */
export async function stopTestServer(server: TerretServer, dataDir: string) {
  const worker = readWorker(dataDir);
  try {
    await server.terminals.closeUnder(parse(dataDir).root);
  } finally {
    await server.stop("test");
  }
  if (worker) await vi.waitFor(() => expect(isProcessAlive(worker.pid)).toBe(false), { timeout: 10_000 });
}
