import { errorText } from "../../shared/error-text.ts";
import { GoalBudget, type GoalPatch, type SessionGoal } from "@terret/protocol";
import { ChevronRight, Target } from "lucide-react";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { composerAdapter, goalBlock } from "../state/composer-adapters.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { useHarnessInfo } from "../state/workspace.ts";
import { useUi } from "../state/ui.ts";
import { Button } from "../ui/primitives.tsx";

const statuses: Record<SessionGoal["status"], string> = {
  active: "Active", paused: "Paused", blocked: "Blocked", usageLimited: "Usage limit reached",
  budgetLimited: "Token budget reached", complete: "Complete",
};

function useGoalAction(sessionId?: string, startGoal?: (objective: string, tokenBudget?: number | null) => Promise<void>) {
  const client = useConnection(s => s.client);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function update(patch: GoalPatch | null) {
    if (!client || saving) return false;
    setSaving(true);
    setError("");
    try {
      if (startGoal && patch?.objective) await startGoal(patch.objective, patch.tokenBudget);
      else if (sessionId) await client.request("session.updateGoal", { sessionId, patch });
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally { setSaving(false); }
  }
  return { update, disabled: saving || !client, saving, error };
}

export function GoalIndicator({ harness, sessionId, goal, inCli, working, continuing }: {
  harness: string; sessionId: string; goal: SessionGoal; inCli?: boolean; working: boolean; continuing: boolean;
}) {
  const { update, disabled, error } = useGoalAction(sessionId);
  const active = goal.status === "active";
  const pause = composerAdapter(useHarnessInfo(harness)).goal?.pause;
  const action = active ? "Pause" : "Resume";
  return <div className="composer-goal-indicator">
    <Button aria-label={`Open goal panel, ${statuses[goal.status]}`} title={goal.objective}
      onClick={() => useUi.getState().openPanel("goal")}>
      <Target size={14} aria-hidden="true" /> Goal · {statuses[goal.status]} <ChevronRight size={13} aria-hidden="true" />
    </Button>
    {inCli && <span>Open in CLI</span>}
    {!inCli && pause && active && continuing && <span role="status">{pause}</span>}
    {!inCli && pause && (active || goal.status === "paused") && <Button variant="plain" disabled={disabled || (working && !(active && continuing))}
      onClick={() => void update({ status: active ? "paused" : "active" })}>{action}</Button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function GoalPanel({ harness, sessionId, goal, inCli, working, continuing, startGoal }: {
  harness: string; sessionId?: string; goal: SessionGoal | null; inCli?: boolean; working?: boolean; continuing?: boolean;
  startGoal?: (objective: string, tokenBudget?: number | null) => Promise<void>;
}) {
  const { update, disabled, saving, error } = useGoalAction(sessionId, startGoal);
  const [editor, setEditor] = useState<{ kind: "objective"; value: string } | { kind: "budget"; value: string } | null>(null);
  const [newBudget, setNewBudget] = useState<string>();
  const draft = editor?.kind === "objective" ? editor.value : undefined;
  const budget = goal ? editor?.kind === "budget" ? editor.value : undefined : newBudget;
  const adapter = composerAdapter(useHarnessInfo(harness)).goal!;
  const staged = draftStore(s => adapter.stageFirstPrompt && startGoal ? s.drafts[sessionId ?? "new"]?.goal : undefined);
  const editing = editor?.kind === "objective" || !goal;
  const modelBlock = useUi(s => s.modelReadiness?.target === (sessionId ?? "new") ? s.modelReadiness.reason : undefined);
  const connected = useConnection(s => s.state === "open");
  const goalBudget = goal && "tokenBudget" in goal ? goal.tokenBudget : staged?.tokenBudget;
  const budgetValue = budget === undefined ? undefined : budget === "" ? null : GoalBudget.safeParse(Number(budget)).data;
  const invalidBudget = budget !== undefined && budget !== "" && budgetValue === undefined;
  const patch = { objective: draft?.trim() ?? staged?.objective, ...(!goal && budget !== undefined && { tokenBudget: budgetValue }) };
  const blocked = goalBlock(adapter, patch, { connected, working, continuing, inCli, modelBlock });
  async function save() {
    if (patch.objective && !blocked && !invalidBudget && await update(goal ? patch : { ...patch, status: "active" })) {
      setEditor(null);
      setNewBudget(undefined);
    }
  }
  return <section className="goal-panel selectable" aria-label="Thread goal">
    {goal && <p className="details-note">Goal · {statuses[goal.status]}</p>}
    {!inCli && editing ? <label>Objective
      <textarea className="request-input" rows={4} value={draft ?? staged?.objective ?? ""} disabled={saving} onChange={e => setEditor({ kind: "objective", value: e.target.value })} />
    </label> : goal && <p className="goal-objective">{goal.objective}</p>}
    {goal && !editing && adapter.details(goal).map((line, i) => line && <p key={i} className="details-note">{line}</p>)}
    {!inCli && adapter.budget && (editing && !goal || budget !== undefined) && <label>Token budget
      <input type="number" min={1} step={1} className="request-input" placeholder="No budget"
        value={budget ?? goalBudget ?? ""} disabled={disabled} onChange={e => goal ? setEditor({ kind: "budget", value: e.target.value }) : setNewBudget(e.target.value)} />
    </label>}
    {inCli ? <p className="details-note">This goal is read-only while the conversation is open in the CLI. It may change there.</p> : <div className="details-actions">
      {editing ? <>
        <Button variant="filled" disabled={disabled || !!blocked || invalidBudget || !patch.objective} onClick={() => void save()}>{goal ? adapter.saveLabel : "Set goal"}</Button>
        {goal && <Button disabled={disabled} onClick={() => setEditor(null)}>Cancel</Button>}
      </> : <>
        {adapter.budget && (budget === undefined
          ? <Button variant="gray" disabled={disabled} onClick={() => setEditor({ kind: "budget", value: goalBudget?.toString() ?? "" })}>Edit budget</Button>
          : <><Button variant="filled" disabled={disabled || invalidBudget || budgetValue === goalBudget}
            onClick={async () => { if (await update({ tokenBudget: budgetValue })) setEditor(null); }}>Save budget</Button>
            <Button disabled={disabled} onClick={() => setEditor(null)}>Cancel budget edit</Button></>)}
        <Button variant="gray" disabled={disabled || working || editor?.kind === "budget"} onClick={() => setEditor({ kind: "objective", value: goal.objective })}>{adapter.editLabel}</Button>
        {adapter.pause && goal.status === "active" && <Button variant="gray" disabled={disabled || (working && !continuing)} onClick={() => void update({ status: "paused" })}>Pause</Button>}
        {adapter.pause && goal.status === "paused" && <Button variant="gray" disabled={disabled || working} onClick={() => void update({ status: "active" })}>Resume</Button>}
        <Button disabled={disabled || working} onClick={() => void update(null)}>Clear</Button>
      </>}
    </div>}
    {staged && <p className="details-note">This goal will be set before the first prompt.</p>}
    {editing && blocked && <p className="details-note">{blocked}</p>}
    {error && <p role="alert" className="details-note">{error}</p>}
  </section>;
}
