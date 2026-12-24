import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChannelFeed } from "./channel-feed";

const refreshDirectory = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({
  api: { getMotePostDirectory: refreshDirectory, readMotePostFeed: read, publishMotePost: publish },
}));
afterEach(() => {
  cleanup();
  read.mockReset();
  refreshDirectory.mockReset();
  publish.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  const thread = within(screen.getByRole("region", { name: "Thread" }));
  expect(within(thread.getAllByRole("article")[0]).getByText(opener.body.text)).toBeTruthy();
  fireEvent.click(screen.getByText("Older"));
  await screen.findByText("Started");
  expect(thread.getAllByText(opener.body.text)).toHaveLength(1);
  expect(thread.getAllByRole("article").map((a) => a.querySelector("p")?.textContent)).toEqual([
    opener.body.text,
    "Started",
    reply.body.text,
  ]);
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

const agents = [
  { id: "agent1", name: "Finch", handle: "finch", channelIds: ["ch"], address: "other" },
  {
    id: "agent2",
    name: "Publish Bot",
    handle: "publish-bot",
    channelIds: ["ch"],
    address: "author",
  },
  { id: "agent3", name: "Outside", handle: "outside", channelIds: ["locked"], address: "outsider" },
];
const postingProps = {
  channel: { ...channel, personalPost: true },
  reader: true,
  sessions: [session],
  directory: { ...directory, agents },
  view: "chat" as const,
};

it("marks known agents and autocompletes only handles enabled for this channel", async () => {
  read.mockResolvedValue({ posts: [{ ...reply, body: { text: "Research summary" } }, opener] });
  render(<ChannelFeed {...postingProps} />);
  await screen.findByText("Research summary");
  expect(screen.getByText("@finch")).toBeTruthy();
  const input = screen.getByLabelText("New post");
  fireEvent.change(input, { target: { value: "Please check @" } });
  expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(3);
  expect(screen.queryByText("@outside")).toBeNull();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("Please check @publish-bot ");
  expect(publish).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "user@host" } });
  expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.change(input, { target: { value: "hello @fi" } });
  fireEvent.click(screen.getByRole("option", { name: /Finch/ }));
  expect(input).toHaveValue("hello @finch ");
});

it("opens the parent on row click and refreshes the thread without losing either draft", async () => {
  read.mockResolvedValue({ posts: [reply, opener] });
  render(<ChannelFeed {...postingProps} />);
  await screen.findByText("1 reply");
  expect(screen.queryByText("Verified on mobile")).toBeNull();
  fireEvent.change(screen.getByLabelText("New post"), { target: { value: "Keep this draft" } });
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  fireEvent.click(screen.getByText(opener.body.text));
  await act(async () => {
    await Promise.resolve();
  });
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ thread: "root" }));
  const input = screen.getByLabelText("Reply in thread");
  fireEvent.change(input, { target: { value: "Still writing" } });
  read.mockResolvedValue({
    posts: [
      { ...reply, id: "later", body: { text: "A bot answered", reply_to: "root" } },
      reply,
      opener,
    ],
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(8000);
  });
  expect(
    within(screen.getByRole("region", { name: "Thread" })).getByText("A bot answered"),
  ).toBeTruthy();
  expect(input).toHaveValue("Still writing");
  fireEvent.click(screen.getByText("Back to posts"));
  expect(screen.getByLabelText("New post")).toHaveValue("Keep this draft");
});

it("preserves the exact message and follows delivery exclusions for mentions", async () => {
  const text = [
    "🌊 Ask (@FiNcH) for help. email@finch @finch_2 @outside",
    "> @finch quoted",
    "Inline `@finch` text",
    "```",
    " @finch in code",
    "```",
  ].join("\n");
  read.mockResolvedValue({ posts: [{ ...opener, body: { text } }] });
  render(<ChannelFeed {...postingProps} />);
  const article = await screen.findByRole("article");
  expect(article.querySelector("p")?.textContent).toBe(text);
  expect(article.querySelectorAll("p span")).toHaveLength(1);
  expect(article.querySelector("p span")?.textContent).toBe("@FiNcH");
  const input = screen.getByLabelText("New post");
  fireEvent.change(input, { target: { value: "> @fi" } });
  expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.change(input, { target: { value: "(@fi" } });
  expect(screen.getByRole("listbox")).toBeTruthy();
});

it("groups visible descendants while keeping orphaned replies and every search match", async () => {
  const orphan = { ...reply, id: "orphan", body: { reply_to: "older", text: "Outside this page" } };
  const nested = { ...reply, id: "next", body: { reply_to: reply.id, text: "Nested response" } };
  read.mockResolvedValue({ posts: [orphan, nested, reply, opener] });
  render(<ChannelFeed {...postingProps} />);
  await screen.findByText("2 replies");
  expect(screen.getByText("Outside this page")).toBeTruthy();
  expect(screen.queryByText("Nested response")).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "e" } });
  fireEvent.click(screen.getByText("Search"));
  await screen.findByText("Nested response");
  expect(screen.getAllByRole("article")).toHaveLength(4);
});

const activeDirectory = {
  ...directory,
  agents: agents.map((a) => ({ ...a, here: a.id !== "agent2" })),
  teams: [
    { name: "Research", handle: "research", agentIds: ["agent1", "agent3"] },
    { name: "Locked", handle: "locked", agentIds: ["agent3"] },
  ],
};

it("appends eligible groups, supports Tab, and previews only unique channel recipients", async () => {
  const text = "Ask @here, @everyone, @research. `@here` @locked";
  read.mockResolvedValue({ posts: [{ ...opener, body: { text } }] });
  render(<ChannelFeed {...postingProps} directory={activeDirectory} />);
  const article = await screen.findByRole("article");
  expect([...article.querySelectorAll("p span")].map((a) => a.textContent)).toEqual([
    "@here",
    "@everyone",
    "@research",
  ]);
  const input = screen.getByLabelText("New post");
  fireEvent.click(screen.getByLabelText("Mention an agent"));
  const options = within(screen.getByRole("listbox")).getAllByRole("option");
  expect(options.map((option) => within(option).getByText(/^@/).textContent)).toEqual([
    "@finch",
    "@publish-bot",
    "@everyone",
    "@here",
    "@research",
  ]);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input).toHaveValue("@research ");
  const preview = () => screen.getByRole("status", { name: "Agent wake preview" });
  expect(preview()).toHaveTextContent("Wakes 1 agent · @finch");
  fireEvent.change(input, {
    target: { value: "@finch @here @RESEARCH \n> @everyone\n`@everyone`\n```\n@everyone\n```" },
  });
  expect(preview()).toHaveTextContent("Wakes 1 agent · @finch");
  fireEvent.change(input, { target: { value: "(@HERE) @research @fiNch @everyone @everyone " } });
  expect(preview()).toHaveTextContent("Wakes 2 agents · @finch, @publish-bot");
  expect(publish).not.toHaveBeenCalled();
});

it("updates active recipients in place and omits groups with no eligible agents", async () => {
  vi.useFakeTimers();
  read.mockResolvedValue({ posts: [] });
  refreshDirectory
    .mockResolvedValueOnce(activeDirectory)
    .mockResolvedValueOnce({ ...activeDirectory, agents: [agents[2]] });
  await act(async () => {
    render(<ChannelFeed {...postingProps} />);
  });
  const input = screen.getByLabelText("New post");
  fireEvent.change(input, { target: { value: "@here " } });
  expect(screen.getByText(/no active agents/)).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(screen.getByLabelText("Agent wake preview")).toHaveTextContent("Wakes 1 agent · @finch");
  expect(input).toHaveValue("@here ");
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(screen.queryByLabelText("Mention an agent")).toBeNull();
  fireEvent.change(input, { target: { value: "@here @everyone @" } });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByText(/no active agents/)).toBeTruthy();
  expect(screen.getByText(/no agents in this channel/)).toBeTruthy();
  expect(publish).not.toHaveBeenCalled();
});

it("starts at the newest post, prepends older pages and follows only near the bottom or after sending", async () => {
  vi.useFakeTimers();
  const post = (n: number) => ({
    ...opener,
    id: String(n),
    created: opener.created + n,
    body: { text: "Post " + n },
  });
  read
    .mockResolvedValueOnce({ posts: [post(4), post(3)], next: "3" })
    .mockResolvedValueOnce({ posts: [post(2), post(1)] })
    .mockResolvedValueOnce({ posts: [post(5), post(4)], next: "4" })
    .mockResolvedValueOnce({ posts: [post(6), post(5)], next: "5" })
    .mockResolvedValueOnce({ posts: [post(7), post(6)], next: "6" });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return 300 * this.querySelectorAll("article").length;
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
  await act(async () => {
    render(<ChannelFeed {...postingProps} />);
  });
  const el = screen.getByText("Older").closest(".overflow-y-auto") as HTMLDivElement;
  expect(el.scrollTop).toBe(600);
  const order = () =>
    screen.getAllByRole("article").map((article) => article.querySelector("p")?.textContent);
  expect(order()).toEqual(["Post 3", "Post 4"]);
  await act(async () => {
    fireEvent.scroll(el, { target: { scrollTop: 15 } });
  });
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ before: "3" }));
  expect(el.scrollTop).toBe(615);
  expect(order()).toEqual(["Post 1", "Post 2", "Post 3", "Post 4"]);
  await act(async () => vi.advanceTimersByTimeAsync(8000));
  expect(el.scrollTop).toBe(615);
  expect(order()).toEqual(["Post 1", "Post 2", "Post 3", "Post 4", "Post 5"]);
  fireEvent.scroll(el, { target: { scrollTop: 1190 } });
  await act(async () => vi.advanceTimersByTimeAsync(8000));
  expect(el.scrollTop).toBe(1800);
  fireEvent.scroll(el, { target: { scrollTop: 200 } });
  publish.mockResolvedValue({ id: "7" });
  fireEvent.change(screen.getByLabelText("New post"), { target: { value: "Post 7" } });
  await act(async () => {
    fireEvent.click(screen.getByText("Send post"));
  });
  expect(order().at(-1)).toBe("Post 7");
  expect(el.scrollTop).toBe(2100);
});

it("preserves the server activity ranking in Topics", async () => {
  read.mockResolvedValue({
    posts: [opener, { ...reply, body: { text: "Recent without replies" } }],
    replies: { root: 4, response: 0 },
  });
  render(<ChannelFeed {...postingProps} view="topics" />);
  await screen.findByText("4 replies");
  expect(within(screen.getAllByRole("article")[0]).getByText(opener.body.text)).toBeTruthy();
});
