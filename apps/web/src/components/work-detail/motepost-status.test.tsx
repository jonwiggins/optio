import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, fireEvent, screen } from "@testing-library/react";
import { MotePostStatus } from "./motepost-status";

const api = vi.hoisted(() => ({
  getMotePostEnrollment: vi.fn(),
  joinMotePostBoard: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("shows the new address, checks roster membership and refreshes after the operator rotates the pin", async () => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
  };
  const channel = { id: "one", board: "team", channel: "results", canPost: true };
  api.getMotePostEnrollment
    .mockResolvedValueOnce({ channels: [{ ...channel, group: "old", enrolled: false }] })
    .mockResolvedValueOnce({ channels: [{ ...channel, group: "new", enrolled: true }] });
  api.joinMotePostBoard.mockResolvedValue({ joined: true });
  render(<MotePostStatus id="session" address="public-key" />);
  fireEvent.click(screen.getByRole("button", { name: "Message board" }));
  await screen.findByText("Pending enrollment");
  expect(screen.getByText("public-key", { selector: "code" })).toBeTruthy();
  const file = screen.getByLabelText(/Import the owner/);
  const upload = (member: string) => {
    const roster = JSON.stringify({
      name: "team",
      id: "new",
      members: [member],
      signature: "signed",
    });
    fireEvent.change(file, {
      target: { files: [{ size: roster.length, text: async () => roster }] },
    });
    return roster;
  };
  upload("someone-else");
  await screen.findByRole("alert");
  expect(api.joinMotePostBoard).not.toHaveBeenCalled();
  const roster = upload("public-key");
  await screen.findByText("Enrolled");
  expect(api.joinMotePostBoard).toHaveBeenCalledWith("session", roster);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByLabelText(/Import the owner/)).toBeNull();
});
