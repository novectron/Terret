import type { TerretClient } from "@terret/client-sdk";
import type { HarnessUpdateTarget, ResultOf, UpdatePolicy } from "@terret/protocol";

export type UpdateWork = Omit<Extract<ResultOf<"server.prepareUpdate">, { accepted: false }>, "accepted">;
export type UpdateState = {
  phase: "disabled" | "idle" | "checking" | "upToDate" | "available" | "downloading" |
    "downloaded" | "preparingInstall" | "installing" | "error";
  current: string;
  canInstall: boolean;
  checkedAt?: number;
  available?: string;
  downloaded?: string;
  progress?: number;
  work?: UpdateWork;
  error?: string;
  releases?: string;
};

export interface UpdateBridge {
  getState(): Promise<UpdateState>;
  check(): Promise<void>;
  download(): Promise<void>;
  cancelDownload(): Promise<void>;
  install(stopWork: boolean): Promise<void>;
  onStateChanged(listener: (state: UpdateState) => void): () => void;
}

export function updateCount(app: UpdateState | undefined, policy: UpdatePolicy, targets: HarnessUpdateTarget[]) {
  const desktop = policy === "notify" && (app?.available || app?.canInstall && app.downloaded);
  return (desktop ? 1 : 0) + targets.filter(t => t.policy === "notify" && t.status === "available" && t.latest).length;
}

export function updateLabel(count: number) {
  return count === 1 ? "1 update available" : count + " updates available";
}

export async function watchUpdates(client: TerretClient, publish: (targets: HarnessUpdateTarget[]) => void) {
  let received = false;
  client.on("updates.changed", targets => { received = true; publish(targets); });
  const initial = await client.request("updates.list");
  if (!received) publish(initial);
}
