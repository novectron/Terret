import type { Router } from "../router.ts";
import type { TeamService } from "./teams.ts";

export function registerTeamMethods(router: Router, teams: TeamService): void {
  router
    .handle("team.create", p => teams.roster.create(p.projectId, p.goal, p.agents, p.name, p.defaultWorkspace))
    .handle("team.setWorkspace", p => teams.setWorkspace(p))
    .handle("team.estimateWorktree", p => teams.estimateWorktree(p))
    .handle("team.checkoutReview", p => teams.checkoutReview(p))
    .handle("team.previewMerge", p => teams.previewMerge(p))
    .handle("team.mergeAcceptedRevision", p => teams.mergeRevision(p))
    .handle("team.removeWorktree", p => teams.removeWorktree(p))
    .handle("team.fromSession", p => teams.roster.fromSession(p.sessionId, p.displayName, p.agents, p.defaultWorkspace, p.autoResume, p.suggestion))
    .handle("team.acceptSuggestion", p => teams.roster.acceptSuggestion(p.sessionId, p.id))
    .handle("team.dismissSuggestion", p => teams.roster.dismissSuggestion(p.sessionId, p.id))
    .handle("team.list", p => teams.repos.teams.list(p?.projectId))
    .handle("team.resend", p => teams.resend(p))
    .handle("team.get", p => teams.get(p.teamId))
    .handle("team.stop", async p => { await teams.stop(p.teamId); return { ok: true }; })
    .handle("team.removeMember", async p => { await teams.removeMember(p.teamId, p.sessionId); return { ok: true }; })
    .handle("team.createThread", p => teams.createThread(p.teamId, p.name))
    .handle("team.closeThread", p => { teams.closeThread(p.teamId, p.thread); return { ok: true }; })
    .handle("team.readThread", p => teams.inbox.readThread(p.teamId, p.thread, p.after, p.limit, p.before))
    .handle("team.turns", p => teams.inbox.listTurns(p.teamId, p.before))
    .handle("team.readTurn", p => teams.inbox.readTurn(p.teamId, p.sessionId, p.turnId))
    .handle("team.readFileRef", p => teams.readFileRef(p))
    .handle("team.post", ({ teamId, ...post }) => teams.post(teamId, post))
    .handle("team.setPlanning", p => teams.setPlanning(p))
    .handle("team.decisions", p => teams.decisions(p.teamId))
    .handle("team.setRole", p => teams.setRole(p))
    .handle("team.escalate", p => teams.escalate(p))
    .handle("team.rule", p => teams.rule(p.teamId, p.decisionId, p.approve, p.reason, p.goalText))
    .handle("team.submission", p => teams.submission(p.teamId, p.id))
    .handle("team.revisionDiff", p => teams.revisionDiff(p))
    .handle("team.workAction", p => teams.workAction(p))
    .handle("needsYou.list", p => teams.needs(p?.teamId))
    .handle("needsYou.resolve", p => teams.inbox.dismiss(p.id));
}
