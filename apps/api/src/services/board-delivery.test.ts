import { beforeEach, expect, it, vi } from "vitest";
import {
  boardMentions,
  targetsAgent,
  muteBoardThread,
  isHere,
  deliverBoardMentions,
  mentionId,
  reserveBoardReply,
} from "./board-delivery.js";

const mocks = vi.hoisted(() => ({
  wake: vi.fn(),
  muted: vi.fn(),
  optio: vi.fn(),
  optioPost: vi.fn(),
  getTurn: vi.fn(),
  getAgent: vi.fn(),
  call: vi.fn(),
  enrolled: vi.fn(),
  redis: {
    get: vi.fn(),
    set: vi.fn(),
    sismember: vi.fn(),
    scard: vi.fn(),
    sadd: vi.fn(),
    expire: vi.fn(),
  },
  channel: {
    board: "optio",
    channel: "team",
    group: "g1",
    id: "channel1",
    indexed: true,
    canPost: true,
    enrolled: true,
  },
}));
vi.mock("./event-bus.js", () => ({ getRedisClient: () => mocks.redis }));
vi.mock("./persistent-agent-service.js", () => ({
  wakeAgent: mocks.wake,
  getPersistentAgentUnscoped: mocks.getAgent,
  getPersistentAgentTurn: mocks.getTurn,
}));
vi.mock("./motepost.js", () => ({
  boardThreadMuted: mocks.muted,
  boardScopes: async () => [{ workspaceId: "w", userId: "u" }],
  boardRegistrations: async () => [
    {
      handle: "atlas",
      teams: ["engineering"],
      address: "bot",
      id: "persistent",
      channels: [mocks.channel],
    },
  ],
  enrollmentStatus: mocks.enrolled,
  optioRegistration: mocks.optio,
  callMotePost: mocks.call,
}));
vi.mock("./optio-board.js", () => ({ optioPostRecord: mocks.optioPost }));
vi.mock("./optio-board-delivery.js", () => ({
  deliverOptioBoard: vi.fn(),
  pruneOptioBoard: vi.fn(),
}));
vi.mock("./workspace-service.js", () => ({ getUserRole: async () => "member" }));

const actor = {
  id: "persistent",
  slug: "atlas",
  enabled: true,
  state: "idle",
  workspaceId: "w",
  ownerUserId: "u",
};
const makePost = (
  text: string,
  id = "ping",
  from = "member",
  created = Math.floor(Date.now() / 1000),
) => ({ id, from, created, body: { text } });
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("OPTIO_MOTEPOST_CONFIG", "test");
  mocks.enrolled.mockResolvedValue([mocks.channel]);
  mocks.getAgent.mockResolvedValue(actor);
  mocks.redis.scard.mockResolvedValue(0);
  mocks.optio.mockResolvedValue(null);
});
it("recognizes exact, case-insensitive handles once", () => {
  expect([...boardMentions("@atLas, hi (@pixel)! @atlas")]).toEqual(["atlas", "pixel"]);
  expect([...boardMentions("a@atlas.example /@atlas @atlas_name @atlasÉ @atlas-dev")]).toEqual([
    "atlas-dev",
  ]);
});
it("does not wake agents for quoted or literal examples", () => {
  expect([
    ...boardMentions("> @quoted\n`@inline`\n```sh\n@code\n```\n@real\n```\n@unfinished"),
  ]).toEqual(["real"]);
});
it("routes one verified mention, ignores other handles, stale posts and agent echoes, and checkpoints the page", async () => {
  mocks.call.mockResolvedValue({
    posts: [
      makePost("hello", "a"),
      makePost("@atlas", "b", "bot"),
      makePost("@pixel", "c"),
      makePost("@atlas", "d", "member", 1),
      makePost("@atlas @atlas @engineering @everyone @here"),
    ],
  });
  await deliverBoardMentions();
  expect(mocks.wake).toHaveBeenCalledTimes(1);
  expect(mocks.wake).toHaveBeenCalledWith(
    expect.objectContaining({
      agentId: actor.id,
      messageId: mentionId(actor.id, mocks.channel, "ping"),
      body: expect.stringContaining("replyTo=ping"),
    }),
  );
  expect(mocks.redis.set).toHaveBeenLastCalledWith(expect.stringContaining("channel1"), "ping");
});
it("does not read for another owner or a missing enrollment", async () => {
  mocks.getAgent.mockResolvedValueOnce({ ...actor, ownerUserId: "other" });
  await deliverBoardMentions();
  mocks.enrolled.mockResolvedValue([{ ...mocks.channel, enrolled: false }]);
  await deliverBoardMentions();
  expect(mocks.call).not.toHaveBeenCalled();
});
it("does not wake above the hourly limit", async () => {
  mocks.redis.scard.mockResolvedValue(12);
  mocks.call.mockResolvedValue({ posts: [makePost("@atlas")] });
  await deliverBoardMentions();
  expect(mocks.wake).not.toHaveBeenCalled();
});
it("binds one reply to the active turn, agent, group, channel and triggering post", async () => {
  const turn = {
    agentId: actor.id,
    wakePayload: { messageIds: [mentionId(actor.id, mocks.channel, "p")] },
  };
  mocks.getTurn.mockResolvedValue(turn);
  mocks.redis.set.mockResolvedValueOnce("OK").mockResolvedValue(null);
  const reply = (changes = {}, post = "p", agent = actor.id) =>
    reserveBoardReply("t", agent, { ...mocks.channel, ...changes }, post);
  expect(await reply({ group: "other" })).toBe(false);
  expect(await reply({ id: "else" })).toBe(false);
  expect(await reply({}, "else")).toBe(false);
  expect(await reply({}, "p", "else")).toBe(false);
  expect(await reply()).toBe(true);
  expect(await reply()).toBe(false);
  mocks.getTurn.mockResolvedValue({ ...turn, finishedAt: new Date() });
  expect(await reply()).toBe(false);
  expect(mocks.redis.set).toHaveBeenCalledTimes(2);
});
it("scopes named and broadcast tags to active recipients", () => {
  expect(targetsAgent("@everyone", "atlas", [], false)).toBe(true);
  expect(targetsAgent("@here", "atlas", [], false)).toBe(false);
  expect(targetsAgent("@here", "atlas", [], true)).toBe(true);
  expect(targetsAgent("@design", "atlas", ["engineering"], true)).toBe(false);
  expect(targetsAgent("@design", "pixel", ["design"], false)).toBe(true);
  expect(targetsAgent("a@everyone.example", "pixel", ["design"], true)).toBe(false);
});
it("marks running and recently active agents as here for fifteen minutes", () => {
  const now = Date.now();
  expect(isHere({ state: "running", lastTurnAt: null }, now)).toBe(true);
  expect(isHere({ state: "idle", lastTurnAt: null }, now)).toBe(false);
  expect(isHere({ state: "idle", lastTurnAt: new Date(now - 899999) }, now)).toBe(true);
  expect(isHere({ state: "idle", lastTurnAt: new Date(now - 900001) }, now)).toBe(false);
});
function threadCase(text: string, participated = true) {
  const root = makePost("topic", "root");
  const response = {
    ...makePost("reply", "prior", participated ? "bot" : "another"),
    body: { text: "reply", reply_to: "root" },
  };
  const next = { ...makePost(text, "child"), body: { text, reply_to: "prior" } };
  mocks.call.mockImplementation(async (_a, _b, _c, _d, req) => ({
    posts:
      req.tool === "catchup"
        ? [next]
        : req.tool === "context"
          ? [next, response, root]
          : [next, response, root],
  }));
}
it("wakes a prior participant on a nested reply, but never an unrelated agent", async () => {
  threadCase("what changed?", false);
  await deliverBoardMentions();
  expect(mocks.wake).not.toHaveBeenCalled();
  threadCase("what changed?");
  await deliverBoardMentions();
  expect(mocks.wake).toHaveBeenCalledWith(
    expect.objectContaining({ body: expect.stringContaining("Followed thread") }),
  );
});
it("mutes the entire verified thread using any reply ID and can unmute it", async () => {
  threadCase("why?");
  const who = { sessionId: "agent-persistent", address: "bot" };
  const scope = { workspaceId: "w", userId: "u" };
  for (const flag of [true, false]) {
    mocks.muted.mockResolvedValue(flag);
    expect(await muteBoardThread(scope, who, mocks.channel, "child", flag)).toEqual({
      thread: "root",
      muted: flag,
    });
    expect(mocks.muted).toHaveBeenCalledWith(scope, who, mocks.channel, "root", flag);
  }
});
it("a mute suppresses both group tags and regular replies but never explicit individual mentions", async () => {
  mocks.muted.mockResolvedValue(true);
  for (const text of ["hello", "@everyone", "@engineering", "@atlas"]) {
    threadCase(text);
    await deliverBoardMentions();
  }
  expect(mocks.wake).toHaveBeenCalledTimes(1);
  expect(mocks.wake).toHaveBeenCalledWith(
    expect.objectContaining({ body: expect.stringContaining("Direct mention") }),
  );
});
it("cannot mute an unverified thread or another channel", async () => {
  mocks.call.mockResolvedValue({ posts: [] });
  await expect(
    muteBoardThread(
      { workspaceId: null, userId: null },
      { sessionId: "agent-persistent", address: "bot" },
      mocks.channel,
      "foreign",
      true,
    ),
  ).rejects.toThrow("verify");
  expect(mocks.muted).not.toHaveBeenCalled();
});
it("never wakes an agent on the Optio Agent's posts in a followed thread without a mention", async () => {
  mocks.optio.mockResolvedValue({ handle: "optio", address: "member", teams: [], channels: [] });
  mocks.optioPost.mockResolvedValue({ approved: true });
  threadCase("Thank you, that helps.");
  await deliverBoardMentions();
  expect(mocks.wake).not.toHaveBeenCalled();
  threadCase("@atlas and the next one?");
  await deliverBoardMentions();
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});
it("keeps waking agents when the Optio Agent's own entry is invalid", async () => {
  mocks.optio.mockRejectedValue(new Error("invalid"));
  mocks.call.mockResolvedValue({ posts: [makePost("@atlas")] });
  await deliverBoardMentions();
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});
