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

/** Copy the metadata with the marker set or removed (never mutate the row). */
export function withPrInherited(
  metadata: Record<string, unknown> | null | undefined,
  inherited: boolean,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  if (inherited) next[PR_INHERITED_METADATA_KEY] = true;
  else delete next[PR_INHERITED_METADATA_KEY];
  return next;
}
