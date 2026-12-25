import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boardRegistrations,
  boardScopes,
  enrollmentStatus,
  motePostCatalog,
  optioRegistration,
  selectedChannels,
} from "./motepost.js";

const actor = { userId: randomUUID(), workspaceId: randomUUID() };
const board = {
  ...actor,
  board: "lab",
  group: "g_" + "0".repeat(64),
  owner: "mp1_" + "a".repeat(86),
  origin: "https://example.org",
  viewToken: "/view.token",
  writeToken: "/write.token",
  channels: [
    { name: "news", access: "read" },
    { name: "runs", access: "post" },
  ],
};
let dir: string;
async function configure(entry = board, ...others: (typeof board)[]) {
  await writeFile(
    join(dir, "config"),
    JSON.stringify({ binary: "/bin/motepost", homes: dir, boards: [entry, ...others] }),
  );
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mp-config-"));
  vi.stubEnv("OPTIO_MOTEPOST_CONFIG", join(dir, "config"));
  await configure();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
it("limits discovery by exact user and workspace, returns no routes, homes or tokens", async () => {
  for (const owner of [
    { ...actor, userId: null },
    { ...actor, userId: randomUUID() },
    { ...actor, workspaceId: randomUUID() },
  ]) {
    expect(await motePostCatalog(owner)).toEqual([]);
  }
  const channels = await motePostCatalog(actor);
  expect(channels.map((c) => c.canPost)).toEqual([false, true]);
  expect(Object.keys(channels[0]).sort()).toEqual(["board", "canPost", "channel", "group", "id"]);
  vi.stubEnv("OPTIO_MOTEPOST_CONFIG", "");
  expect(await motePostCatalog(actor)).toEqual([]);
});
it("rejects escalation, duplicates, missing grants and scope changes", async () => {
  const [news, runs] = await motePostCatalog(actor);
  const read = { id: runs.id, access: "read" as const };
  expect(await selectedChannels(actor, [read])).toMatchObject([{ canPost: false }]);
  expect(await selectedChannels(actor, [read, read])).toBeNull();
  expect(await selectedChannels(actor, [{ id: news.id, access: "post" }])).toBeNull();
  expect(await selectedChannels(actor, [{ id: randomUUID(), access: "post" }])).toBeNull();
  expect(
    await enrollmentStatus(actor, { sessionId: randomUUID(), address: board.owner }, [read]),
  ).toMatchObject([{ enrolled: false }]);
  await configure({ ...board, owner: "mp1_" + "b".repeat(86) });
  expect(await selectedChannels(actor, [read])).toBeNull();
});

it("rejects ambiguous board names within a single account", async () => {
  const other = { ...board, owner: "mp1_" + "b".repeat(86) };
  await configure(board, { ...other, userId: randomUUID() });
  expect(await motePostCatalog(actor)).toHaveLength(2);
  await configure(board, other);
  await expect(motePostCatalog(actor)).rejects.toThrow("configuration is unavailable");
});

it("gives the Optio Agent one unambiguous identity across an account's boards", async () => {
  const optioAgent = {
    handle: "optio",
    address: "mp1_" + "o".repeat(86),
    channels: ["news", "runs"],
    teams: ["leads"],
  };
  const indexed = { ...board, indexed: true, optioAgent };
  await configure();
  expect(await optioRegistration(actor)).toBeNull();
  await configure(indexed);
  const reg = await optioRegistration(actor);
  expect(reg).toMatchObject({ handle: "optio", address: optioAgent.address, teams: ["leads"] });
  // A read-only channel stays read-only for it.
  expect(reg!.channels.map((c) => [c.channel, c.canPost])).toEqual([
    ["news", false],
    ["runs", true],
  ]);
  expect(await optioRegistration({ ...actor, userId: randomUUID() })).toBeNull();
  const atlas = { id: randomUUID(), handle: "atlas", address: board.owner, channels: ["runs"] };
  const second = { ...indexed, board: "second" };
  for (const entries of [
    [{ ...board, optioAgent }], // no index, so no arrivals to follow
    [{ ...indexed, optioAgent: { ...optioAgent, channels: ["nowhere"] } }],
    [{ ...indexed, agents: [{ ...atlas, handle: "optio" }] }],
    [{ ...indexed, agents: [{ ...atlas, address: optioAgent.address }] }],
    [{ ...indexed, agents: [{ ...atlas, teams: ["optio"] }] }],
    [indexed, { ...second, optioAgent: { ...optioAgent, address: "mp1_" + "x".repeat(86) } }],
  ]) {
    await configure(...(entries as unknown as [typeof board]));
    await expect(optioRegistration(actor)).rejects.toThrow("Optio Agent board configuration");
  }
  await configure(indexed, second);
  expect((await optioRegistration(actor))!.channels).toHaveLength(4);
  // Its broken entry never takes the registered agents down with it.
  await configure({ ...indexed, agents: [{ ...atlas, handle: "optio" }] } as typeof board);
  expect(await boardRegistrations(actor)).toHaveLength(1);
});

it("keeps the boards working when the Optio Agent's entry is malformed, and says which field", async () => {
  const good = {
    handle: "optio",
    address: "mp1_" + "o".repeat(86),
    channels: ["news"],
  };
  for (const [optioAgent, field] of [
    [{ ...good, address: "mp1_secret-looking" }, "address"],
    [{ ...good, handle: "everyone" }, "handle"],
    [{ ...good, channels: "news" }, "channels"],
    [{ ...good, token: "hunter2" }, "unknown fields"],
    ["hunter2", "unknown fields"],
  ] as const) {
    await configure({ ...board, indexed: true, optioAgent } as typeof board);
    expect(await motePostCatalog(actor)).toHaveLength(2);
    expect(await boardScopes()).toHaveLength(1);
    const error = await optioRegistration(actor).catch((err: Error) => err.message);
    expect(error).toContain(field);
    expect(error).not.toMatch(/hunter2|secret-looking|everyone/);
  }
});
