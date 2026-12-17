import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";

type FileMatch = { path: string; relative: string };

export function useMentionSearch(draftId: string, cwd: string | null, text: string, enabled: boolean) {
  const client = useConnection(s => s.client);
  const query = enabled ? /(?:^|\s)@([^\s@]*)$/.exec(text)?.[1] : undefined;
  const key = JSON.stringify([draftId, cwd, query]);
  const [results, setResults] = useState<{ key: string; files: FileMatch[]; index: number }>();
  const active = query !== undefined && cwd && client;
  useRequest([key, client], () => active ? client.request("files.search", { cwd, query, limit: 12 }) : undefined,
    files => setResults({ key, files, index: 0 }), () => {}, { delay: 80 });
  const current = active && results?.key === key ? results : undefined;
  return {
    files: current?.files ?? [],
    index: current?.index ?? 0,
    select(index: number) { if (current) setResults({ ...current, index }); },
    close() { setResults(undefined); },
  };
}
