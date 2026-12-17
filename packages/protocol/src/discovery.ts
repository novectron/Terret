import metadata from "../../../package.json" with { type: "json" };
import { z } from "zod";

/**
 * `terret-server.json` in the data directory: how a local client finds and authenticates
 * to a running server. Written by the server on start, removed on clean exit.
 */
export const DiscoveryFile = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string(),
  protocolVersion: z.number(),
  version: z.string(),
  startedAt: z.string(),
});
export type DiscoveryFile = z.infer<typeof DiscoveryFile>;

export const DISCOVERY_FILE_NAME = "terret-server.json";

declare const __TEST_MIGRATIONS__: boolean;
export const APP_VERSION = typeof __TEST_MIGRATIONS__ !== "undefined" && __TEST_MIGRATIONS__
  ? metadata.version.replace(/\d+$/, patch => String(Number(patch) + 1)) : metadata.version;
export const STARTUP_STATUS_FILE = "terret-startup-status.json";
export const StartupStatus = z.object({
  pid: z.number().int().positive(),
  version: z.string(),
  code: z.number().int(),
  error: z.string(),
});
