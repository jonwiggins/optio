import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ACTIVE_WORK_STATUSES, type WorkRow } from "@optio/shared";
import { ActiveWorkBoard } from "./active-work-board";

afterEach(cleanup);

function row(source: WorkRow["source"], status: WorkRow["status"], href: string): WorkRow {
  return {
    key: source,
    id: source,
    source,
    name: source,
    href,
    when: "now",
    where: { target: "pod", detail: null },
    who: "terminal",
    then: "waits-for-me",
    status,
    statusLabel: status,
    note: null,
    prUrl: null,
    lastActivity: null,
    recurring: false,
    spawned: false,
    editHref: null,
  };
}

it("keeps every active status and preserves feed order and detail links across kinds", () => {
  const rows = [
    row("local-terminal", "needs_you", "/local/local"),
    row("repo-task", "queued", "/tasks/task"),
    row("standalone", "running", "/jobs/job/runs/run"),
    row("pod-session", "waiting", "/work/pod"),
    row("persistent-agent", "waiting", "/agents/agent"),
  ];
  render(<ActiveWorkBoard rows={rows} viewerId="me" />);
  expect(screen.getAllByRole("region")).toHaveLength(ACTIVE_WORK_STATUSES.length);
  expect(screen.getAllByRole("article")).toHaveLength(rows.length);
  for (const [column, targets] of Object.entries({
    "Needs you": ["/work/local"],
    Queued: ["/work/task"],
    Running: ["/jobs/job/runs/run"],
    Waiting: ["/work/pod", "/agents/agent"],
  })) {
    const lane = within(screen.getByRole("region", { name: column }));
    expect(lane.getByRole("heading")).toHaveTextContent(String(targets.length));
    expect(lane.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(targets);
  }
});

it("shows ownership and the specific reason a session is waiting", () => {
  const session = {
    ...row("local-terminal", "needs_you", "/work/task?session=attempt"),
    ownerUserId: "other",
    ownerName: "Jo",
    statusLabel: "needs your answer",
    note: "question",
    where: { target: "machine" as const, detail: "Studio · ~/client" },
  };
  render(<ActiveWorkBoard rows={[session]} viewerId="me" />);
  const card = screen.getByRole("article");
  expect(card).toHaveTextContent("Private · Jo");
  expect(card).toHaveTextContent("needs your answer");
  expect(card).toHaveTextContent("Studio · ~/client");
  expect(within(card).getByRole("link")).toHaveAttribute("href", "/work/task?session=attempt");
  expect(within(card).queryByRole("button")).toBeNull();
});
