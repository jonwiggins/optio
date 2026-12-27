import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AgentTeam, AgentTeamMember } from "@optio/shared";
import { TeamButton, TeamSwitchedOffNotice } from "./agent-team";

const api = vi.hoisted(() => ({ getAgentTeams: vi.fn(), stopAgentTeam: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ api }));
vi.mock("@/hooks/use-current-user", () => ({ useCurrentUser: () => ({ canMutate: true }) }));

const root = { kind: "session" as const, id: "root", name: "Parser chat", href: "/work/root" };
const member = (over: Partial<AgentTeamMember>): AgentTeamMember => ({
  id: "a",
  parentMemberId: null,
  startedBy: root,
  kind: "standalone",
  workId: "work-a",
  href: "/jobs/work-a",
  name: "Lead",
  role: "engineer",
  goal: "Fix the parser",
  acceptance: null,
  runtime: "claude-code",
  onMachine: false,
  depth: 1,
  lifetime: "finite",
  status: "active",
  state: "running",
  blockedOn: null,
  result: null,
  switchedOff: false,
  spendUsd: "1.5",
  unpricedUsage: 0,
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 5 * 3_600_000).toISOString(),
  endedAt: null,
  ...over,
});
const team = (over: Partial<AgentTeam> = {}): AgentTeam => ({
  id: "team",
  root,
  createdAt: new Date().toISOString(),
  closedAt: null,
  limits: { teamMaxMembers: 10, teamMaxDepth: 2, teamMaxSpendUsd: 25, teamDefaultExpiryHours: 24 },
  activeMembers: 3,
  spendUsd: "1.5",
  unpricedUsage: 1,
  pendingReports: 0,
  reportsHeld: null,
  canStop: true,
  members: [
    member({}),
    member({ id: "b", workId: "work-b", name: "Other", role: "researcher" }),
    member({
      id: "c",
      parentMemberId: "a",
      workId: "work-c",
      name: "Child",
      role: "verifier",
      spendUsd: null,
      unpricedUsage: 1,
      startedBy: { kind: "run", id: "work-a", name: "Lead", href: "/jobs/work-a" },
    }),
    member({ id: "d", name: "Finished", status: "done", result: "All good" }),
  ],
  ...over,
});

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
  };
  api.stopAgentTeam.mockResolvedValue({ stopping: [] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
const open = async (t = team()) => {
  api.getAgentTeams.mockResolvedValue({ teams: [t] });
  render(<TeamButton id="root" />);
  fireEvent.click(await screen.findByRole("button", { name: /Team/ }));
};

it("shows nothing for work without a team", async () => {
  api.getAgentTeams.mockResolvedValue({ teams: [] });
  const { container } = render(<TeamButton id="root" />);
  await waitFor(() => expect(api.getAgentTeams).toHaveBeenCalledWith("root"));
  expect(container).toBeEmptyDOMElement();
});

it("draws children under their parent and is honest about unknown prices", async () => {
  await open();
  const rows = screen.getAllByRole("listitem");
  expect(rows.map((r) => within(r).getAllByRole("link")[0].textContent)).toEqual([
    "Lead",
    "Child",
    "Other",
    "Finished",
  ]);
  expect(rows[1].style.marginLeft).toBe("1rem");
  expect(within(rows[1]).getByText("Price unknown")).toBeInTheDocument();
  expect(within(rows[1]).getByText("verifier")).toBeInTheDocument();
  expect(screen.getByText(/\$1\.50 or more of \$25/)).toBeInTheDocument();
  expect(within(rows[3]).queryByRole("button", { name: /Stop/ })).toBeNull();
});

it("names everything a Stop ends before it stops", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Stop Lead" }));
  expect(screen.getAllByRole("listitem").map((r) => r.textContent)).toEqual([
    "Lead (engineer)",
    "Child (verifier)",
  ]);
  expect(api.stopAgentTeam).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(api.stopAgentTeam).toHaveBeenCalledWith("team", "a"));
});

it("stops the whole team, and offers no Stop to someone who may not", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Stop team" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Stop team" }));
  await waitFor(() => expect(api.stopAgentTeam).toHaveBeenCalledWith("team", undefined));
  cleanup();
  await open(team({ canStop: false }));
  expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
});

it("says on saved work that its team's end switched it off, until it is on again", async () => {
  api.getAgentTeams.mockResolvedValue({
    teams: [team({ members: [member({ status: "expired", switchedOff: true })] })],
  });
  const { rerender } = render(<TeamSwitchedOffNotice id="work-a" enabled={false} />);
  expect((await screen.findByRole("note")).textContent).toMatch(
    /time was up\. Nobody had approved it/,
  );
  rerender(<TeamSwitchedOffNotice id="work-a" enabled />);
  expect(screen.queryByRole("note")).toBeNull();
  // Switched off by a person, it has no such reason.
  api.getAgentTeams.mockResolvedValue({
    teams: [team({ members: [member({ workId: "work-b" })] })],
  });
  cleanup();
  render(<TeamSwitchedOffNotice id="work-b" enabled={false} />);
  await waitFor(() => expect(api.getAgentTeams.mock.lastCall).toEqual(["work-b"]));
  expect(screen.queryByRole("note")).toBeNull();
});
