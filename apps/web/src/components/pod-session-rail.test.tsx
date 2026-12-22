import { Profiler } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { extractWorkLinks } from "@optio/shared";
import { TerminalRail } from "./local/terminal-rail";

const { push, listWork, getPrReview } = vi.hoisted(() => ({
  push: vi.fn(),
  listWork: vi.fn(),
  getPrReview: vi.fn(),
}));
const pod = "10000000-0000-0000-0000-000000000001";
const task = "10000000-0000-0000-0000-000000000002";
const local = "10000000-0000-0000-0000-000000000003";
const review = "10000000-0000-0000-0000-000000000004";
let pathname = `/work/${pod}`;
vi.mock("@/lib/api-client", () => ({
  api: {
    listWork,
    getPrReview,
    listSessions: async () => ({ sessions: [{ id: pod, branch: "feature/recover" }] }),
  },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ replace: vi.fn(), push }),
  useSearchParams: () => new URLSearchParams(),
}));
const terminals = [
  { id: local, state: "running", title: "My shell", dir: "/tmp", spec: { kind: "shell" } },
];
vi.mock("./local/local-feed", () => ({
  useLocalFeed: () => ({ terminals, hosts: [] }),
}));
vi.mock("./local/session-rail-header", () => ({
  SessionRailHeader: ({ search, onSearch }: any) => (
    <input
      aria-label="Search sessions"
      value={search}
      onChange={(event) => onSearch(event.target.value)}
    />
  ),
}));
vi.mock("./local/session-rail-scroll", () => ({
  SessionRailScroll: ({ children }: any) => <div>{children}</div>,
}));
beforeEach(() => {
  pathname = `/work/${pod}`;
  const where = { target: "pod", detail: "acme/app" };
  listWork.mockResolvedValue({
    rows: [
      {
        id: pod,
        name: "Pod work",
        href: `/work/${pod}`,
        source: "pod-session",
        who: "terminal",
        where,
        status: "waiting",
        links: extractWorkLinks("https://linear.app/acme/issue/ENG-9"),
      },
      {
        id: task,
        name: "Fix my app",
        href: `/tasks/${task}`,
        source: "repo-task",
        who: "codex",
        where,
        status: "needs_you",
        statusLabel: "PR open",
      },
    ],
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("shows searchable references outside the session navigation link", async () => {
  render(<TerminalRail />);
  const badge = await screen.findByRole("link", { name: "ENG-9" });
  expect(badge).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-9");
  expect(badge.parentElement?.closest("a")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), {
    target: { value: "ENG-9" },
  });
  expect(screen.getByRole("link", { name: /Pod work/ })).toBeVisible();
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), {
    target: { value: "ENG-999" },
  });
  expect(screen.queryByRole("link", { name: /Pod work/ })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), {
    target: { value: "feature/recover" },
  });
  expect(await screen.findByRole("link", { name: /Pod work/ })).toBeVisible();
});

it("renders Local and pod work together with destructive controls only for Local sessions", async () => {
  render(<TerminalRail />);
  expect(await screen.findByRole("link", { name: /Pod work/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(screen.getByRole("button", { name: "End My shell" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /End Pod work|End Fix my app/ })).toBeNull();
  expect(screen.getByRole("link", { name: /Fix my app/ })).toHaveAttribute("href", `/work/${task}`);
  fireEvent.keyDown(window, { key: "Enter", ctrlKey: true, shiftKey: true });
  expect(push).toHaveBeenCalledWith(`/work/${task}`);
});

it("uses newly visible work for shortcuts on the first commit containing the row", async () => {
  // Fire once, after the DOM commit and before passive effects can replace a
  // keyboard listener that still closes over the previous (empty) feed.
  let sent = false;
  const onRender = () => {
    if (sent || !document.querySelector(`a[href="/work/${task}"]`)) return;
    sent = true;
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, shiftKey: true }),
    );
  };
  render(
    <Profiler id="rail" onRender={onRender}>
      <TerminalRail />
    </Profiler>,
  );
  expect(await screen.findByRole("link", { name: /Fix my app/ })).toBeVisible();
  expect(sent).toBe(true);
  expect(push).toHaveBeenCalledExactlyOnceWith(`/work/${task}`);
});

it("adds a review only after its own detail endpoint authorizes it", async () => {
  pathname = `/reviews/${review}`;
  getPrReview.mockResolvedValue({
    review: { id: review, repoOwner: "team", repoName: "app", prNumber: 8, state: "ready" },
  });
  render(<TerminalRail />);
  expect(await screen.findByRole("link", { name: /Review PR #8/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(getPrReview).toHaveBeenCalledWith(review);
  expect(screen.queryByRole("button", { name: "Subagents" })).toBeNull();
});
