import { ErrorCode, RpcError, TeamDetail, TeamRequest } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RequestItem } from "../src/renderer/teams/RequestItem.tsx";
import { answerRequest, canAnswerInline, chatReason } from "../src/renderer/teams/request.ts";

const member = TeamDetail.shape.members.element.parse({ sessionId: "s", harness: "claude", displayName: "Mira", presence: "blocked", held: false });
const label = { id: "r", title: "Request" };
const base = { ...label, defaultToNo: false, outsideFolders: false, allowDeny: true, reason: null, asksAccess: false, mainCopy: false };
const render = (request: TeamRequest) => renderToStaticMarkup(createElement(RequestItem, { member, request, announce() {} }));

describe("Action center native requests", () => {
  it("shows complete short commands and sends long commands to chat", () => {
    const command = Array(5).fill("echo first").concat("echo next && echo last").join("\r\n");
    const request = { ...base, kind: "command", command } as const;
    expect(canAnswerInline(request)).toBe(true);
    const html = render(request);
    expect(html).toContain("echo first");
    expect(html).not.toContain("Show details");
    expect(html).toContain("Mira asks permission");
    expect(html).toContain("Allow once");
    expect(html).toContain(">Deny</button>");
    expect(html).toContain("Review in chat");
    expect(html).not.toMatch(/Always allow|<kbd/);
    for (const long of [command + "\nlast", "x\r".repeat(6) + "last", "echo " + "x".repeat(300) + " && echo last"]) {
      const item = { ...request, command: long, title: "Run " + long };
      expect(canAnswerInline(item)).toBe(false);
      expect(render(item)).toContain("Review in chat");
      expect(render(item)).not.toContain("Allow once");
    }
  });

  it("shows paths but reserves file approval for the full diff", () => {
    const changes = [{ kind: "move" as const, path: "before.ts", movePath: "after.ts" }];
    const files = { ...base, kind: "file_change" as const, changes };
    const tool = { ...base, kind: "tool" as const, name: "Read", hasDetails: false };
    expect(canAnswerInline(files)).toBe(false);
    expect(render(files)).toMatch(/before\.ts.*after\.ts.*Deny.*Review changes/);
    expect(render(files)).not.toContain("Allow once");
    expect(canAnswerInline(tool)).toBe(true);
    expect(render(tool)).toMatch(/Read.*Allow once/);
    for (const request of [files, tool, { ...base, kind: "command", command: "ls" } as const]) {
      for (const guard of [{ defaultToNo: true }, { outsideFolders: true }, { allowDeny: false }]) {
        const item = { ...request, ...guard };
        expect(canAnswerInline(item)).toBe(false);
        expect(render(item)).toContain(request.kind === "file_change" ? "Review changes" : "Review in chat");
        expect(render(item)).not.toMatch(/Allow once|>Deny</);
      }
    }
  });

  it("opens the chat for forms, summary requests and approvals missing the action to review", () => {
    const forms = (["permissions", "question", "mcp_elicitation", "plan_approval"] as const).map(kind => ({ ...base, kind }));
    for (const item of [...forms, TeamRequest.parse({ ...label, kind: "summary" }), { ...base, kind: "file_change", changes: [] } satisfies TeamRequest,
      { ...base, kind: "command", command: "" } as const]) {
      expect(canAnswerInline(item)).toBe(false);
      expect(render(item)).toContain(item.kind === "file_change" ? "Review changes" : "Review in chat");
      expect(render(item)).not.toMatch(/Allow once|>Deny</);
    }
  });

  it.each([["allow", "Allowed once"], ["deny", "Denied"]] as const)("sends %s to the member's native request", async (decision, status) => {
    const client = { request: vi.fn().mockResolvedValue({ ok: true }) };
    expect(await answerRequest(client, "session", "r", decision)).toBe(status);
    expect(client.request).toHaveBeenCalledExactlyOnceWith("session.respond", { sessionId: "session", requestId: "r", response: { kind: "approval_choice", id: decision } });
  });

  it("shows Already answered for the lost race and expiry, and leaves other errors available for retry", async () => {
    const failure = new RpcError(ErrorCode.Conflict, "Session is busy");
    const client = { request: vi.fn()
      .mockRejectedValueOnce(new RpcError(ErrorCode.RequestNotPending, "No pending request r"))
      .mockRejectedValueOnce(new RpcError(ErrorCode.RequestNotPending, "The session is not running; the request has expired"))
      .mockRejectedValueOnce(failure).mockResolvedValueOnce({ ok: true }) };
    const answer = () => answerRequest(client, "session", "r", "deny");
    expect(await answer()).toBe("Already answered");
    expect(await answer()).toBe("Already answered");
    await expect(answer()).rejects.toBe(failure);
    expect(await answer()).toBe("Denied");
  });

  it("sends anything it can't show whole to chat, and says why", () => {
    const tool = { ...base, kind: "tool" as const, name: "query", hasDetails: true };
    expect(canAnswerInline(tool)).toBe(false);
    expect(chatReason(tool)).toBe("Review the tool details in chat.");
    const changes = Array.from({ length: 7 }, (_, i) => ({ kind: "modify" as const, path: "f" + i + ".ts" }));
    const many = { ...base, kind: "file_change" as const, changes };
    expect(canAnswerInline(many)).toBe(false);
    expect(chatReason(many)).toBe("Many files: review them in chat.");
    expect(canAnswerInline({ ...many, changes: changes.slice(0, 6) })).toBe(false);
    const grant = { ...many, changes: changes.slice(0, 1), asksAccess: true };
    expect(canAnswerInline(grant)).toBe(false);
    expect(chatReason(grant)).toBe("Asks for more access.");
    const main = { ...many, changes: changes.slice(0, 1), mainCopy: true };
    expect(canAnswerInline(main)).toBe(false);
    expect(chatReason(main)).toBe("Changes the main copy, outside its task folder.");
    const placeholder = { ...base, kind: "command" as const, command: "" };
    expect(canAnswerInline(placeholder)).toBe(false);
    expect(chatReason(placeholder)).toBe("No command to show here.");
    expect(render({ ...base, kind: "command", command: "npm test", reason: "Run the release tests" })).toContain("Run the release tests");
  });
});
