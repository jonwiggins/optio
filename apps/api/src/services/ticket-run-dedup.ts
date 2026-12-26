import { and, eq, notInArray } from "drizzle-orm";
import { TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks, workflowTriggers } from "../db/schema.js";

const TRIGGER_TICKET_INDEX = "tasks_work_trigger_ticket_unfinished";

const FINISHED_STATES = [TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELLED];

export class UnfinishedTicketRunError extends Error {
  constructor(
    readonly triggerTicket: string,
    readonly taskId: string | null,
  ) {
    super(`An unfinished run of this Work already handles ${triggerTicket}`);
    this.name = "UnfinishedTicketRunError";
  }
}

export function triggerTicketKey(ticket: { source: string; externalId: string }): string {
  return `${ticket.source}:${ticket.externalId}`;
}

export async function oncePerTicket(triggerId: string): Promise<boolean> {
  const [trigger] = await db
    .select({ config: workflowTriggers.config })
    .from(workflowTriggers)
    .where(eq(workflowTriggers.id, triggerId));
  return trigger?.config?.oncePerTicket !== false;
}

export function isTriggerTicketConflict(err: unknown): boolean {
  const e = err as {
    code?: string;
    constraint_name?: string;
    cause?: { code?: string; constraint_name?: string };
  } | null;
  const code = e?.code ?? e?.cause?.code;
  const constraint = e?.constraint_name ?? e?.cause?.constraint_name;
  return code === "23505" && constraint === TRIGGER_TICKET_INDEX;
}

export async function unfinishedTicketRunId(
  workId: string,
  triggerTicket: string,
): Promise<string | null> {
  const [run] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.workId, workId),
        eq(tasks.triggerTicket, triggerTicket),
        notInArray(tasks.state, FINISHED_STATES),
      ),
    );
  return run?.id ?? null;
}

export function skippedForTicket(result: unknown): UnfinishedTicketRunError | null {
  const r = result as { skipped?: string; ticket?: string; taskId?: string | null } | null;
  if (r?.skipped !== "unfinished_ticket_run" || typeof r.ticket !== "string") return null;
  return new UnfinishedTicketRunError(r.ticket, r.taskId ?? null);
}

export function skipResult(err: UnfinishedTicketRunError): Record<string, unknown> {
  return { skipped: "unfinished_ticket_run", ticket: err.triggerTicket, taskId: err.taskId };
}
