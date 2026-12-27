import { listBoardAgents } from "./board-delivery.js";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { MotePostChannel, MotePostDirectory, MotePostGrant } from "@optio/shared";
import { db } from "../db/client.js";
import { interactiveSessions as sessions } from "../db/schema.js";
import { optioBoardStatus } from "./optio-board.js";
import { enrollmentStatus, motePostCatalog, personalReader } from "./motepost.js";
import type { WorkActor } from "./work-ownership.js";

export function readerGrants(channels: MotePostChannel[]): MotePostGrant[] {
  return channels.map(({ id }) => ({ id, access: "read" }));
}

async function optioEntry(actor: WorkActor): Promise<Pick<MotePostDirectory, "optioAgent">> {
  const { address, handle, state, channels } = await optioBoardStatus(actor);
  if (!address) return {};
  return {
    optioAgent: {
      address,
      handle,
      state,
      channels: channels.map(({ autoPostKey: _key, ...c }) => c),
    },
  };
}

export async function motePostDirectory(actor: WorkActor): Promise<MotePostDirectory> {
  const channels = await motePostCatalog(actor);
  if (!channels.length) return { channels, sessions: [], reader: null, rosters: [] };
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      runtime: sessions.agentRuntime,
      settings: sessions.settings,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.state, "active"),
        actor.workspaceId === null
          ? isNull(sessions.workspaceId)
          : eq(sessions.workspaceId, actor.workspaceId),
        actor.userId === null ? isNull(sessions.userId) : eq(sessions.userId, actor.userId),
        sql`${sessions.settings}->>'motePostAddress' IS NOT NULL`,
      ),
    )
    .orderBy(desc(sessions.createdAt));
  const rosters = new Map<string, MotePostDirectory["rosters"][number]>();
  const reader = await personalReader(actor);
  const access = reader && (await enrollmentStatus(actor, reader, readerGrants(channels), rosters));
  const active: MotePostDirectory["sessions"] = [];
  for (const row of rows) {
    const address = row.settings?.motePostAddress;
    if (!address || !row.settings?.motePost?.length) continue;
    const grants = await enrollmentStatus(
      actor,
      { sessionId: row.id, address },
      row.settings.motePost,
      rosters,
    );
    active.push({
      id: row.id,
      title: row.title || row.runtime || "Agent session",
      address,
      channels: grants,
    });
  }
  return {
    channels,
    sessions: active,
    ...(await listBoardAgents(actor)),
    ...(await optioEntry(actor)),
    reader: reader && {
      address: reader.address,
      groups: [...new Set(access?.filter((c) => c.enrolled).map((c) => c.group))],
    },
    rosters: [...rosters.values()],
  };
}
