import { errorMessage } from "../utils/log-errors.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { ControllerError, requireChange, requireReviewWorkspace } from "./controller-access.js";
import { getControllerWork, pausing } from "./controller-service.js";
import { controlTask, TaskControlError, type TaskControl } from "./task-control-service.js";
import { deleteWork } from "./work-write-service.js";
import { cancelWorkflowRun, retryWorkflowRun } from "./workflow-service.js";
import { setControlIntent } from "./persistent-agent-service.js";
import { runAgain } from "./agent-teams.js";
import { requireWithinReach } from "./agent-team-inheritance.js";
import { actsAlone, mayChange, mayEnd, mayRun } from "./agent-team-reach.js";
import { enqueueReconcile } from "./reconcile-queue.js";
import { cancelAsPerson } from "./agent-team-person.js";

export async function controlControllerRun(
  p: ControllerPrincipal,
  id: string,
  action: TaskControl,
  prompt?: string,
) {
  const work = await getControllerWork(p, id);
  if (p.run?.id === id) throw new ControllerError(409, "Cannot control your own run");
  // As it is, anyone may run it again. New instructions, or wiping what it did, change it.
  const changes = !!prompt || action === "redo";
  await (action === "cancel" ? mayEnd : changes ? mayChange : mayRun)(p, work.data);
  if (work.kind !== "run") throw new ControllerError(400, "Use a run id from list_runs");
  if (work.data.taskType === "review") requireReviewWorkspace(p);
  if (work.data.kind === "standalone" && action !== "cancel" && action !== "retry")
    throw new ControllerError(400, "Job runs support cancel or retry");
  const { data } = work;
  if (action === "cancel") {
    const cancel = () => control(p, data, action);
    // A person's own token.
    return p.run ? cancel() : cancelAsPerson([id], cancel);
  }
  if (prompt && (await actsAlone(p)))
    await requireWithinReach(p, {
      runtime: data.agentType,
      repoUrl: data.repoUrl,
      settings: data.settings,
      podSecrets: data.podSecrets,
      agentOptions: (data.metadata?.agentOptions as Record<string, unknown> | undefined) ?? null,
    });
  // Whoever runs it again answers for it, in their own team and within its limits.
  return runAgain(
    p,
    {
      id,
      kind: data.kind === "repo" ? "repo-task" : "run",
      name: data.title ?? "Run",
      goal: data.prompt ?? "",
      runtime: data.agentType,
    },
    () => control(p, data, action, prompt),
  );
}
async function control(
  p: ControllerPrincipal,
  { id, kind }: { id: string; kind: string },
  action: TaskControl,
  prompt?: string,
) {
  if (kind === "standalone") {
    try {
      const run = await (action === "cancel" ? cancelWorkflowRun(id) : retryWorkflowRun(id));
      return { id, state: run.state, action };
    } catch (err) {
      if (err instanceof Error && /^Cannot (retry|cancel) workflow run/.test(err.message))
        throw new ControllerError(409, errorMessage(err));
      throw err;
    }
  }
  try {
    const run = await controlTask(id, action, { prompt, userId: p.actor.userId ?? undefined });
    return { id, state: run?.state, action };
  } catch (err) {
    if (
      err instanceof TaskControlError ||
      (err instanceof Error && err.name === "InvalidTransitionError")
    )
      throw new ControllerError(409, errorMessage(err));
    throw err;
  }
}
export async function deleteControllerWork(
  p: ControllerPrincipal,
  id: string,
  recordOwner?: (ownerId: string | null) => void,
) {
  const work = await getControllerWork(p, id);
  await mayChange(p, work.data);
  if (work.kind !== "definition")
    throw new ControllerError(
      400,
      "Delete a recurring definition; cancel runs or archive agents instead",
    );
  recordOwner?.(work.data.ownerUserId);
  const deleted = await pausing(p, id, (within) => deleteWork(id, p.actor, within));
  return { id, deleted };
}
export async function controlControllerAgent(
  p: ControllerPrincipal,
  id: string,
  action: "pause" | "resume" | "archive" | "restart",
) {
  const work = await getControllerWork(p, id);
  const itself = p.run?.agentId === id;
  if (itself) requireChange(p, work.data);
  else await mayChange(p, work.data);
  if (work.kind !== "agent") throw new ControllerError(400, "Use a persistent agent id");
  if (itself && action !== "pause")
    throw new ControllerError(409, "You can only pause yourself. A person resumes you.");
  await pausing(p, id, (within) =>
    within((tx) => setControlIntent(id, action, p.actor.workspaceId, tx)),
  );
  await enqueueReconcile({ kind: "persistent-agent", id }, { reason: `control_intent_${action}` });
  return { id, action, accepted: true };
}
