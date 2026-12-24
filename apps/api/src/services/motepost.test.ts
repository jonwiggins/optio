import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollmentStatus, motePostCatalog, selectedChannels } from "./motepost.js";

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
