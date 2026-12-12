import { describe, it, expect, vi, beforeEach } from "vitest";

// The sync claims each ticket in `ticket_sync_claims` before creating its
// task (an insert that returns a row) and records the task id after.
vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn(async () => [{ ticket_external_id: "claimed" }]),
    update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
    delete: vi.fn(() => ({ where: async () => undefined })),
  },
}));

vi.mock("../db/schema.js", () => ({
  ticketSyncClaims: {
    ticketSource: "ticket_sync_claims.ticket_source",
    ticketExternalId: "ticket_sync_claims.ticket_external_id",
    repoUrl: "ticket_sync_claims.repo_url",
    taskId: "ticket_sync_claims.task_id",
  },
  ticketProviders: {
    enabled: "ticket_providers.enabled",
    id: "ticket_providers.id",
    lastError: "ticket_providers.last_error",
    lastErrorAt: "ticket_providers.last_error_at",
    consecutiveFailures: "ticket_providers.consecutive_failures",
  },
  repos: {
    repoUrl: "repos.repoUrl",
    workspaceId: "repos.workspace_id",
  },
}));

vi.mock("@optio/ticket-providers", () => ({
  getTicketProvider: vi.fn(),
}));

vi.mock("./task-service.js", () => ({
  createTask: vi.fn(),
  transitionTask: vi.fn(),
  listTasks: vi.fn(),
}));

vi.mock("../workers/task-worker.js", () => ({
  taskQueue: {
    add: vi.fn(),
  },
}));

vi.mock("./repo-service.js", () => ({
  getRepoByUrl: vi.fn().mockResolvedValue(null),
  getUniqueRepoByUrl: vi.fn().mockResolvedValue(null),
}));

vi.mock("./secret-service.js", () => ({
  retrieveSecret: vi.fn(),
}));

vi.mock("./github-token-service.js", () => ({
  getGitHubToken: vi.fn(),
}));

vi.mock("../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { db } from "../db/client.js";
import { ticketProviders, repos } from "../db/schema.js";
import { getTicketProvider } from "@optio/ticket-providers";
import * as taskService from "./task-service.js";
import { taskQueue } from "../workers/task-worker.js";
import { retrieveSecret } from "./secret-service.js";
import { getGitHubToken } from "./github-token-service.js";
import { getRepoByUrl, getUniqueRepoByUrl } from "./repo-service.js";
import { syncAllTickets, ticketCallConfig } from "./ticket-sync-service.js";
import { logger } from "../logger.js";

/**
 * Mock db.select() to handle two query patterns, matching on the .from() argument:
 * - db.select().from(ticketProviders).where(...) — returns providers
 * - db.select({...}).from(repos).where(...) — returns the provider's workspace's repos
 *
 * A provider belongs to a workspace; one given without is in `ws-1`.
 */
function mockDbSelect(providers: any[], configuredRepos: any[] = []) {
  (db.select as any) = vi.fn().mockImplementation(() => ({
    from: vi.fn().mockImplementation((table: any) => {
      if (table === ticketProviders) {
        return {
          where: vi.fn().mockResolvedValue(providers.map((p) => ({ workspaceId: "ws-1", ...p }))),
        };
      }
      if (table === repos) {
        return { where: vi.fn().mockResolvedValue(configuredRepos) };
      }
      return { where: vi.fn().mockResolvedValue([]) };
    }),
  }));
}

/** Mock db.update() — captures the set/where calls for assertions. */
function mockDbUpdate() {
  const updateState = { setCalls: [] as any[], whereCalls: [] as any[] };
  (db.update as any) = vi.fn().mockImplementation(() => ({
    set: vi.fn().mockImplementation((values: any) => {
      updateState.setCalls.push(values);
      return {
        where: vi.fn().mockImplementation((clause: any) => {
          updateState.whereCalls.push(clause);
          return Promise.resolve();
        }),
      };
    }),
  }));
  return updateState;
}

describe("ticket-sync-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no secrets stored
    vi.mocked(retrieveSecret).mockRejectedValue(new Error("Secret not found"));
    // Default: no GitHub App / PAT available (triggers warn but doesn't throw)
    vi.mocked(getGitHubToken).mockRejectedValue(new Error("No GitHub token available"));
  });

  it("syncs new tickets and creates tasks", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    const mockProvider = {
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Fix bug",
          body: "Description",
          source: "github",
          externalId: "123",
          url: "https://github.com/o/r/issues/123",
          labels: [],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTicketProvider).mockReturnValue(mockProvider as any);

    // No existing tasks
    vi.mocked(taskService.listTasks).mockResolvedValue([]);

    vi.mocked(taskService.createTask).mockResolvedValue({
      id: "task-1",
      maxRetries: 3,
    } as any);

    const count = await syncAllTickets();

    expect(count).toBe(1);
    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Fix bug",
        repoUrl: "https://github.com/o/r",
        agentType: "claude-code",
        ticketSource: "github",
        ticketExternalId: "123",
      }),
    );
    expect(taskService.transitionTask).toHaveBeenCalledWith("task-1", "queued", "ticket_sync");
    expect(taskQueue.add).toHaveBeenCalled();
    expect(mockProvider.addComment).toHaveBeenCalled();
  });

  it("stamps created tasks with the provider's workspace and reads its repo row (issue #544)", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    // Repo is configured in a workspace — webhook/poll-created tasks must
    // inherit it or the workspace-scoped UI filters them out.
    vi.mocked(getRepoByUrl).mockResolvedValueOnce({
      id: "repo-1",
      workspaceId: "ws-1",
      defaultAgentType: null,
    } as any);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Labeled issue",
          body: "Body",
          source: "github",
          externalId: "321",
          url: "https://github.com/o/r/issues/321",
          labels: ["optio"],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "task-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(getRepoByUrl).toHaveBeenCalledWith("https://github.com/o/r", "ws-1");
    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: "https://github.com/o/r",
        workspaceId: "ws-1",
      }),
    );
  });

  it("keeps the provider's workspace when that workspace has not registered the repo", async () => {
    mockDbSelect([
      {
        id: "p1",
        workspaceId: "ws-team",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    // getRepoByUrl default mock resolves null (the workspace has no such repo)
    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Unknown repo issue",
          body: "",
          source: "github",
          externalId: "654",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "task-2", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(getRepoByUrl).toHaveBeenCalledWith("https://github.com/o/r", "ws-team");
    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-team", agentType: "claude-code" }),
    );
  });

  it("a deployment-wide provider follows the repo, as before providers had workspaces", async () => {
    mockDbSelect([
      {
        id: "p1",
        workspaceId: null,
        deploymentWide: true,
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);
    vi.mocked(getUniqueRepoByUrl).mockResolvedValueOnce({
      id: "repo-1",
      workspaceId: "ws-team",
      defaultAgentType: "codex",
    } as any);
    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Team issue",
          body: "",
          source: "github",
          externalId: "987",
          url: "",
          labels: [],
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);
    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "task-3", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(getRepoByUrl).toHaveBeenCalledWith("https://github.com/o/r");
    expect(getUniqueRepoByUrl).toHaveBeenCalledWith("https://github.com/o/r");
    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-team", agentType: "codex" }),
    );
  });

  it("starts nothing for a provider whose workspace was deleted", async () => {
    mockDbSelect([
      {
        id: "p1",
        workspaceId: null,
        deploymentWide: false,
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);
    const fetchActionableTickets = vi.fn().mockResolvedValue([]);
    vi.mocked(getTicketProvider).mockReturnValue({ fetchActionableTickets } as any);

    expect(await syncAllTickets()).toBe(0);

    expect(fetchActionableTickets).not.toHaveBeenCalled();
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  it("skips tickets that already have tasks", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Existing",
          body: "",
          source: "github",
          externalId: "123",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      addComment: vi.fn(),
    } as any);

    // Existing task matches (must include repoUrl for repo-scoped dedup)
    vi.mocked(taskService.listTasks).mockResolvedValue([
      { ticketSource: "github", ticketExternalId: "123", repoUrl: "https://github.com/o/r" },
    ] as any);

    const count = await syncAllTickets();
    expect(count).toBe(0);
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  it("uses codex agent type when ticket has codex label", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Codex task",
          body: "",
          source: "github",
          externalId: "456",
          url: "",
          labels: ["codex"],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ agentType: "codex" }),
    );
  });

  it("uses ticket repo URL when available", async () => {
    mockDbSelect(
      [
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/fallback/repo" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ],
      [{ repoUrl: "https://github.com/owner/specific-repo" }],
    );

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Task",
          body: "",
          source: "github",
          externalId: "789",
          url: "",
          labels: [],
          repo: "owner/specific-repo",
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: "https://github.com/owner/specific-repo",
      }),
    );
  });

  it("skips tickets without repo URL", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: {},
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "No repo",
          body: "",
          source: "github",
          externalId: "999",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);

    const count = await syncAllTickets();
    expect(count).toBe(0);
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  it("handles provider errors gracefully", async () => {
    mockDbSelect([
      { id: "p1", source: "github", config: {}, enabled: true, consecutiveFailures: 0 },
    ]);
    mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("API error")),
    } as any);

    const count = await syncAllTickets();
    expect(count).toBe(0);
  });

  it("continues syncing when comment fails", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Task",
          body: "",
          source: "github",
          externalId: "111",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockRejectedValue(new Error("comment failed")),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    const count = await syncAllTickets();
    expect(count).toBe(1); // Task still synced despite comment failure
  });

  it("queues the task, and keeps sweeping, when recording it on its claim fails", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);
    (db.update as any) = vi.fn(() => ({
      set: () => ({ where: () => Promise.reject(new Error("connection reset")) }),
    }));
    const ticket = (externalId: string) => ({
      title: `Task ${externalId}`,
      body: "",
      source: "github",
      externalId,
      url: "",
      labels: [],
      repo: null,
    });
    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([ticket("201"), ticket("202")]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);
    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask)
      .mockResolvedValueOnce({ id: "t-201", maxRetries: 3 } as any)
      .mockResolvedValueOnce({ id: "t-202", maxRetries: 3 } as any);

    expect(await syncAllTickets()).toBe(2);
    expect(taskService.transitionTask).toHaveBeenCalledWith("t-201", "queued", "ticket_sync");
    expect(taskService.transitionTask).toHaveBeenCalledWith("t-202", "queued", "ticket_sync");
  });

  it("queries a workspace's repos only once even with multiple providers", async () => {
    mockDbSelect(
      [
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
        {
          id: "p2",
          source: "jira",
          config: { baseUrl: "https://j.example.com", email: "a@b.com" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ],
      [{ repoUrl: "https://github.com/o/r" }],
    );

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    // db.select() should be called exactly twice:
    // 1. providers query (from ticketProviders)
    // 2. the workspace's repos (from repos) — only once, not per provider
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it("uses provider config baseUrl for GitLab instead of hardcoded default", async () => {
    mockDbSelect(
      [
        {
          id: "p1",
          source: "gitlab",
          config: { baseUrl: "https://gitlab.corp.example.com" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ],
      [], // no configured repos — forces URL construction fallback
    );

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "GL task",
          body: "",
          source: "gitlab",
          externalId: "42",
          url: "",
          labels: [],
          repo: "team/project",
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: "https://gitlab.corp.example.com/team/project",
      }),
    );
  });

  it("merges encrypted credentials from secrets store into provider config", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "jira",
        config: { baseUrl: "https://j.example.com", email: "a@b.com", label: "optio" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    // Secret contains the sensitive credentials
    vi.mocked(retrieveSecret).mockResolvedValue(JSON.stringify({ apiToken: "secret-token" }));

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    // The provider should receive the merged config with credentials
    const provider = vi.mocked(getTicketProvider).mock.results[0].value;
    const configPassedToProvider = provider.fetchActionableTickets.mock.calls[0][0];
    expect(configPassedToProvider.apiToken).toBe("secret-token");
    expect(configPassedToProvider.baseUrl).toBe("https://j.example.com");

    // Secret should be retrieved with the provider ID
    expect(retrieveSecret).toHaveBeenCalledWith("ticket-provider:p1", "ticket-provider");
  });

  it("persists last_error and increments consecutive_failures on provider error", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 0,
      },
    ]);
    const updateState = mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("Bad credentials")),
    } as any);

    await syncAllTickets();

    // Should have called db.update to persist the error
    expect(db.update).toHaveBeenCalled();
    expect(updateState.setCalls[0]).toEqual(
      expect.objectContaining({
        lastError: "Bad credentials",
        consecutiveFailures: 1,
      }),
    );
  });

  it("clears error fields on successful provider sync", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 3,
        lastError: "Bad credentials",
        lastErrorAt: new Date(),
      },
    ]);
    const updateState = mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    // Should reset error fields on success
    expect(db.update).toHaveBeenCalled();
    expect(updateState.setCalls[0]).toEqual(
      expect.objectContaining({
        lastError: null,
        lastErrorAt: null,
        consecutiveFailures: 0,
      }),
    );
  });

  it("auto-disables provider after 5 consecutive failures", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 4, // one more will hit 5
      },
    ]);
    const updateState = mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("Bad credentials")),
    } as any);

    await syncAllTickets();

    // Should have disabled the provider (enabled: false) on the 5th failure
    expect(db.update).toHaveBeenCalled();
    expect(updateState.setCalls[0]).toEqual(
      expect.objectContaining({
        consecutiveFailures: 5,
        enabled: false,
      }),
    );
  });

  it("falls back to getGitHubToken for GitHub providers without a configured token", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { owner: "o", repo: "r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getGitHubToken).mockResolvedValue("ghs_app_installation_token");

    const mockProvider = {
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    };
    vi.mocked(getTicketProvider).mockReturnValue(mockProvider as any);

    await syncAllTickets();

    expect(getGitHubToken).toHaveBeenCalledWith({ server: true });
    const configPassedToProvider = mockProvider.fetchActionableTickets.mock.calls[0][0];
    expect(configPassedToProvider.token).toBe("ghs_app_installation_token");
  });

  it("does not call getGitHubToken when a token is already supplied via config", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { owner: "o", repo: "r", token: "inline-token" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    expect(getGitHubToken).not.toHaveBeenCalled();
  });

  it("does not call getGitHubToken when a token is supplied via provider secret", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { owner: "o", repo: "r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);
    vi.mocked(retrieveSecret).mockResolvedValue(JSON.stringify({ token: "secret-token" }));

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    expect(getGitHubToken).not.toHaveBeenCalled();
  });

  it("does not call getGitHubToken for non-github providers", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "jira",
        config: { baseUrl: "https://j.example.com", email: "a@b.com" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    expect(getGitHubToken).not.toHaveBeenCalled();
  });

  it("downgrades repeated sync errors to debug level", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 2,
        lastError: "Bad credentials",
      },
    ]);
    mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("Bad credentials")),
    } as any);

    await syncAllTickets();

    // Repeated failure with same message — should log at debug, not error
    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github" }),
      expect.stringContaining("sync tickets"),
    );
    // Should NOT have logged at error level
    expect(logger.error).not.toHaveBeenCalled();
  });

  describe("initial sync backfill (issue #579)", () => {
    const backfillTicket = {
      title: "Pre-existing ticket",
      body: "was labeled before the provider was configured",
      source: "github",
      externalId: "42",
      url: "https://github.com/o/r/issues/42",
      labels: [],
      repo: null,
    };

    function mockProviderWithTicket() {
      const provider = {
        fetchActionableTickets: vi.fn().mockResolvedValue([backfillTicket]),
        fetchTicketComments: vi.fn().mockResolvedValue([]),
        addComment: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(getTicketProvider).mockReturnValue(provider as any);
      return provider;
    }

    it("first sync creates backfill tasks pending, without queueing or commenting", async () => {
      // initialSyncAt is null → this is the provider's first sweep
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: null,
        },
      ]);
      const updates = mockDbUpdate();
      const provider = mockProviderWithTicket();
      vi.mocked(taskService.listTasks).mockResolvedValue([]);
      vi.mocked(taskService.createTask).mockResolvedValue({ id: "t1", maxRetries: 2 } as any);

      const count = await syncAllTickets();

      // The task exists (visible for review) but was never started …
      expect(count).toBe(1);
      expect(taskService.createTask).toHaveBeenCalledTimes(1);
      expect(taskService.transitionTask).not.toHaveBeenCalled();
      expect(taskQueue.add).not.toHaveBeenCalled();
      // … nothing was announced on the ticket …
      expect(provider.addComment).not.toHaveBeenCalled();
      // … and the sweep stamped initial_sync_at so the next sync auto-queues.
      expect(updates.setCalls.some((s) => s.initialSyncAt instanceof Date)).toBe(true);
    });

    it("stamps initial_sync_at even when the first sweep matches nothing", async () => {
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: null,
        },
      ]);
      const updates = mockDbUpdate();
      vi.mocked(getTicketProvider).mockReturnValue({
        fetchActionableTickets: vi.fn().mockResolvedValue([]),
      } as any);

      const count = await syncAllTickets();

      expect(count).toBe(0);
      expect(updates.setCalls.some((s) => s.initialSyncAt instanceof Date)).toBe(true);
    });

    it("does not stamp initial_sync_at when the first sweep fails", async () => {
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: null,
          consecutiveFailures: 0,
        },
      ]);
      const updates = mockDbUpdate();
      vi.mocked(getTicketProvider).mockReturnValue({
        fetchActionableTickets: vi.fn().mockRejectedValue(new Error("API error")),
      } as any);

      await syncAllTickets();

      // The failure bookkeeping ran, but no initialSyncAt stamp — the next
      // successful sync is still treated as the initial backfill sweep.
      expect(updates.setCalls.every((s) => !("initialSyncAt" in s))).toBe(true);
    });

    it("syncs after the initial sweep queue tasks as before", async () => {
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ]);
      mockDbUpdate();
      const provider = mockProviderWithTicket();
      vi.mocked(taskService.listTasks).mockResolvedValue([]);
      vi.mocked(taskService.createTask).mockResolvedValue({ id: "t1", maxRetries: 2 } as any);

      const count = await syncAllTickets();

      expect(count).toBe(1);
      expect(taskService.transitionTask).toHaveBeenCalledWith("t1", "queued", "ticket_sync");
      expect(taskQueue.add).toHaveBeenCalledTimes(1);
      expect(provider.addComment).toHaveBeenCalledTimes(1);
    });
  });
});

describe("GitLab group ticket calls", () => {
  it("sends a group's ticket calls to the ticket's own project", () => {
    expect(
      ticketCallConfig({ source: "gitlab", repo: "platform/tools/app" }, { groupPath: "platform" }),
    ).toEqual({ groupPath: "platform", projectPath: "platform/tools/app" });
    const projectConfig = { projectPath: "g/p" };
    expect(ticketCallConfig({ source: "gitlab", repo: "g/p" }, projectConfig)).toBe(projectConfig);
    expect(ticketCallConfig({ source: "github", repo: "a/b" }, {})).toEqual({});
  });
});
