import { BusyError, type DispatchOptions, type SessionConfig, type HarnessContext } from "@terret/harness-api";
import type { UserInput } from "@terret/protocol";
import type { CodexConnection } from "./connection.ts";
import { prepareReview, type ReviewTarget } from "./code-review.ts";
import { dispatchFailure, finishDocumentCopies, type DocumentCopies } from "./document-path.ts";
import type { ThreadResumeParams, Turn, TurnStartParams } from "./generated/protocol.ts";
import { toCodexInput, type AttachmentPreviews } from "./mapping.ts";
import { planPart, preparePlanInput } from "./plans.ts";
import { expandSavedPrompts } from "./prompts.ts";
import { staleSteer } from "./rpc.ts";
import type { CodexSessionSettings } from "./session-settings.ts";
import type { TeamInputs } from "./team-inputs.ts";
import { turnContext } from "./thread-launch.ts";
import type { PreparedTurn } from "./turn-controller.ts";

type InputContext = {
  conn: CodexConnection;
  threadId: string;
  cwd: string;
  config: SessionConfig;
  selected: CodexSessionSettings;
  previews: AttachmentPreviews;
  log: HarnessContext["log"];
};

function mapInput(context: InputContext, input: UserInput, fabric: boolean, copies: DocumentCopies) {
  return toCodexInput(input, fabric, { cwd: context.cwd, previews: context.previews, copies, store: context.config.documents?.copies });
}

export async function prepareTurn(context: InputContext, input: UserInput, clientId: string, fabric: boolean, hasTurn: boolean,
  soloPlan: boolean, assertOpen: () => void, accepted: (turn: Turn) => void, options?: DispatchOptions,
  review?: { target: ReviewTarget; mcpOverrides: () => Promise<ThreadResumeParams["config"]> }): Promise<PreparedTurn> {
  const { conn, cwd, config, selected, threadId } = context;
  const { rpc } = conn;
  const plan = soloPlan ? planPart(input) : undefined;
  const workspace = config.taskWorkspace;
  const roots = workspace?.current();
  if (roots) selected.grantRoots(roots, false);
  const copies: DocumentCopies = new Map();
  try {
    const settings = await selected.prepare(conn, cwd, plan ? plan.planAction === "revise" : undefined);
    if (options?.expectedNativeId && options.expectedNativeId !== threadId)
      throw new Error("The empty Codex thread was replaced. Retry to set its goal before sending.");
    const checkDispatch = await options?.beforeDispatch?.();
    const check = () => {
      assertOpen();
      checkDispatch?.();
      selected.assertPermission();
    };
    check();
    const planned = plan ? await preparePlanInput(rpc, threadId, input, plan, !hasTurn) : input;
    const expanded = expandSavedPrompts(planned, conn.init.codexHome, context.log);
    const normalized = expanded ? await expanded : planned;
    const params: TurnStartParams = { ...settings.params, threadId, input: mapInput(context, normalized, fabric, copies),
      clientUserMessageId: clientId, additionalContext: turnContext(config), runtimeWorkspaceRoots: roots };
    const reviewParams = review && await prepareReview(rpc, params, review.target, review.mcpOverrides, resumed => {
      selected.grantRoots(resumed.runtimeWorkspaceRoots, true);
      selected.readback(resumed);
      check();
    });
    if (plan || review || expanded) check();
    if (rpc.closed) throw new Error("Codex disconnected before dispatch.");
    return {
      send: () => reviewParams ? rpc.call("review/start", reviewParams) : rpc.call("turn/start", params),
      settle(receipt) {
        if ("error" in receipt) {
          finishDocumentCopies(copies, dispatchFailure(receipt.sent, receipt.error));
          return;
        }
        finishDocumentCopies(copies, "accepted");
        if (roots) {
          selected.grantRoots(roots, true);
          workspace?.applied(roots);
        }
        if (receipt.current) {
          settings.accepted();
          accepted(receipt.turn);
        }
      },
    };
  } catch (error) {
    finishDocumentCopies(copies, "rejected");
    throw error;
  }
}

export async function steerTurn(context: InputContext, input: UserInput, clientId: string, expected: string, isCurrent: () => boolean,
  receipts?: TeamInputs, options?: DispatchOptions) {
  const { conn, threadId, selected } = context;
  const { rpc } = conn;
  const expanded = expandSavedPrompts(input, conn.init.codexHome, context.log);
  if (expanded) input = await expanded;
  if (options?.beforeDispatch) (await options.beforeDispatch())();
  const fabric = !!receipts && options?.origin === "fabric";
  const copies: DocumentCopies = new Map();
  let sent = false;
  try {
    const params = { threadId, input: mapInput(context, input, fabric, copies), expectedTurnId: expected, clientUserMessageId: clientId };
    selected.assertPermission();
    if (!isCurrent() || rpc.closed) throw new BusyError();
    receipts?.expected.set(clientId, { kind: options?.origin ?? (fabric ? "fabric" : "private"), dispatch: false, turnId: expected });
    sent = true;
    await rpc.call("turn/steer", params);
    finishDocumentCopies(copies, "accepted");
    if (receipts) return clientId;
  } catch (error) {
    const outcome = dispatchFailure(sent, error);
    finishDocumentCopies(copies, outcome);
    if (outcome === "rejected") receipts?.expected.delete(clientId);
    if (staleSteer(error)) throw new BusyError();
    throw error;
  }
}
