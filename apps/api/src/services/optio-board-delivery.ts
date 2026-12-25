/**
 * Board posts for the Optio Agent: which ones concern it, which conversation
 * they belong to, and whether one may start a (paid) turn.
 *
 * A reply under one of its posts, or a mention of its handle, is recorded once
 * per signed post (`optio_board_deliveries`) and handed to the conversation
 * that wrote the nearest post it answers, else the default one. Posts from the person's own
 * profile or their registered agents start a turn through the session's
 * durable queue, batched per thread and rate limited, with origin `board`.
 * Anyone else's are only shown in the conversation.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { parseIntEnv, type MotePostChannel, type MotePostFeed } from "@optio/shared";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  optioBoardDeliveries,
  optioBoardPosts,
  sessionChatEvents,
  sessionChatTurns,
} from "../db/schema.js";
import { logger } from "../logger.js";
import { boardMentions, threadTrail } from "./board-delivery.js";
import { claimKey, withClaimLock } from "./claim-lock.js";
import { getRedisClient } from "./event-bus.js";
import { boardRegistrations, callMotePost, personalReader } from "./motepost.js";
import { messageFrame } from "./turn-origin.js";
import {
  boardTurnShown,
  boardTurnsSince,
  optioBoardAccess,
  optioPostRecord,
  type BoardActor,
  type OptioBoardAccess,
} from "./optio-board.js";

type Post = MotePostFeed["posts"][number];
type Delivery = typeof optioBoardDeliveries.$inferSelect;

/** Replies that arrive together become one turn. */
const BATCH_WAIT_MS = parseIntEnv("OPTIO_BOARD_BATCH_WAIT_MS", 10_000);
const BATCH_MAX = 10;
const TURNS_PER_HOUR = 12;
const TURNS_PER_THREAD = 6;
/** Posts from people and agents outside the account, shown per hour. */
const SHOWN_PER_HOUR = 30;
/** Older than this, a post is shown without starting work; older than a day, skipped. */
const FRESH_SECONDS = 1800;
const SHOW_SECONDS = 86_400;
const TEXT_MAX = 6000;
const HOUR_MS = 3_600_000;

const shortAddress = (address: string) => address.slice(0, 13) + "…" + address.slice(-6);

/** The conversation the thread belongs to, if it is still this account's own. */
async function threadConversation(
  actor: BoardActor,
  access: OptioBoardAccess,
  group: string,
  trail: Post[],
) {
  const mine = trail.filter((p) => p.from === access.address).map((p) => p.id);
  if (!mine.length) return null;
  const rows = await db
    .select({ postId: optioBoardPosts.postId, session: interactiveSessions })
    .from(optioBoardPosts)
    .innerJoin(interactiveSessions, eq(interactiveSessions.id, optioBoardPosts.sessionId))
    .where(
      and(
        eq(optioBoardPosts.address, access.address),
        eq(optioBoardPosts.groupId, group),
        inArray(optioBoardPosts.postId, mine),
      ),
    );
  // The trail runs from the reply up, so the nearest post of its own comes
  // first: whoever asked last gets the answer, then whoever started the thread.
  for (const id of mine) {
    const session = rows.find((r) => r.postId === id)?.session;
    if (
      session?.assistant &&
      session.state === "active" &&
      session.userId === actor.userId &&
      session.workspaceId === actor.workspaceId
    )
      return session.id;
  }
  return null;
}

async function defaultConversation(actor: BoardActor) {
  const { ensureOptioSession } = await import("./session-harness-service.js");
  return (await ensureOptioSession(actor.userId, actor.workspaceId)).id;
}

async function checkPost(
  actor: BoardActor,
  access: OptioBoardAccess,
  channel: MotePostChannel,
  senders: { person: string | null; agents: Map<string, string> },
  post: Post,
) {
  const now = Date.now() / 1000;
  if (post.created < now - SHOW_SECONDS) return;
  if (post.from === access.address) {
    // Settles who asked when the relay's answer to the post was lost.
    await optioPostRecord(access.address, channel, post);
    return;
  }
  const text = post.body.text ?? "";
  const person = post.from === senders.person;
  const agent = senders.agents.get(post.from);
  const tags = boardMentions(text);
  const identity = { sessionId: access.home, address: access.address };
  // An older parent may be missing. What can be read still says whom it answers.
  const trail = post.body.reply_to
    ? (await threadTrail(actor, identity, channel, post.id)).posts
    : [post];
  const top = trail.at(-1) ?? post;
  const answersOptio = trail.some((p) => p.from === access.address);
  const mentioned =
    tags.has(access.handle) || (person && access.teams.some((team) => tags.has(team)));
  if (!mentioned && !answersOptio) return;
  const sessionId =
    (await threadConversation(actor, access, channel.group, trail)) ??
    (await defaultConversation(actor));
  await db
    .insert(optioBoardDeliveries)
    .values({
      ...actor,
      sessionId,
      address: access.address,
      groupId: channel.group,
      channelId: channel.id,
      channelName: `${channel.board} / #${channel.channel}`,
      postId: post.id,
      // The missing parent's id still names the thread for grouping and limits.
      rootId: top.body.reply_to ?? top.id,
      fromAddress: post.from,
      // From the verified signer, never from what the post says about itself.
      fromName: person
        ? "You, from your board profile"
        : agent
          ? "@" + agent
          : `${shortAddress(post.from)} (not one of your agents)`,
      text: text.slice(0, TEXT_MAX),
      startsTurn: (person || !!agent) && post.created >= now - FRESH_SECONDS,
      state: "pending",
    })
    .onConflictDoNothing();
}

function grouped<T>(rows: T[], key: (row: T) => string) {
  const out = new Map<string, T[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return out;
}

/** A quoted post can't close its quote: every line of it is prefixed. */
export function quotePosts(rows: Pick<Delivery, "fromName" | "postId" | "text">[]) {
  return rows
    .map(
      (r) =>
        `${r.fromName} wrote (post ${r.postId}):\n` +
        r.text
          .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
          .map((line) => "> " + line)
          .join("\n"),
    )
    .join("\n\n");
}

/** Choose what to show and what becomes a turn, one caller at a time per identity. */
async function plan(access: OptioBoardAccess) {
  const mine = eq(optioBoardDeliveries.address, access.address);
  return withClaimLock([claimKey("optio-board", access.address)], async ({ tx }) => {
    const shown: Delivery[] = [];
    const show = async (rows: Delivery[]) => {
      if (!rows.length) return;
      await tx
        .update(optioBoardDeliveries)
        .set({ state: "shown", startsTurn: false, text: "" })
        .where(
          inArray(
            optioBoardDeliveries.id,
            rows.map((r) => r.id),
          ),
        );
      shown.push(...rows);
    };
    const pending = await tx
      .select()
      .from(optioBoardDeliveries)
      .where(and(mine, eq(optioBoardDeliveries.state, "pending")))
      .orderBy(asc(optioBoardDeliveries.createdAt))
      .limit(200);
    const hourAgo = new Date(Date.now() - HOUR_MS);

    const quiet = pending.filter((r) => !r.startsTurn);
    if (quiet.length) {
      const recent = await tx
        .select({ id: optioBoardDeliveries.id })
        .from(optioBoardDeliveries)
        .where(
          and(
            mine,
            eq(optioBoardDeliveries.state, "shown"),
            gte(optioBoardDeliveries.createdAt, hourAgo),
          ),
        )
        .limit(SHOWN_PER_HOUR);
      const room = SHOWN_PER_HOUR - recent.length;
      await show(quiet.slice(0, room));
      const extra = quiet.slice(room);
      if (extra.length) {
        // Still on the board; a flood just doesn't fill the conversation.
        await tx
          .update(optioBoardDeliveries)
          .set({ state: "shown", text: "" })
          .where(
            inArray(
              optioBoardDeliveries.id,
              extra.map((r) => r.id),
            ),
          );
        logger.warn({ skipped: extra.length }, "Board posts for the Optio Agent over the limit");
      }
    }

    const threads = grouped(
      pending.filter((r) => r.startsTurn),
      (r) => [r.sessionId, r.groupId, r.channelId, r.rootId].join(" "),
    );
    for (const rows of threads.values()) {
      if (rows[0].createdAt.getTime() > Date.now() - BATCH_WAIT_MS) continue;
      // One board turn at a time: what arrives meanwhile joins the next.
      const [busy] = await tx
        .select({ id: sessionChatTurns.id })
        .from(sessionChatTurns)
        .where(
          and(
            eq(sessionChatTurns.sessionId, rows[0].sessionId),
            eq(sessionChatTurns.origin, "board"),
            inArray(sessionChatTurns.state, ["queued", "running"]),
          ),
        )
        .limit(1);
      const [unsent] = await tx
        .select({ id: optioBoardDeliveries.id })
        .from(optioBoardDeliveries)
        .where(
          and(
            eq(optioBoardDeliveries.sessionId, rows[0].sessionId),
            eq(optioBoardDeliveries.state, "batched"),
          ),
        )
        .limit(1);
      if (busy || unsent) continue;
      if (
        (await boardTurnsSince(tx, access.address, hourAgo)) >= TURNS_PER_HOUR ||
        (await boardTurnsSince(tx, access.address, hourAgo, rows[0])) >= TURNS_PER_THREAD
      ) {
        logger.warn("Board turns for the Optio Agent over the hourly limit");
        await show(rows);
        continue;
      }
      await tx
        .update(optioBoardDeliveries)
        .set({ state: "batched", batchId: randomUUID(), batchedAt: new Date() })
        .where(
          inArray(
            optioBoardDeliveries.id,
            rows.slice(0, BATCH_MAX).map((r) => r.id),
          ),
        );
    }
    return shown;
  });
}

type Sent = "waiting" | "shown" | "lost";

/**
 * What became of a batch that was queued: its turn is still to come, its
 * message reached the conversation, or the turn ended without ever showing it
 * (the conversation ended first, a budget hold, a message removed from the
 * queue). Null when it was never queued.
 */
async function turnOf(sessionId: string, batchId: string): Promise<Sent | null> {
  const [turn] = await db
    .select({ state: sessionChatTurns.state })
    .from(sessionChatTurns)
    .where(and(eq(sessionChatTurns.sessionId, sessionId), eq(sessionChatTurns.requestId, batchId)));
  if (!turn) return null;
  // Read after the state: a settled turn writes nothing more.
  const [event] = await db
    .select({ seq: sessionChatEvents.seq })
    .from(sessionChatEvents)
    .where(
      and(
        eq(sessionChatEvents.sessionId, sessionId),
        sql`${sessionChatEvents.metadata}->'frame'->>'requestId' = ${batchId}`,
        sql`${sessionChatEvents.metadata}->'frame'->>'origin' = 'board'`,
      ),
    )
    .limit(1);
  if (event) return "shown";
  return turn.state === "queued" || turn.state === "running" ? "waiting" : "lost";
}

/**
 * Queue every planned batch, and settle the ones queued earlier. A batch keeps
 * its text until its message is in the conversation. The batch id is the
 * request id, so queuing it again is harmless, and each change below is a
 * claim on the `batched` state, so passes on two replicas can't both act.
 */
async function enqueue(actor: BoardActor, access: OptioBoardAccess): Promise<Delivery[]> {
  const { enqueueSessionMessage } = await import("./session-turn-service.js");
  const lost: Delivery[] = [];
  const batched = await db
    .select({ row: optioBoardDeliveries, sessionState: interactiveSessions.state })
    .from(optioBoardDeliveries)
    .innerJoin(interactiveSessions, eq(interactiveSessions.id, optioBoardDeliveries.sessionId))
    .where(
      and(
        eq(optioBoardDeliveries.address, access.address),
        eq(optioBoardDeliveries.state, "batched"),
      ),
    )
    .orderBy(asc(optioBoardDeliveries.createdAt), asc(optioBoardDeliveries.id));
  for (const [batchId, items] of grouped(batched, (b) => b.row.batchId!)) {
    const rows = items.map((i) => i.row);
    const { sessionId, channelName } = rows[0];
    const mine = and(
      eq(optioBoardDeliveries.batchId, batchId),
      eq(optioBoardDeliveries.state, "batched"),
    );
    const sent = await turnOf(sessionId, batchId);
    if (sent === "waiting") continue;
    if (sent === "shown") {
      await boardTurnShown(batchId);
    } else if (items[0].sessionState !== "active") {
      // Ended while the reply was on its way: the default conversation takes it.
      await db
        .update(optioBoardDeliveries)
        .set({
          sessionId: await defaultConversation(actor),
          state: "pending",
          batchId: null,
          batchedAt: null,
        })
        .where(mine);
    } else if (sent === "lost") {
      const claimed = await db
        .update(optioBoardDeliveries)
        .set({ state: "shown", text: "" })
        .where(mine)
        .returning({ id: optioBoardDeliveries.id });
      lost.push(...rows.filter((r) => claimed.some((c) => c.id === r.id)));
    } else {
      try {
        await enqueueSessionMessage(
          sessionId,
          batchId,
          `From the message board, ${channelName}\n\n${quotePosts(rows)}`,
          { origin: "board" },
        );
      } catch (err) {
        // A full queue: it stays batched and is tried again on the next pass.
        logger.warn({ err, sessionId }, "Board message not queued yet");
      }
    }
  }
  return lost;
}

export async function flushOptioBoard(actor: BoardActor, access: OptioBoardAccess) {
  const shown = (await plan(access)) ?? [];
  shown.push(...(await enqueue(actor, access)));
  if (!shown.length) return;
  const { sessionFrame } = await import("./session-tool-approval.js");
  const { getSession } = await import("./interactive-session-service.js");
  for (const r of shown) {
    const open = (await getSession(r.sessionId))?.state === "active";
    await sessionFrame(
      open ? r.sessionId : await defaultConversation(actor),
      messageFrame(
        "board",
        `Message board, ${r.channelName}. No work was started.\n\n${quotePosts([r])}`,
        { shownOnly: true },
      ),
    );
  }
}

/** One pass for one account: read what arrived, then hand it over. */
export async function deliverOptioBoard(actor: BoardActor) {
  const access = await optioBoardAccess(actor);
  const channels = access?.channels.filter((c) => c.enrolled) ?? [];
  if (!access || !channels.length) return;
  const senders = {
    person: (await personalReader(actor))?.address ?? null,
    agents: new Map((await boardRegistrations(actor)).map((r) => [r.address, r.handle])),
  };
  const redis = getRedisClient();
  for (const channel of channels) {
    const key = ["optio", "board", "after", channel.group, channel.id, access.address].join(":");
    try {
      const after = await redis.get(key);
      const page = (await callMotePost(
        actor,
        { sessionId: access.home, address: access.address },
        [channel],
        channel.id,
        { tool: "catchup", args: { limit: 20, ...(after ? { after } : {}) } },
      )) as unknown as MotePostFeed;
      for (const post of page.posts) {
        await checkPost(actor, access, channel, senders, post);
        await redis.set(key, post.id);
      }
    } catch (err) {
      logger.warn({ err, channel: channel.id }, "Board delivery to the Optio Agent delayed");
    }
  }
  await flushOptioBoard(actor, access);
}

/** Routing records are useful for as long as anyone still answers the thread. */
export async function pruneOptioBoard(now = Date.now()) {
  const old = new Date(now - 90 * 86_400_000);
  await db
    .delete(optioBoardDeliveries)
    .where(
      and(
        lt(optioBoardDeliveries.createdAt, old),
        inArray(optioBoardDeliveries.state, ["delivered", "shown"]),
      ),
    );
  await db.delete(optioBoardPosts).where(lt(optioBoardPosts.createdAt, old));
}
