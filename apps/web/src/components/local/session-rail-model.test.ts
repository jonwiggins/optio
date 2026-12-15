import { expect, it } from "vitest";
import type { WorkRow } from "@/lib/work-feed";
import { mergeRailEntries, railSessionId, sessionEntries } from "./session-rail-model";

const id = "10000000-0000-0000-0000-000000000001";
const job = "10000000-0000-0000-0000-000000000002";

it("opens the same rail only on session routes", () => {
  for (const path of [`/work/${id}`, `/agents/${id}`, `/reviews/${id}`, `/jobs/${job}/runs/${id}`])
    expect(railSessionId(path)).toBe(id);
  for (const path of [
    "/work/new",
    `/jobs/${job}`,
    `/work/${id}/edit`,
    "/reviews",
    "/agents",
    "/work",
  ])
    expect(railSessionId(path)).toBeNull();
});

it("retains separate Local attempts with exact Job URLs while filtering definitions and linked run duplicates", () => {
  const href = `/jobs/${job}/runs/${id}`;
  const row: WorkRow = {
    id,
    key: "job-run-" + id,
    name: "Job",
    href,
    where: { target: "machine", detail: null },
    source: "standalone",
    who: "terminal",
    status: "done",
    when: "now",
    then: "exits",
    statusLabel: "completed",
    note: null,
    prUrl: null,
    lastActivity: null,
    recurring: false,
    editHref: null,
    spawned: true,
  };
  const entries = sessionEntries([
    row,
    { ...row, id: job, recurring: true },
    { ...row, id: "local", source: "local-terminal" },
    {
      ...row,
      id: "agent",
      source: "persistent-agent",
      href: "/agents/agent",
      where: { target: "pod", detail: null },
      status: "waiting",
    },
  ]);
  expect(entries.map((t) => t.id)).toEqual([id, "agent"]);
  const merged = mergeRailEntries(
    [
      { id: "first", workflowRunId: id },
      { id: "second", workflowRunId: id },
    ],
    entries,
  );
  expect(merged.map((t) => t.href)).toEqual([
    `${href}?session=first`,
    `${href}?session=second`,
    "/agents/agent",
  ]);
});
