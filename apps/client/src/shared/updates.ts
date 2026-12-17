import type { ResultOf } from "@terret/protocol";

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
