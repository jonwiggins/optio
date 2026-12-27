import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { getAgentTeams } = vi.hoisted(() => ({ getAgentTeams: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ api: { getAgentTeams } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

import { DeleteChatTextButton } from "./delete-chat-text";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
  };
});
afterEach(cleanup);

it.each([
  ["it led a team", [{ root: { id: "s1" } }], 1],
  ["it was only a member of one", [{ root: { id: "other" } }], 0],
  ["there was none", [], 0],
])("names the team's own work as kept only when the session led one: %s", async (_, teams, n) => {
  getAgentTeams.mockResolvedValue({ teams });
  render(<DeleteChatTextButton sessionId="s1" hostName="laptop" onDeleted={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete chat text" }));
  expect(screen.getByText(/already posted, pushed or passed to other work stays/)).toBeTruthy();
  await waitFor(() => expect(getAgentTeams).toHaveBeenCalledWith("s1"));
  await getAgentTeams.mock.results.at(-1)!.value;
  await new Promise((r) => setTimeout(r));
  expect(screen.queryAllByText(/members' own work, with their prompts/)).toHaveLength(n);
});
