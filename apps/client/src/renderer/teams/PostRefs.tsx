import { parseRef, type MessageRef } from "@terret/acf-agent";
import type { TeamDecision, TeamDetail, TeamMessage } from "@terret/protocol";
import { CornerDownRight, FileText, Hash, Vote } from "lucide-react";
import { Button } from "../ui/primitives.tsx";
import { decisionTitle, memberName } from "./review.ts";

export function PostRefs({ post, messages, decisions, team, open }: {
  post: TeamMessage; messages: Map<number, TeamMessage>; decisions: TeamDecision[]; team: TeamDetail;
  open(ref: MessageRef): void;
}) {
  return post.refs.map(value => {
    const ref = parseRef(value);
    if (!ref) return null;
    if (ref.kind === "message") {
      const original = messages.get(ref.number);
      const who = original?.sender.kind === "agent" ? memberName(team, original.sender.id) : "You";
      const firstLine = original?.text.split(/[\r\n\u0085\u2028\u2029]/, 1)[0];
      return <button key={value} type="button" className="post-reply-header"
        title={"Go to message " + value} onClick={() => open(ref)}>
        <CornerDownRight size={13} /><span>{original && <strong>{who}: </strong>}{firstLine || value}</span>
      </button>;
    }
    const decision = ref.kind === "decision" && decisions.find(d => d.id === ref.id);
    const Icon = ref.kind === "file" ? FileText : ref.kind === "thread" ? Hash : Vote;
    const label = ref.kind === "file" ? ref.path : ref.kind === "thread" ? ref.name :
      decision ? decisionTitle(decision) + " · " + decision.state : "Decision " + ref.id;
    return <Button key={value} className="post-ref-chip" title={value} disabled={ref.kind === "decision" && !decision}
      onClick={() => open(ref)}><Icon size={12} /><span>{label}</span></Button>;
  });
}
