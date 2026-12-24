import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

// The one lookup `activity:new` makes: the stored action entry, under the
// same condition both HTTP lists use.
const mockWhere = vi.fn();

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({ where: (...args: unknown[]) => mockWhere(...args) }),
    }),
  },
}));

import { globalEventFor } from "./event-visibility.js";

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const PEER = "44444444-4444-4444-8444-444444444444";
const ADMIN = "55555555-5555-4555-8555-555555555555";
const ACTION = "66666666-6666-4666-8666-666666666666";

const owner = { userId: OWNER, workspaceId: WS, isAdmin: false };
const peer = { userId: PEER, workspaceId: WS, isAdmin: false };
const admin = { userId: ADMIN, workspaceId: WS, isAdmin: true };

/** A live frame about a private Job or connection entry, as `logAction` publishes it. */
function frame(audience: unknown = { workspaceId: WS, ownerUserId: OWNER, actionId: ACTION }) {
  return {
    type: "activity:new",
    action: "connection.test",
    userId: ADMIN,
    summary: "connection.test succeeded",
    audience,
  };
}

function lookup(): { text: string; params: unknown[] } {
  const q = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0] as SQL);
  return { text: q.sql.replace(/\s+/g, " "), params: q.params };
}

describe("globalEventFor — activity:new", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.OPTIO_AUTH_DISABLED;
    mockWhere.mockResolvedValue([{ id: ACTION }]);
  });

  afterEach(() => {
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  it("forwards a private entry's frame to its owner, without the routing envelope", async () => {
    const visible = await globalEventFor(frame(), owner);
    expect(visible).toEqual({
      type: "activity:new",
      action: "connection.test",
      userId: ADMIN,
      summary: "connection.test succeeded",
    });
    expect(visible).not.toHaveProperty("audience");
  });

  it("looks the stored entry up in the viewer's workspace, with the viewer check both lists use", async () => {
    await globalEventFor(frame(), owner);
    const { text, params } = lookup();
    expect(text).toContain(`"optio_actions"."id" = `);
    expect(text).toContain(`"optio_actions"."workspace_id" = `);
    expect(text).toContain(`"optio_actions".audience IN ('shared', `);
    expect(text).toContain("work_definitions");
    expect(text).toContain("connections");
    expect(params).toContain(ACTION);
    expect(params).toContain(WS);
    expect(params.filter((p) => p === OWNER)).toHaveLength(3);
  });

  it("checks an admin as a viewer like anyone else", async () => {
    mockWhere.mockResolvedValue([]);
    expect(await globalEventFor(frame(), admin)).toBeNull();
    const { text, params } = lookup();
    expect(text).toContain(`"optio_actions".audience IN ('shared', `);
    expect(params.filter((p) => p === ADMIN)).toHaveLength(3);
    expect(params).not.toContain(OWNER);
  });

  it("drops the frame when the stored entry doesn't admit the viewer, whatever the frame claims", async () => {
    mockWhere.mockResolvedValue([]);
    expect(await globalEventFor(frame(), peer)).toBeNull();
    // A frame naming the viewer, or no owner at all, is no authorization.
    for (const ownerUserId of [PEER, null]) {
      expect(
        await globalEventFor(frame({ workspaceId: WS, ownerUserId, actionId: ACTION }), peer),
      ).toBeNull();
    }
    expect(await globalEventFor(frame(), owner)).toBeNull();
  });

  it("drops a private frame for anyone but its owner even if a stored entry were found", async () => {
    // Both must agree: the entry lookup and the owner the frame was addressed to.
    expect(await globalEventFor(frame(), peer)).toBeNull();
  });

  it("drops another workspace's frame before reading anything", async () => {
    for (const actor of [owner, admin]) {
      expect(await globalEventFor(frame(), { ...actor, workspaceId: OTHER_WS })).toBeNull();
    }
    expect(
      await globalEventFor(
        frame({ workspaceId: OTHER_WS, ownerUserId: OWNER, actionId: ACTION }),
        owner,
      ),
    ).toBeNull();
    expect(mockWhere).not.toHaveBeenCalled();
  });

  it("drops a frame with no usable audience before reading anything", async () => {
    const malformed: unknown[] = [
      undefined,
      null,
      "shared",
      [],
      {},
      { workspaceId: WS, actionId: ACTION }, // no owner field
      { ownerUserId: OWNER, actionId: ACTION }, // no workspace field
      { workspaceId: WS, ownerUserId: OWNER }, // no entry to check
      { workspaceId: WS, ownerUserId: OWNER, actionId: 7 },
      { workspaceId: 7, ownerUserId: OWNER, actionId: ACTION },
      { workspaceId: WS, ownerUserId: { $ne: null }, actionId: ACTION },
    ];
    for (const audience of malformed) {
      const event = { ...frame(), audience };
      const label = JSON.stringify(audience) ?? "undefined";
      expect(await globalEventFor(event, owner), label).toBeNull();
      expect(await globalEventFor(event, admin), label).toBeNull();
    }
    const { audience: _none, ...bare } = frame();
    expect(await globalEventFor(bare, owner)).toBeNull();
    expect(mockWhere).not.toHaveBeenCalled();
  });

  it("drops the frame for a viewer who is no one, or signed in with no workspace", async () => {
    expect(await globalEventFor(frame(), { ...owner, userId: null })).toBeNull();
    const nowhere = { workspaceId: null, ownerUserId: null, actionId: ACTION };
    expect(await globalEventFor(frame(nowhere), { ...admin, workspaceId: null })).toBeNull();
    expect(mockWhere).not.toHaveBeenCalled();
  });

  it("gives the auth-disabled operator only resolved entries that have no workspace", async () => {
    process.env.OPTIO_AUTH_DISABLED = "true";
    const operator = { userId: "local", workspaceId: null, isAdmin: true };
    const nowhere = { workspaceId: null, ownerUserId: null, actionId: ACTION };
    expect(await globalEventFor(frame(nowhere), operator)).toMatchObject({
      action: "connection.test",
    });
    const { text, params } = lookup();
    expect(text).toContain(`"optio_actions"."workspace_id" is null`);
    expect(text).toContain(`"optio_actions"."audience" in (`);
    expect(params).toEqual(expect.arrayContaining(["shared", "local-only"]));

    mockWhere.mockClear();
    expect(await globalEventFor(frame(), operator)).toBeNull();
    expect(mockWhere).not.toHaveBeenCalled();
  });
});
