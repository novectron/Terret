import type { TerretClient } from "@terret/client-sdk";
import type { NotificationOf, ParamsOf } from "@terret/protocol";

/** The page and subsequent updates share the ordered notification stream. */
export async function readHistoryPage(client: TerretClient, params: ParamsOf<"session.loadPage">) {
  let result: NotificationOf<"session.page"> | undefined;
  const off = client.on("session.page", page => {
    if (page.sessionId === params.sessionId && page.snapshotSeq === params.snapshotSeq &&
      (params.target.kind === "older" ? page.target.kind === "older" && page.target.before === params.target.before
        : page.target.kind === "child" && page.target.childId === params.target.childId)) result = page;
  });
  try {
    await client.request("session.loadPage", params);
    if (!result) throw new Error("Missing requested history page");
    return result;
  } finally { off(); }
}
