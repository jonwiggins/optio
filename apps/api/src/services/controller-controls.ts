import type { ControllerPrincipal } from "./controller-auth.js";
import { ControllerError, requireReviewWorkspace } from "./controller-access.js";
import { getControllerWork } from "./controller-service.js";
import { controlTask, TaskControlError, type TaskControl } from "./task-control-service.js";
import { deleteWork } from "./work-write-service.js";
import { cancelWorkflowRun, retryWorkflowRun } from "./workflow-service.js";
import { setControlIntent } from "./persistent-agent-service.js";
import { takeOn } from "./agent-teams.js";
import { mayChange } from "./agent-team-reach.js";
import { enqueueReconcile } from "./reconcile-queue.js";

export async function controlControllerRun(
  p: ControllerPrincipal,
  id: string,
  action: TaskControl,
  prompt?: string,
) {
  const work = await getControllerWork(p, id);
  await mayChange(p, work.data);
  if (work.kind !== "run") throw new ControllerError(400, "Use a run id from list_runs");
  if (work.data.taskType === "review") requireReviewWorkspace(p);
  if (p.run?.id === id) throw new ControllerError(409, "Cannot control your own run");
  if (work.data.kind === "standalone" && action !== "cancel" && action !== "retry")
    throw new ControllerError(400, "Job runs support cancel or retry");
  // Whoever runs it again answers for it, in their own team and within its limits.
  if (action !== "cancel")
    await takeOn(
      p,
      {
        id,
        kind: work.data.kind === "repo" ? "repo-task" : "run",
        name: work.data.title ?? "Run",
        goal: work.data.prompt ?? "",
        runtime: work.data.agentType,
      },
      { lasting: false },
    );
  if (work.data.kind === "standalone") {
    try {
      const run = await (action === "cancel" ? cancelWorkflowRun(id) : retryWorkflowRun(id));
      return { id, state: run.state, action };
    } catch (err) {
      if (err instanceof Error && /^Cannot (retry|cancel) workflow run/.test(err.message))
        throw new ControllerError(409, err.message);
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
      throw new ControllerError(409, err.message);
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
  return { id, deleted: await deleteWork(id, p.actor) };
}
export async function controlControllerAgent(
  p: ControllerPrincipal,
  id: string,
  action: "pause" | "resume" | "archive" | "restart",
) {
  const work = await getControllerWork(p, id);
  await mayChange(p, work.data);
  if (work.kind !== "agent") throw new ControllerError(400, "Use a persistent agent id");
  if (p.run?.agentId === id) throw new ControllerError(409, "Cannot control your own agent");
  await setControlIntent(id, action, p.actor.workspaceId);
  await enqueueReconcile({ kind: "persistent-agent", id }, { reason: `control_intent_${action}` });
  return { id, action, accepted: true };
}
