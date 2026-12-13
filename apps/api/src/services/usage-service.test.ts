import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import type { Actor } from "./ownership.js";

/**
 * Unit tests for usage budget writes with authentication disabled (#964): the principal carries
 * no workspace, so `saveUsageBudget`/`deleteUsageBudget` must fall back to the default workspace
 * the same way `createRepo` does, instead of answering 400 or never matching a row.
 */

const executeCalls: SQL[] = [];
let executeResults: unknown[][] = [];
let workspaceRows: Array<{ id: string }> = [];
let deleteRows: Array<{ id: string }> = [];

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => workspaceRows,
      }),
    }),
    execute: (query: SQL) => {
      executeCalls.push(query);
      return executeResults.shift() ?? [];
    },
    delete: () => ({
      where: (query: SQL) => {
        executeCalls.push(query);
        return {
          returning: () => deleteRows,
        };
      },
    }),
  },
}));

const { saveUsageBudget, deleteUsageBudget, UsageBudgetError } = await import("./usage-service.js");

const budget = {
  name: "Maandbudget",
  subjectKind: "organization" as const,
  costLimit: "50",
  action: "pause_new" as const,
  enabled: true,
};

function actorWith(workspaceId: string | null): Actor {
  return { userId: workspaceId ? "user-1" : null, workspaceId, isAdmin: false };
}

/** The first SQL statement executed, rendered against the real dialect with its bound params. */
function firstStatement(): { sql: string; params: unknown[] } {
  const query = executeCalls[0];
  if (!(query instanceof SQL)) throw new Error("no SQL statement was executed");
  const rendered = new PgDialect().sqlToQuery(query);
  return { sql: rendered.sql, params: rendered.params };
}

describe("saveUsageBudget", () => {
  beforeEach(() => {
    executeCalls.length = 0;
    executeResults = [];
    workspaceRows = [{ id: "ws-default" }];
    deleteRows = [];
  });

  it("falls back to the default workspace when the principal has none", async () => {
    const budgets = await saveUsageBudget(actorWith(null), budget);

    expect(budgets).toEqual([]);
    const { sql, params } = firstStatement();
    expect(sql).toContain("INSERT INTO usage_budgets");
    expect(params[0]).toBe("ws-default");
  });

  it("keeps a workspace principal scoped to its own workspace", async () => {
    await saveUsageBudget(actorWith("ws-1"), budget);

    const { params } = firstStatement();
    expect(params[0]).toBe("ws-1");
  });

  it("answers 400 when there is no workspace and no default workspace", async () => {
    workspaceRows = [];
    await expect(saveUsageBudget(actorWith(null), budget)).rejects.toBeInstanceOf(UsageBudgetError);
    expect(executeCalls).toHaveLength(0);
  });
});

describe("deleteUsageBudget", () => {
  beforeEach(() => {
    executeCalls.length = 0;
    executeResults = [];
    workspaceRows = [{ id: "ws-default" }];
    deleteRows = [];
  });

  it("resolves the default workspace for a principal without one", async () => {
    deleteRows = [{ id: "budget-1" }];
    expect(await deleteUsageBudget(actorWith(null), "budget-1")).toBe(true);
    const { params } = firstStatement();
    expect(params.at(-1)).toBe("ws-default");
  });

  it("reports false when the budget belongs to another workspace", async () => {
    expect(await deleteUsageBudget(actorWith("ws-1"), "budget-1")).toBe(false);
  });
});
