import { TerretServer } from "../../src/server.ts";

// A real daemon that can be killed mid-shell, without launching an agent or syncing CLI history.
const server = new TerretServer({ dataDir: process.argv[2]!, onStopped: () => process.exit(0) });
await server.start();
process.on("disconnect", () => void server.stop("test finished"));
