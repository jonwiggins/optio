import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn(),
    transaction: (run: (tx: unknown) => unknown) => run({ ...db }),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../db/schema.js", () => ({
  workflowTriggers: {
    id: "workflow_triggers.id",
    workflowId: "workflow_triggers.workflow_id",
    targetType: "workflow_triggers.target_type",
    targetId: "workflow_triggers.target_id",
    type: "workflow_triggers.type",
    enabled: "workflow_triggers.enabled",
    nextFireAt: "workflow_triggers.next_fire_at",
    createdAt: "workflow_triggers.created_at",
  },
}));

import { triggerSecretDigest, verifyTriggerSecret } from "../utils/webhook-signature.js";
import { db } from "../db/client.js";
import {
  advanceSchedule,
  createTrigger,
  deleteTrigger,
  getTriggerFor,
  listDueScheduleTriggers,
  publicTrigger,
  publicTriggers,
  ticketTriggerMatches,
  ticketTriggerParams,
  updateTrigger,
  validateTriggerConfig,
} from "./trigger-service.js";

/** `db.select().from().where()` resolving to `rows`. */
function selectResolving(rows: unknown[]) {
  (db.select as any) = vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi
        .fn()
        .mockReturnValue(
          Object.assign(Promise.resolve(rows), { for: () => Promise.resolve(rows) }),
        ),
    }),
  });
}

/** Capture what `db.insert().values()` is handed. */
function captureInsert() {
  const captured: { values?: any } = {};
  (db.insert as any) = vi.fn().mockReturnValue({
    values: vi.fn().mockImplementation((vals: any) => {
      captured.values = vals;
      return { returning: vi.fn().mockResolvedValue([{ id: "t-1", ...vals }]) };
    }),
  });
  return captured;
}

function captureUpdate(returning: unknown[] = [{ id: "t-1" }]) {
  const captured: { set?: any } = {};
  (db.update as any) = vi.fn().mockReturnValue({
    set: vi.fn().mockImplementation((vals: any) => {
      captured.set = vals;
      return {
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(returning) }),
      };
    }),
  });
  return captured;
}

describe("validateTriggerConfig — the same rules for every target", () => {
  it("takes oncePerTicket only as a boolean", () => {
    expect(validateTriggerConfig("pylon", { oncePerTicket: false })).toBeNull();
    expect(validateTriggerConfig("manual", { oncePerTicket: true })).toBeNull();
    expect(validateTriggerConfig("pylon", { oncePerTicket: "no" })).toBe(
      "oncePerTicket must be true or false",
    );
  });

  it("accepts a complete config of each type", () => {
    expect(validateTriggerConfig("manual", {})).toBeNull();
    expect(validateTriggerConfig("schedule", { cronExpression: "0 9 * * *" })).toBeNull();
    expect(validateTriggerConfig("webhook", { path: "hook-1" })).toBeNull();
    expect(validateTriggerConfig("ticket", { source: "github" })).toBeNull();
    expect(
      validateTriggerConfig("github", { events: ["review_requested"], login: "octocat" }),
    ).toBeNull();
    expect(validateTriggerConfig("github", { events: ["pr_opened"] })).toBeNull();
    expect(validateTriggerConfig("slack", { channelId: "C0123ABCD" })).toBeNull();
    expect(
      validateTriggerConfig("slack", { channelId: "C0123ABCD", postedBy: "bots", bot: "Sentry" }),
    ).toBeNull();
    expect(validateTriggerConfig("linear", { events: ["created"], teams: ["ENG"] })).toBeNull();
    expect(validateTriggerConfig("pylon", {})).toBeNull();
    expect(validateTriggerConfig("pylon", { events: ["issue.created"], secret: "s" })).toBeNull();
    expect(validateTriggerConfig("pagerduty", {})).toBeNull();
    expect(
      validateTriggerConfig("pagerduty", {
        events: ["incident.triggered", "incident.resolved"],
        services: ["PABC123", "Checkout"],
        urgency: "high",
      }),
    ).toBeNull();
  });

  it("checks Pylon's free-text event kinds and PagerDuty's enumerated ones", () => {
    expect(validateTriggerConfig("pylon", { events: "issue.created" })).toMatch(/events/);
    expect(validateTriggerConfig("pylon", { events: ["", "x"] })).toMatch(/1–100/);
    expect(validateTriggerConfig("pylon", { events: ["x".repeat(101)] })).toMatch(/1–100/);
    expect(
      validateTriggerConfig("pylon", { events: Array.from({ length: 21 }, (_, i) => `e${i}`) }),
    ).toMatch(/at most 20/);
    expect(validateTriggerConfig("pylon", { secret: 42 })).toMatch(/secret/);
    expect(validateTriggerConfig("pagerduty", { events: ["incident.exploded"] })).toMatch(
      /Unknown PagerDuty/,
    );
    expect(validateTriggerConfig("pagerduty", { events: "incident.triggered" })).toMatch(/events/);
    expect(validateTriggerConfig("pagerduty", { services: "PABC123" })).toMatch(/services/);
    expect(validateTriggerConfig("pagerduty", { urgency: "medium" })).toMatch(/urgency/);
  });

  it("checks the GitLab, Jira, Sentry, Alertmanager and Datadog configs", () => {
    expect(validateTriggerConfig("gitlab", { events: ["push"] })).toBeNull();
    expect(
      validateTriggerConfig("gitlab", {
        events: ["review_requested", "pipeline_failed"],
        username: "jon",
        projects: ["acme/api"],
        branches: ["main", "release/*"],
        labels: ["backend"],
      }),
    ).toBeNull();
    expect(validateTriggerConfig("gitlab", { events: ["review_requested"] })).toMatch(/username/);
    expect(validateTriggerConfig("gitlab", {})).toMatch(/username/);
    expect(validateTriggerConfig("gitlab", { events: ["mr_exploded"] })).toMatch(/Unknown gitlab/);
    expect(validateTriggerConfig("gitlab", { events: ["push"], branches: "main" })).toMatch(
      /branches/,
    );

    expect(validateTriggerConfig("jira", { events: ["created"], projects: ["ENG"] })).toBeNull();
    expect(validateTriggerConfig("jira", { events: ["assigned"], user: "Jon" })).toBeNull();
    expect(validateTriggerConfig("jira", { events: ["mentioned"] })).toMatch(/user/);
    expect(validateTriggerConfig("jira", { events: ["created"], statuses: [1] })).toMatch(
      /statuses/,
    );
    expect(validateTriggerConfig("jira", { events: ["closed"] })).toMatch(/Unknown jira/);

    expect(validateTriggerConfig("sentry", {})).toBeNull();
    expect(
      validateTriggerConfig("sentry", {
        events: ["issue_created", "metric_alert_critical"],
        projects: ["api"],
        environments: ["prod"],
        levels: ["error", "fatal"],
      }),
    ).toBeNull();
    expect(validateTriggerConfig("sentry", { events: ["issue_exploded"] })).toMatch(
      /Unknown sentry/,
    );
    expect(validateTriggerConfig("sentry", { levels: ["loud"] })).toMatch(/level/);

    expect(validateTriggerConfig("alertmanager", {})).toBeNull();
    expect(
      validateTriggerConfig("alertmanager", {
        events: ["firing"],
        alertnames: ["HighLatency"],
        severities: ["critical"],
        receivers: ["optio"],
        secret: "s",
      }),
    ).toBeNull();
    expect(validateTriggerConfig("alertmanager", { events: ["pending"] })).toMatch(
      /Unknown alertmanager/,
    );
    expect(validateTriggerConfig("alertmanager", { secret: 42 })).toMatch(/secret/);

    expect(validateTriggerConfig("datadog", {})).toBeNull();
    expect(
      validateTriggerConfig("datadog", {
        events: ["triggered", "recovered"],
        priorities: ["P1", "p2"],
        tags: ["env:prod"],
        monitors: ["CPU high"],
      }),
    ).toBeNull();
    expect(validateTriggerConfig("datadog", { events: ["exploded"] })).toMatch(/Unknown datadog/);
    expect(validateTriggerConfig("datadog", { priorities: ["P9"] })).toMatch(/P1–P5/);
    expect(validateTriggerConfig("datadog", { secret: 42 })).toMatch(/secret/);

    // GitHub's repo-level kinds need no login; its new filters are string arrays.
    expect(
      validateTriggerConfig("github", {
        events: ["push", "workflow_failed"],
        branches: ["main"],
        workflows: ["CI"],
        labels: ["bug"],
      }),
    ).toBeNull();
    expect(validateTriggerConfig("github", { events: ["push"], workflows: "CI" })).toMatch(
      /workflows/,
    );
    // The conversation kinds and their who / what filters (#687).
    expect(
      validateTriggerConfig("github", {
        events: ["issue_commented", "issue_edited", "pr_review_submitted", "dependabot_alert"],
        labels: ["needs-info"],
        authorOnly: true,
        postedBy: "people",
        ignoreLogins: ["optio-bot"],
        bodyMatches: "/optio",
        reviewStates: ["changes_requested"],
        severities: ["critical", "high"],
      }),
    ).toBeNull();
    expect(
      validateTriggerConfig("github", {
        events: ["pr_commented"],
        bodyMatches: "/\\/optio (retry|rerun)/i",
      }),
    ).toBeNull();
    expect(
      validateTriggerConfig("github", { events: ["pr_commented"], bodyMatches: "/(/" }),
    ).toMatch(/bodyMatches/);
    expect(
      validateTriggerConfig("github", { events: ["pr_commented"], bodyMatches: "x".repeat(201) }),
    ).toMatch(/200/);
    expect(
      validateTriggerConfig("github", { events: ["pr_commented"], postedBy: "robots" }),
    ).toMatch(/postedBy/);
    expect(
      validateTriggerConfig("github", { events: ["pr_commented"], authorOnly: "yes" }),
    ).toMatch(/authorOnly/);
    expect(
      validateTriggerConfig("github", {
        events: ["pr_review_submitted"],
        reviewStates: ["dismissed"],
      }),
    ).toMatch(/review state/);
    expect(
      validateTriggerConfig("github", { events: ["dependabot_alert"], severities: "high" }),
    ).toMatch(/severities/);
    expect(
      validateTriggerConfig("github", { events: ["issue_commented"], ignoreLogins: [1] }),
    ).toMatch(/ignoreLogins/);
  });

  it("names what's missing", () => {
    expect(validateTriggerConfig("schedule", {})).toMatch(/cronExpression/);
    expect(validateTriggerConfig("webhook", { path: "p", secret: 42 })).toMatch(/secret/);
    expect(validateTriggerConfig("webhook", { path: "" })).toMatch(/path/);
    expect(validateTriggerConfig("ticket", {})).toMatch(/source/);
    expect(validateTriggerConfig("github", { events: ["mentioned"] })).toMatch(/login/);
    expect(validateTriggerConfig("github", {})).toMatch(/login/);
    expect(validateTriggerConfig("github", { events: ["nope"], login: "x" })).toMatch(/Unknown/);
    expect(validateTriggerConfig("github", { events: ["pr_opened"], repos: "acme/app" })).toMatch(
      /repos/,
    );
    expect(validateTriggerConfig("slack", { channelId: "general" })).toMatch(/channelId/);
    expect(validateTriggerConfig("slack", { channelId: "C0123ABCD", postedBy: "robots" })).toMatch(
      /postedBy/,
    );
    expect(validateTriggerConfig("slack", { channelId: "C0123ABCD", bot: 7 })).toMatch(/bot/);
    expect(validateTriggerConfig("linear", { events: ["assigned"] })).toMatch(/user/);
  });
});

describe("createTrigger", () => {
  beforeEach(() => vi.clearAllMocks());

  it("computes a schedule's first nextFireAt and mirrors a Job's id into workflowId", async () => {
    const captured = captureInsert();
    const row = await createTrigger({
      targetType: "job",
      targetId: "w-1",
      type: "schedule",
      config: { cronExpression: "0 0 * * *" },
    });
    expect(row.id).toBe("t-1");
    expect(captured.values.workflowId).toBe("w-1");
    expect(captured.values.targetType).toBe("job");
    expect(captured.values.enabled).toBe(true);
    expect(captured.values.nextFireAt).toBeInstanceOf(Date);
  });

  it("leaves workflowId null for other targets and nextFireAt null off-schedule", async () => {
    const captured = captureInsert();
    await createTrigger({ targetType: "task_config", targetId: "tc-1", type: "manual" });
    expect(captured.values.workflowId).toBeNull();
    expect(captured.values.nextFireAt).toBeNull();
    expect(captured.values.config).toEqual({});
  });

  it("a disabled schedule has no nextFireAt", async () => {
    const captured = captureInsert();
    await createTrigger({
      targetType: "local_blueprint",
      targetId: "b-1",
      type: "schedule",
      config: { cronExpression: "0 0 * * *" },
      enabled: false,
    });
    expect(captured.values.nextFireAt).toBeNull();
  });

  it("takes a GitHub event trigger on a Job, a scheduled Task, and an agent alike", async () => {
    for (const targetType of ["job", "task_config", "persistent_agent"] as const) {
      const captured = captureInsert();
      await createTrigger({
        targetType,
        targetId: "x",
        type: "github",
        config: { events: ["pr_opened"] },
      });
      expect(captured.values.type).toBe("github");
    }
  });

  it("mints a Pylon trigger's secret when none is given, and keeps a given one", async () => {
    const minted = captureInsert();
    const created = await createTrigger({
      targetType: "job",
      targetId: "w-1",
      type: "pylon",
      config: { events: ["issue.created"], hasSecret: true },
    });
    const token = created.config!.secret as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(minted.values.config.secret.algorithm).toBe("scrypt-v1");
    expect(await verifyTriggerSecret(token, minted.values.config.secret)).toBe(true);
    expect(publicTrigger(minted.values).config).toEqual({
      events: ["issue.created"],
      hasSecret: true,
    });
    expect(minted.values.config.events).toEqual(["issue.created"]);
    expect(minted.values.config).not.toHaveProperty("hasSecret");

    const given = captureInsert();
    await createTrigger({
      targetType: "persistent_agent",
      targetId: "a-1",
      type: "pylon",
      config: { secret: "my-own" },
    });
    expect(given.values.config.secret.algorithm).toBe("scrypt-v1");
    expect(await verifyTriggerSecret("my-own", given.values.config.secret)).toBe(true);

    // Other types are stored as given — no secret appears from nowhere.
    const github = captureInsert();
    await createTrigger({
      targetType: "job",
      targetId: "w-1",
      type: "pagerduty",
      config: { events: ["incident.triggered"] },
    });
    expect(github.values.config).toEqual({ events: ["incident.triggered"] });
  });

  it("refuses a type the target can't take", async () => {
    await expect(
      createTrigger({ targetType: "pr_review", targetId: "r-1", type: "webhook" }),
    ).rejects.toThrow("unsupported_type");
  });

  it("refuses a webhook path already in use", async () => {
    selectResolving([{ id: "other", type: "webhook", config: { path: "hook-1" } }]);
    await expect(
      createTrigger({
        targetType: "job",
        targetId: "w-1",
        type: "webhook",
        config: { path: "hook-1" },
      }),
    ).rejects.toThrow("duplicate_webhook_path");
  });
});

describe("updateTrigger", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reschedules on a new cron", async () => {
    selectResolving([
      { id: "t-1", type: "schedule", config: { cronExpression: "0 0 * * *" }, enabled: true },
    ]);
    const captured = captureUpdate();
    await updateTrigger("t-1", { config: { cronExpression: "*/5 * * * *" } });
    expect(captured.set.config).toEqual({ cronExpression: "*/5 * * * *" });
    expect(captured.set.nextFireAt).toBeInstanceOf(Date);
  });

  it("clears nextFireAt when a schedule is disabled", async () => {
    selectResolving([
      { id: "t-1", type: "schedule", config: { cronExpression: "0 0 * * *" }, enabled: true },
    ]);
    const captured = captureUpdate();
    await updateTrigger("t-1", { enabled: false });
    expect(captured.set.nextFireAt).toBeNull();
  });

  it("returns null for an unknown trigger", async () => {
    selectResolving([]);
    expect(await updateTrigger("nope", { enabled: false })).toBeNull();
  });

  it("keeps a Pylon / webhook secret the new config omits or blanks, replaces one it carries", async () => {
    const stored = {
      id: "t-1",
      type: "pylon",
      config: { secret: await triggerSecretDigest("keep-me"), events: ["a"] },
    };
    selectResolving([stored]);
    let captured = captureUpdate();
    await updateTrigger("t-1", { config: { events: ["b"], hasSecret: true } });
    expect(captured.set.config).toEqual({ events: ["b"], secret: stored.config.secret });

    selectResolving([stored]);
    captured = captureUpdate();
    await updateTrigger("t-1", { config: { events: ["c"], secret: "" } });
    expect(captured.set.config).toEqual({ events: ["c"], secret: stored.config.secret });

    selectResolving([stored]);
    captured = captureUpdate();
    await updateTrigger("t-1", { config: { events: ["d"], secret: "new-one" } });
    expect(captured.set.config).toEqual({
      events: ["d"],
      secret: expect.objectContaining({ algorithm: "scrypt-v1" }),
    });
    expect(await verifyTriggerSecret("new-one", captured.set.config.secret)).toBe(true);
    expect(await verifyTriggerSecret("keep-me", captured.set.config.secret)).toBe(false);

    selectResolving([
      { id: "t-2", type: "webhook", config: { path: "p", secret: { sealed: true } } },
    ]);
    captured = captureUpdate();
    await updateTrigger("t-2", { config: { path: "p" } });
    expect(captured.set.config).toEqual({ path: "p", secret: { sealed: true } });

    // Other types don't carry one; the config is stored as given.
    selectResolving([{ id: "t-3", type: "github", config: { login: "x", secret: "stray" } }]);
    captured = captureUpdate();
    await updateTrigger("t-3", { config: { login: "y" } });
    expect(captured.set.config).toEqual({ login: "y" });
  });
});

describe("publicTrigger", () => {
  it("strips a stored secret and says hasSecret instead", () => {
    const row = { id: "t", type: "pylon", config: { secret: "s3", events: ["a"] }, enabled: true };
    expect(publicTrigger(row)).toEqual({
      id: "t",
      type: "pylon",
      config: { events: ["a"], hasSecret: true },
      enabled: true,
    });
    expect(row.config.secret).toBe("s3");
    expect(publicTrigger({ type: "webhook", config: { path: "p", secret: "x" } }).config).toEqual({
      path: "p",
      hasSecret: true,
    });
  });

  it("leaves rows without a secret, and other types, alone", () => {
    const bare = { type: "pylon", config: { events: ["a"] } };
    expect(publicTrigger(bare)).toBe(bare);
    const nul = { type: "webhook", config: null };
    expect(publicTrigger(nul)).toBe(nul);
    const github = { type: "github", config: { secret: "not-ours" } };
    expect(publicTrigger(github)).toBe(github);
    expect(publicTriggers([bare, { type: "pylon", config: { secret: "s" } }])).toEqual([
      bare,
      { type: "pylon", config: { hasSecret: true } },
    ]);
  });
});

describe("getTriggerFor / deleteTrigger", () => {
  it("only returns a trigger that belongs to the target", async () => {
    selectResolving([{ id: "t-1", targetType: "job", targetId: "w-1" }]);
    expect(await getTriggerFor("job", "w-1", "t-1")).toMatchObject({ id: "t-1" });
    expect(await getTriggerFor("job", "w-2", "t-1")).toBeNull();
    expect(await getTriggerFor("task_config", "w-1", "t-1")).toBeNull();
  });

  it("reports whether a delete removed a row", async () => {
    (db.delete as any) = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: "t-1" }]) }),
    });
    expect(await deleteTrigger("t-1")).toBe(true);
    (db.delete as any) = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
    });
    expect(await deleteTrigger("t-2")).toBe(false);
  });
});

describe("schedules", () => {
  it("advanceSchedule stamps lastFiredAt and moves nextFireAt past it", async () => {
    let captured: any;
    (db.update as any) = vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((vals: any) => {
        captured = vals;
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    });
    await advanceSchedule("t-1", "0 0 * * *");
    expect(captured.lastFiredAt).toBeInstanceOf(Date);
    expect(captured.nextFireAt.getTime()).toBeGreaterThan(captured.lastFiredAt.getTime());
  });

  it("listDueScheduleTriggers returns rows of every target type", async () => {
    const rows = [
      { id: "t-1", targetType: "job" },
      { id: "t-2", targetType: "local_blueprint" },
    ];
    selectResolving(rows);
    expect(await listDueScheduleTriggers()).toEqual(rows);
  });
});

describe("ticket trigger helpers", () => {
  it("ticketTriggerMatches filters by source and any-match labels", () => {
    const ticket = { source: "linear", labels: ["bug", "triage"] };
    expect(ticketTriggerMatches({}, ticket)).toBe(true);
    expect(ticketTriggerMatches({ source: "linear" }, ticket)).toBe(true);
    expect(ticketTriggerMatches({ source: "github" }, ticket)).toBe(false);
    expect(ticketTriggerMatches({ labels: ["triage", "cve"] }, ticket)).toBe(true);
    expect(ticketTriggerMatches({ labels: ["cve"] }, ticket)).toBe(false);
    expect(ticketTriggerMatches({ labels: [] }, ticket)).toBe(true);
  });

  it("ticketTriggerParams emits the six ticket params every target reads", () => {
    expect(
      ticketTriggerParams({ source: "jira", externalId: "OPS-1", title: "T", labels: ["a", "b"] }),
    ).toEqual({
      ticketSource: "jira",
      ticketExternalId: "OPS-1",
      ticketTitle: "T",
      ticketBody: "",
      ticketUrl: "",
      ticketLabels: "a,b",
    });
  });
});
