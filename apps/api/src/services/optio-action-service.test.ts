import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    offset: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("../db/schema.js", () => ({
  optioActions: {
    id: "id",
    workspaceId: "workspace_id",
    userId: "user_id",
    action: "action",
    params: "params",
    result: "result",
    success: "success",
    conversationSnippet: "conversation_snippet",
    createdAt: { desc: vi.fn() },
  },
  users: {
    id: "id",
    displayName: "display_name",
    avatarUrl: "avatar_url",
  },
}));

const mockPublishEvent = vi.fn().mockResolvedValue(undefined);
vi.mock("./event-bus.js", () => ({
  publishEvent: (...args: unknown[]) => mockPublishEvent(...args),
}));

import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { logAction, listActions, visibleAction } from "./optio-action-service.js";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("logAction", () => {
  it("inserts an action and returns it", async () => {
    const mockAction = {
      id: "action-1",
      userId: "user-1",
      action: "retry_task",
      params: { id: "task-1" },
      result: { retried: true },
      success: true,
      conversationSnippet: "Please retry task-1",
      createdAt: new Date(),
    };
    (db.insert as any).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([mockAction]),
      }),
    });

    const result = await logAction({
      userId: "user-1",
      action: "retry_task",
      params: { id: "task-1" },
      result: { retried: true },
      success: true,
      conversationSnippet: "Please retry task-1",
    });

    expect(result).toEqual(mockAction);
  });

  it("persists the caller's workspaceId", async () => {
    const mockReturning = vi.fn().mockResolvedValue([{ id: "a" }]);
    const mockValues = vi.fn().mockReturnValue({ returning: mockReturning });
    (db.insert as any).mockReturnValue({ values: mockValues });

    await logAction({
      workspaceId: "ws-42",
      action: "task.create",
      params: { taskId: "t1" },
      success: true,
    });

    const insertedValues = mockValues.mock.calls[0][0];
    expect(insertedValues.workspaceId).toBe("ws-42");
  });

  it("defaults workspaceId to null when omitted (operator/legacy)", async () => {
    const mockReturning = vi.fn().mockResolvedValue([{ id: "a" }]);
    const mockValues = vi.fn().mockReturnValue({ returning: mockReturning });
    (db.insert as any).mockReturnValue({ values: mockValues });

    await logAction({ action: "task.create", params: { taskId: "t1" }, success: true });

    const insertedValues = mockValues.mock.calls[0][0];
    expect(insertedValues.workspaceId).toBeNull();
  });

  it("keeps only allowlisted params and drops everything else", async () => {
    const mockReturning = vi.fn().mockResolvedValue([{ id: "a" }]);
    const mockValues = vi.fn().mockReturnValue({ returning: mockReturning });
    (db.insert as any).mockReturnValue({ values: mockValues });

    await logAction({
      action: "connection.update",
      params: {
        connectionId: "c1", // allowlisted id — kept
        name: "prod-db", // allowlisted label — kept
        // Everything below is NOT allowlisted and must be dropped, not stored:
        config: { url: "postgres://user:hunter2@db/app" },
        apiToken: "secret-value-123",
        password: "pass123",
        headers: { authorization: "Bearer xyz" },
        arbitraryField: "from ...req.body spread",
      },
      success: true,
    });

    const insertedValues = mockValues.mock.calls[0][0];
    expect(insertedValues.params).toEqual({ connectionId: "c1", name: "prod-db" });
    // Explicitly assert secret-bearing keys are absent (not merely redacted).
    expect(insertedValues.params).not.toHaveProperty("config");
    expect(insertedValues.params).not.toHaveProperty("apiToken");
    expect(insertedValues.params).not.toHaveProperty("password");
    expect(insertedValues.params).not.toHaveProperty("headers");
    expect(insertedValues.params).not.toHaveProperty("arbitraryField");
  });

  it("handles null params", async () => {
    const mockReturning = vi.fn().mockResolvedValue([{ id: "a" }]);
    const mockValues = vi.fn().mockReturnValue({ returning: mockReturning });
    (db.insert as any).mockReturnValue({ values: mockValues });

    await logAction({
      action: "bulk_cancel_active",
      params: null,
      success: true,
    });

    const insertedValues = mockValues.mock.calls[0][0];
    expect(insertedValues.params).toBeNull();
  });
});

// The database resolves each entry's audience as it is stored (the
// `optio_action_audience` trigger); `logAction` only passes on what it knew
// before the change and addresses the live event to the audience it got back.
describe("logAction — audience", () => {
  /** Make the insert return `row`; gives back the values it was called with. */
  function storing(row: Record<string, unknown>) {
    const mockValues = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([row]) });
    (db.insert as any).mockReturnValue({ values: mockValues });
    return () => mockValues.mock.calls[0][0];
  }

  it("leaves the audience to the database unless the prior owner is given", async () => {
    const inserted = storing({ id: "a", audience: null });
    await logAction({ action: "workflow.create", result: { id: "job-1" }, success: true });
    expect(inserted().audience).toBeUndefined();
  });

  it("records the owner a private resource had before it was deleted or shared", async () => {
    const inserted = storing({ id: "a", audience: "owner-1" });
    await logAction({
      userId: "admin-1",
      action: "connection.delete",
      priorOwnerId: "owner-1",
      params: { connectionId: "c1" },
      success: true,
    });
    expect(inserted().audience).toBe("owner-1");
  });

  it("records a deleted organization resource as shared", async () => {
    const inserted = storing({ id: "a", audience: "shared" });
    await logAction({
      userId: "admin-1",
      action: "workflow.delete",
      priorOwnerId: null,
      params: { workflowId: "job-1" },
      success: true,
    });
    expect(inserted().audience).toBe("shared");
  });

  it("never broadcasts an entry whose audience is unresolved", async () => {
    storing({ id: "a", workspaceId: "ws-1", audience: null });
    await logAction({
      workspaceId: "ws-1",
      userId: "admin-1",
      action: "workflow.update",
      params: { workflowId: "missing" },
      success: true,
    });
    expect(mockPublishEvent).not.toHaveBeenCalled();
  });

  it("addresses a private entry's live event to the owner, not the admin who acted", async () => {
    storing({ id: "a", workspaceId: "ws-1", audience: "owner-1" });
    await logAction({
      workspaceId: "ws-1",
      userId: "admin-1",
      action: "connection.test",
      params: { id: "c1" },
      success: true,
    });
    expect(mockPublishEvent).toHaveBeenCalledTimes(1);
    const [event, audience] = mockPublishEvent.mock.calls[0];
    expect(event).toMatchObject({
      type: "activity:new",
      action: "connection.test",
      userId: "admin-1",
      resourceType: "connection",
      resourceId: "c1",
    });
    expect(audience).toEqual({ workspaceId: "ws-1", ownerUserId: "owner-1", actionId: "a" });
  });

  it("addresses a shared entry's live event to its workspace and actor", async () => {
    storing({ id: "a", workspaceId: "ws-1", audience: "shared" });
    await logAction({
      workspaceId: "ws-1",
      userId: "user-1",
      action: "repo.update",
      params: { id: "r1" },
      success: true,
    });
    expect(mockPublishEvent.mock.calls[0][1]).toEqual({
      workspaceId: "ws-1",
      ownerUserId: "user-1",
      actionId: "a",
    });
  });

  it("takes the event's workspace from the stored entry, not the caller's input", async () => {
    // The database may file an older-style entry under its target's workspace.
    storing({ id: "a", workspaceId: "ws-stored", audience: "shared" });
    await logAction({ workspaceId: "ws-claimed", action: "repo.update", success: true });
    expect(mockPublishEvent.mock.calls[0][1]).toMatchObject({ workspaceId: "ws-stored" });
  });
});

describe("visibleAction", () => {
  const dialect = new PgDialect();

  it("requires the recorded audience and the resource's current owner to both admit the viewer", () => {
    const { sql: text, params } = dialect.sqlToQuery(visibleAction("viewer-1"));
    const flat = text.replace(/\s+/g, " ");
    // The recorded audience: shared, or this viewer. Unresolved (null) and
    // local-only entries match neither.
    expect(flat).toContain(`"optio_actions".audience IN ('shared', $1)`);
    expect(flat).not.toContain("local-only");
    expect(flat.toLowerCase()).not.toContain("is null");
    // And the Job or connection it is about must not be someone else's now.
    expect(flat).toContain(
      `NOT EXISTS ( SELECT 1 FROM work_definitions d WHERE d.id = "optio_actions".subject_id AND d.owner_user_id <> $2 )`,
    );
    expect(flat).toContain(
      `NOT EXISTS ( SELECT 1 FROM connections c WHERE c.id = "optio_actions".subject_id AND c.owner_user_id <> $3 )`,
    );
    // No role in it: an admin is checked exactly like anyone else.
    expect(params).toEqual(["viewer-1", "viewer-1", "viewer-1"]);
  });

  it("applies the same rule under the activity feed's alias", () => {
    const { sql: text, params } = dialect.sqlToQuery(visibleAction("viewer-1", "oa"));
    expect(text).toContain(`"oa".audience IN ('shared', $1)`);
    expect(text).toContain(`"oa".subject_id`);
    expect(text).not.toContain("optio_actions");
    expect(params).toEqual(["viewer-1", "viewer-1", "viewer-1"]);
  });
});

describe("listActions", () => {
  it("returns actions with user info and total count", async () => {
    const rows = [
      {
        id: "a1",
        userId: "u1",
        action: "retry_task",
        params: { id: "task-1" },
        result: { retried: true },
        success: true,
        conversationSnippet: "Retry that task",
        createdAt: new Date("2026-01-01"),
        userName: "Alice",
        userAvatar: "https://example.com/alice.png",
      },
    ];

    // Mock the two parallel queries: rows + count
    const mockOffset = vi.fn().mockResolvedValue(rows);
    const mockLimit = vi.fn().mockReturnValue({ offset: mockOffset });
    const mockOrderBy = vi.fn().mockReturnValue({ limit: mockLimit });
    const mockWhere1 = vi.fn().mockReturnValue({ orderBy: mockOrderBy });
    const mockLeftJoin = vi.fn().mockReturnValue({ where: mockWhere1 });
    const mockFrom1 = vi.fn().mockReturnValue({ leftJoin: mockLeftJoin });

    const mockWhere2 = vi.fn().mockResolvedValue([{ count: "1" }]);
    const mockFrom2 = vi.fn().mockReturnValue({ where: mockWhere2 });

    let selectCallCount = 0;
    (db.select as any).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount % 2 === 1) {
        return { from: mockFrom1 };
      }
      return { from: mockFrom2 };
    });

    const result = await listActions(
      { workspaceId: "ws-1", viewerId: "user-1", includeDeployment: false },
      { limit: 10, offset: 0 },
    );

    expect(result.actions).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.actions[0].user).toEqual({
      id: "u1",
      displayName: "Alice",
      avatarUrl: "https://example.com/alice.png",
    });
  });

  it("returns undefined user when userId is null", async () => {
    const rows = [
      {
        id: "a1",
        userId: null,
        action: "bulk_cancel_active",
        params: {},
        result: { cancelled: 3 },
        success: true,
        conversationSnippet: null,
        createdAt: new Date("2026-01-01"),
        userName: null,
        userAvatar: null,
      },
    ];

    const mockOffset = vi.fn().mockResolvedValue(rows);
    const mockLimit = vi.fn().mockReturnValue({ offset: mockOffset });
    const mockOrderBy = vi.fn().mockReturnValue({ limit: mockLimit });
    const mockWhere1 = vi.fn().mockReturnValue({ orderBy: mockOrderBy });
    const mockLeftJoin = vi.fn().mockReturnValue({ where: mockWhere1 });
    const mockFrom1 = vi.fn().mockReturnValue({ leftJoin: mockLeftJoin });

    const mockWhere2 = vi.fn().mockResolvedValue([{ count: "1" }]);
    const mockFrom2 = vi.fn().mockReturnValue({ where: mockWhere2 });

    let selectCallCount = 0;
    (db.select as any).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount % 2 === 1) {
        return { from: mockFrom1 };
      }
      return { from: mockFrom2 };
    });

    const result = await listActions("unscoped");

    expect(result.actions[0].user).toBeUndefined();
  });
});
