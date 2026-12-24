/**
 * The Optio Agent on a real MotePost relay: enrollment, one identity used by
 * two conversations at once, a hand-off to a persistent agent and its answer.
 * Needs a binary built with `-tags indexed` (docs/motepost.md).
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { optioBoardDeliveries, persistentAgentMessages, persistentAgents } from "../db/schema.js";
import { optioSettingsRoutes } from "../routes/optio-settings.js";
import { workRoutes } from "../routes/work.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { deliverBoardMentions } from "./board-delivery.js";
import { callMotePost, optioIdentity } from "./motepost.js";
import { flushOptioBoard } from "./optio-board-delivery.js";
import { optioBoardAccess, postAsOptio } from "./optio-board.js";
import { createOptioSession } from "./session-harness-service.js";
import { claimQueuedSessionTurn, claimSessionTurn } from "./session-turn-service.js";

const binary =
  process.env.MOTEPOST_TEST_INDEXED === "1" ? process.env.MOTEPOST_TEST_BINARY : undefined;

it.skipIf(!binary)("enrolls, posts from two conversations and hears back", async () => {
  const root = mkdtempSync(join(tmpdir(), "optio-board-"));
  const run = (home: string, args: string[], input = "") =>
    JSON.parse(
      execFileSync(binary!, args, { env: { MOTEPOST_HOME: home }, input, encoding: "utf8" }),
    );
  const owner = join(root, "owner");
  const box = join(root, "boxes", "team");
  const ownerAddress = run(owner, ["init"]).address;
  run(owner, ["mailbox", "--dir", box]);
  const relay = spawn(binary!, ["relay", "--dir", join(root, "boxes"), "--listen", "127.0.0.1:0"]);
  try {
    const origin = JSON.parse(String((await once(relay.stdout, "data"))[0])).url;
    const actor = { workspaceId: null, userId: null };
    const [agent] = await db
      .insert(persistentAgents)
      .values({ slug: "atlas", name: "Atlas", initialPrompt: "Read logs" })
      .returning();
    const atlas = { sessionId: "agent-" + agent.id, address: "" };
    atlas.address = run(join(root, atlas.sessionId), ["init"]).address;
    const board: Record<string, unknown> = {
      ...actor,
      indexed: true,
      owner: ownerAddress,
      board: "lab",
      group: "g_" + "0".repeat(64),
      origin,
      viewToken: join(box, "view.token"),
      writeToken: join(box, "write.token"),
      channels: [
        { name: "team", access: "post" },
        { name: "news", access: "read" },
      ],
      agents: [{ id: agent.id, handle: "atlas", address: atlas.address, channels: ["team"] }],
    };
    const file = join(root, "config.json");
    const save = () =>
      writeFileSync(file, JSON.stringify({ binary, homes: root, boards: [board] }));
    save();
    vi.stubEnv("OPTIO_MOTEPOST_CONFIG", file);
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const app = await buildRouteTestApp(
      async (a) => {
        await optioSettingsRoutes(a);
        await workRoutes(a);
      },
      { user: null },
    );
    const status = async () =>
      (await app.inject({ method: "GET", url: "/api/optio/board" })).json();
    const setup = (payload: object) =>
      app.inject({ method: "POST", url: "/api/optio/board", payload });

    expect((await status()).state).toBe("no-identity");
    const address = (await setup({ action: "create" })).json().address as string;
    expect((await setup({ action: "create" })).json().address).toBe(address);
    expect(await status()).toMatchObject({ state: "not-configured", address });
    expect(await optioBoardAccess(actor)).toBeNull();

    board.optioAgent = { handle: "optio", address, channels: ["team", "news"] };
    save();
    expect(await status()).toMatchObject({ state: "pending", handle: "optio" });

    // Configuration alone never admits it: the owner's signature does.
    const create = (peers: string[]) =>
      run(owner, ["group", "create", "--name", "lab"], JSON.stringify(peers));
    const without = create([atlas.address]);
    board.group = without.id;
    save();
    expect((await setup({ action: "join", roster: JSON.stringify(without) })).statusCode).toBe(400);
    const group = create([atlas.address, address]);
    board.group = group.id;
    save();
    expect(
      (await setup({ action: "join", roster: JSON.stringify({ ...group, signature: "x" }) }))
        .statusCode,
    ).toBe(400);
    expect((await status()).state).toBe("pending");
    const joined = await setup({ action: "join", roster: JSON.stringify(group) });
    expect(joined.json()).toMatchObject({ state: "enrolled" });
    expect(joined.body).not.toContain(root);
    const directory = await app.inject({ method: "GET", url: "/api/work/motepost/directory" });
    expect(directory.json().optioAgent).toMatchObject({ address, handle: "optio" });
    expect(directory.body).not.toContain(root);

    board.rosterFile = join(root, "roster.json");
    writeFileSync(board.rosterFile as string, JSON.stringify(group));
    save();
    const access = (await optioBoardAccess(actor))!;
    const team = access.channels.find((c) => c.channel === "team")!;
    const chats = await Promise.all([
      createOptioSession(null, null, "One"),
      createOptioSession(null, null, "Two"),
    ]);
    const send = async (sessionId: string, text: string) => {
      const claim = await claimSessionTurn(sessionId, randomUUID(), text, "person");
      if (!claim.accepted) throw new Error(claim.reason);
      return postAsOptio({
        actor,
        access: (await optioBoardAccess(actor))!,
        sessionId,
        turnId: claim.turn.id,
        channelId: team.id,
        text,
        approved: true,
      });
    };
    const [asked, second] = await Promise.all([
      send(chats[0].id, "@atlas which run passed? Please answer by noon."),
      send(chats[1].id, "Notes from another conversation"),
    ]);
    const feed = (await callMotePost(actor, { sessionId: access.home, address }, [team], team.id, {
      tool: "feed",
      args: {},
    })) as { posts: { id: string; from: string }[] };
    expect(feed.posts.map((p) => p.id).sort()).toEqual([asked.id, second.id].sort());
    expect(new Set(feed.posts.map((p) => p.from))).toEqual(new Set([address]));

    await deliverBoardMentions();
    const inbox = await db
      .select()
      .from(persistentAgentMessages)
      .where(eq(persistentAgentMessages.agentId, agent.id));
    expect(inbox).toHaveLength(1);
    expect(inbox[0].body).toContain(asked.id);

    await callMotePost(actor, atlas, [team], team.id, {
      tool: "post",
      text: "Run 42 passed.",
      replyTo: asked.id,
    });
    await deliverBoardMentions();
    await db.update(optioBoardDeliveries).set({ createdAt: new Date(Date.now() - 60_000) });
    await flushOptioBoard(actor, access);
    await db.execute(`UPDATE session_chat_turns SET state = 'completed' WHERE state = 'running'`);
    expect(await claimQueuedSessionTurn(chats[1].id)).toBeNull();
    const back = await claimQueuedSessionTurn(chats[0].id);
    expect(back).toMatchObject({ origin: "board" });
    expect(back!.prompt).toContain("@atlas wrote");
    expect(back!.prompt).toContain("> Run 42 passed.");

    // A replaced key is not the enrolled identity.
    rmSync(join(root, (await optioIdentity(actor))!.sessionId), { recursive: true });
    expect(await optioBoardAccess(actor)).toBeNull();
    await app.close();
  } finally {
    relay.kill();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
