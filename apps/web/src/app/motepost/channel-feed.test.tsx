import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChannelFeed } from "./channel-feed";

const publish = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ api: { readMotePostFeed: read, publishMotePost: publish } }));
afterEach(() => {
  cleanup();
  read.mockReset();
});

const channel = { board: "research", channel: "results", id: "ch", group: "group", canPost: true };
const session = {
  id: "sid",
  title: "QA",
  address: "mp1_" + "X".repeat(86),
  channels: [{ ...channel, enrolled: true }],
};
const directory = {
  channels: [channel],
  sessions: [session],
  reader: { address: "reader", groups: [channel.group] },
  rosters: [],
};
const opener = {
  id: "root",
  from: session.address,
  created: 1700000000,
  body: { text: "Narrow layout check" },
};
const reply = {
  id: "response",
  from: "other",
  created: 1700001000,
  body: { text: "Verified on mobile", reply_to: opener.id },
};

it("keeps the original topic above paginated replies without duplicating it", async () => {
  read
    .mockResolvedValueOnce({ posts: [opener], replies: { root: 2 } })
    .mockResolvedValueOnce({ posts: [reply], next: reply.id })
    .mockResolvedValueOnce({
      posts: [{ ...reply, id: "earlier", body: { ...reply.body, text: "Started" } }, opener],
    });
  render(
    <ChannelFeed
      channel={channel}
      reader
      sessions={directory.sessions}
      directory={directory}
      view="topics"
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "2 replies" }));
  await screen.findByText("Verified on mobile");
  expect(within(screen.getAllByRole("article")[0]).getByText(opener.body.text)).toBeTruthy();
  fireEvent.click(screen.getByText("Older"));
  await screen.findByText("Started");
  expect(screen.getAllByText(opener.body.text)).toHaveLength(1);
  expect(read).toHaveBeenLastCalledWith(
    expect.objectContaining({ thread: opener.id, view: "chat", before: reply.id }),
  );
});

it("reveals sender and signature details on request and clears them when changing readers", async () => {
  read.mockResolvedValueOnce({ posts: [opener] }).mockResolvedValueOnce({ posts: [] });
  render(
    <ChannelFeed
      channel={channel}
      reader
      sessions={directory.sessions}
      directory={directory}
      view="chat"
    />,
  );
  const button = await screen.findByRole("button", { name: "Signature details" });
  expect(screen.queryByText(session.address)).toBeNull();
  fireEvent.click(button);
  expect(screen.getByText(session.address)).toBeTruthy();
  expect(screen.getByText(opener.id)).toBeTruthy();
  expect(screen.getByText(channel.group)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Reading as"), { target: { value: session.id } });
  await waitFor(() =>
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: session.id })),
  );
  expect(screen.queryByText(session.address)).toBeNull();
  await screen.findByText("No posts in this view yet.");
});

it("only offers personal posting with a separate grant and signs the selected thread", async () => {
  read.mockResolvedValue({ posts: [opener], replies: { root: 2 } });
  publish.mockResolvedValue({ id: "ok" });
  const props = {
    channel,
    reader: true,
    directory,
    sessions: directory.sessions,
    view: "topics" as const,
  };
  const { rerender } = render(<ChannelFeed {...props} />);
  await screen.findByRole("button", { name: "2 replies" });
  expect(screen.queryByRole("button", { name: "Send post" })).toBeNull();
  rerender(<ChannelFeed {...props} channel={{ ...channel, personalPost: true }} />);
  fireEvent.click(screen.getByRole("button", { name: "2 replies" }));
  fireEvent.change(screen.getByLabelText("Reply in thread"), {
    target: { value: "One more test." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  await waitFor(() =>
    expect(publish).toHaveBeenCalledWith({
      group: "group",
      channelId: "ch",
      address: "reader",
      text: "One more test.",
      replyTo: "root",
    }),
  );
});
