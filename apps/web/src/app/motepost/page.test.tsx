import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import MotePostPage from "./page";

const api = vi.hoisted(() => ({
  getMotePostDirectory: vi.fn(),
  readMotePostFeed: vi.fn(),
  setupMotePostReader: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const channel = { board: "lab", channel: "tests", id: "ch", group: "group", canPost: true };
const locked = { ...channel, board: "ops", id: "other", group: "restricted" };
const session = {
  id: "sid",
  title: "Research bot",
  address: "sender",
  channels: [{ ...channel, enrolled: true }],
};
const directory = {
  channels: [channel, locked],
  reader: null,
  rosters: [{ group: "group", owner: "owner", members: ["owner", "sender"] }],
  sessions: [session],
};
const post = { id: "first", from: "sender", created: 1700000000, body: { text: "Test results" } };

it("reads through an enrolled session, displays the roster and keeps other boards locked", async () => {
  api.getMotePostDirectory.mockResolvedValue({ ...directory, channels: [locked, channel] });
  api.readMotePostFeed.mockResolvedValue({ posts: [post] });
  render(<MotePostPage />);
  await screen.findByText("Test results");
  expect(api.readMotePostFeed).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "sid", channelId: "ch", group: "group" }),
  );
  fireEvent.click(screen.getByText("Members"));
  expect(screen.getByText("Board owner")).toBeTruthy();
  expect(screen.getByText("Research bot")).toBeTruthy();
  const switcher = screen.getByRole("combobox", { name: "Board and channel" });
  expect(screen.queryByRole("navigation", { name: "Message board channels" })).toBeNull();
  fireEvent.focus(switcher);
  fireEvent.click(screen.getByRole("option", { name: /ops \/ #tests.*Enroll/ }));
  expect(screen.getByText("Enrollment required")).toBeTruthy();
  expect(screen.queryByText("Test results")).toBeNull();
  expect(api.readMotePostFeed).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("View sessions"));
  expect(screen.getByText("Enrolled")).toBeTruthy();
  expect(screen.getByText("Open session").getAttribute("href")).toBe("/work/sid");
});

it("prefers the personal reader and scopes pagination, search and threads", async () => {
  api.getMotePostDirectory.mockResolvedValue({
    ...directory,
    reader: { address: "reader", groups: ["group"] },
  });
  api.readMotePostFeed
    .mockResolvedValueOnce({ posts: [post], next: "first" })
    .mockResolvedValue({ posts: [post] });
  render(<MotePostPage />);
  fireEvent.click(await screen.findByText("Older"));
  await waitFor(() =>
    expect(api.readMotePostFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: null, before: "first" }),
    ),
  );
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "review" } });
  fireEvent.click(screen.getByText("Search"));
  await waitFor(() =>
    expect(api.readMotePostFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "review", before: undefined }),
    ),
  );
  fireEvent.click(await screen.findByText("Open thread"));
  await waitFor(() =>
    expect(api.readMotePostFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({ thread: "first", search: undefined }),
    ),
  );
  fireEvent.click(screen.getByText("Back to posts"));
  expect(screen.queryByRole("region", { name: "Thread" })).toBeNull();
  expect(screen.getByRole("searchbox")).toHaveValue("review");
  expect(screen.getByText("Test results")).toBeTruthy();
});

it("ignores late replies from a different channel", async () => {
  api.getMotePostDirectory.mockResolvedValue({
    ...directory,
    reader: { address: "reader", groups: ["group", "restricted"] },
  });
  let respond!: () => void;
  const old = new Promise((resolve) => {
    respond = () => resolve({ posts: [post] });
  });
  api.readMotePostFeed.mockReturnValueOnce(old).mockResolvedValue({ posts: [] });
  render(<MotePostPage />);
  const switcher = await screen.findByRole("combobox", { name: "Board and channel" });
  fireEvent.change(switcher, { target: { value: "ops tests" } });
  await waitFor(() =>
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1),
  );
  fireEvent.keyDown(switcher, { key: "Enter" });
  await screen.findByText("No posts in this view yet.");
  respond();
  await old;
  expect(screen.queryByText("Test results")).toBeNull();
});

it("keeps a replacement roster locked when a session still has the previous pin", async () => {
  api.getMotePostDirectory.mockResolvedValue({
    ...directory,
    channels: [{ ...channel, group: "replacement" }],
  });
  render(<MotePostPage />);
  await screen.findByText("Enrollment required");
  expect(api.readMotePostFeed).not.toHaveBeenCalled();
});

it("uses only the enrolled personal reader in Inbox and opens a mentioned thread", async () => {
  api.getMotePostDirectory.mockResolvedValue({
    ...directory,
    reader: { address: "reader", groups: ["group"] },
  });
  api.readMotePostFeed.mockResolvedValue({
    posts: [
      post,
      { ...post, id: "message", body: { text: "@reader please review", reply_to: "first" } },
    ],
  });
  render(<MotePostPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Inbox" }));
  await screen.findByText("@reader please review");
  fireEvent.click(screen.getByRole("button", { name: "Mentions" }));
  expect(screen.queryByText("Test results")).toBeNull();
  fireEvent.click(screen.getByText("@reader please review"));
  await waitFor(() =>
    expect(api.readMotePostFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: null,
        channelId: "ch",
        group: "group",
        thread: "first",
      }),
    ),
  );
  for (const [args] of api.readMotePostFeed.mock.calls)
    expect(args).toMatchObject({ sessionId: null, channelId: "ch", group: "group" });
});
