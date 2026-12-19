/**
 * A queued run keeps the primary PR on the task row so an attached PR (its
 * head branch need not be a task branch) stays tracked. `tasks.metadata`
 * carries this marker for the new attempt; the reconciler must not promote a
 * RUNNING coding task on a PR the previous run left behind. The first real
 * detection of a PR in the new run clears it.
 */
export const PR_INHERITED_METADATA_KEY = "prInherited";

export function isPrInherited(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.[PR_INHERITED_METADATA_KEY] === true;
}
