import { managedAttachmentPrefix } from "@terret/protocol";
import { useRequest } from "../state/use-request.ts";
import { useKeyedState } from "./use-keyed-state.ts";
import { attachmentLabel } from "@terret/protocol";
import { attachmentName, type ComposerDraft } from "./composer-input.ts";

export function DraftAttachment({ part }: Pick<ComposerDraft["attachments"][number], "part">) {
  const path = (part.type === "document" || part.type === "image") && part.path.startsWith(managedAttachmentPrefix) ? part.path : undefined;
  const [reading, setReading] = useKeyedState<{ preview?: string; missing: boolean; error?: boolean } | undefined>(JSON.stringify([path, part.type]), undefined);
  useRequest([part.path, part.type], () => path ? window.terret.readAttachment(path, part.type === "image") : undefined,
    setReading, () => setReading({ missing: false, error: true }));
  if (reading?.preview) return <img src={reading.preview} alt={attachmentName(part)} />;
  return <span>{part.type === "document" ? attachmentLabel(part) : attachmentName(part)}
    {reading?.missing ? " · Missing" : reading?.error ? " · Unreadable" : ""}</span>;
}
