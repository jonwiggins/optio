import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ChangedByAgentBanner, StartedByLine } from "./changed-by-agent";

const api = vi.hoisted(() => ({ getWork: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ api }));

const by = { name: "Parser chat", href: "/work/root", role: null };
const changed = { ...by, changedUntil: new Date(Date.now() + 3_600_000).toISOString() };
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it("says an agent changed a person's work, and that saving it ends the limit", () => {
  const { container, rerender } = render(<StartedByLine by={changed} />);
  expect(container.textContent).toBe(
    "Changed by Parser chat, limited with its team until you save it",
  );
  rerender(<StartedByLine by={by} />);
  expect(container.textContent).toBe("Started by Parser chat");
});

it("shows the notice on the work's page until it is saved", async () => {
  api.getWork.mockResolvedValueOnce({ row: { startedBy: changed } });
  const { rerender } = render(<ChangedByAgentBanner workId="job" version={1} />);
  const note = await screen.findByRole("note");
  expect(note.textContent).toContain(
    "Changed by Parser chat, limited with its team until you save it.",
  );
  expect(screen.getByRole("link", { name: "Review and save" }).getAttribute("href")).toBe(
    "/work/job/edit",
  );
  api.getWork.mockResolvedValueOnce({ row: {} });
  rerender(<ChangedByAgentBanner workId="job" version={2} />);
  await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
});

it("says nothing about work an agent started", async () => {
  api.getWork.mockResolvedValue({ row: { startedBy: by } });
  render(<ChangedByAgentBanner workId="job" version={1} />);
  await waitFor(() => expect(api.getWork).toHaveBeenCalled());
  expect(screen.queryByRole("note")).toBeNull();
});
