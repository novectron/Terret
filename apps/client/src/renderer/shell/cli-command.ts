import { splitCliArgs, type CliSettings } from "@terret/protocol";

export function commandArgs(argv: string[], cli?: CliSettings, path?: string | null): string[] {
  const [name, ...args] = argv;
  return name ? [cli?.executable || path || name, ...splitCliArgs(cli?.extraArgs ?? ""), ...args] : [];
}

/** Maintenance and sign-in use the executable that produced the probe, including a resolved shim. */
export function checkedArgs(argv: string[], cli?: CliSettings, path?: string | null): string[] {
  return commandArgs(argv, { executable: path || cli?.executable || "", extraArgs: cli?.extraArgs ?? "" });
}
