import type { TerretClient } from "@terret/client-sdk";
import { useConnection } from "./connection.ts";

export async function confirmFolder(client: TerretClient, path: string, needsTrust?: boolean) {
  const needs = needsTrust ?? await client.request("project.folderNeedsTrust", { path });
  return (!needs || await window.terret.confirmAddFolder(path)) && useConnection.getState().client === client;
}

/** History can show a folder before the user has added it. */
export async function trustFolder(client: TerretClient, path: string, current = () => true) {
  const needs = await client.request("project.folderNeedsTrust", { path });
  if (!current() || !await confirmFolder(client, path, needs) || !current()) return false;
  if (needs) await client.request("project.add", { path, pin: false });
  return current() && useConnection.getState().client === client;
}
