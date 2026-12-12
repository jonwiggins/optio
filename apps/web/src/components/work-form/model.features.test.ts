import { featuresFromEnv } from "@optio/shared/features";
import { describe as suite, it, expect } from "vitest";
import {
  EMPTY_DRAFT,
  PRESETS,
  TERMINAL,
  WHEN_TYPES,
  draftForFeatures,
  draftAvailable,
  presetsFor,
  whenTypesFor,
  type WorkDraft,
} from "./model";

suite("When answers by deployment features", () => {
  it("keeps every When by default", () => {
    expect(whenTypesFor(featuresFromEnv({}))).toEqual(WHEN_TYPES);
  });

  it("offers the restricted deployment's: no GitHub, Slack, Linear or SaaS alerting", () => {
    expect(
      whenTypesFor(
        featuresFromEnv({
          OPTIO_RUNTIMES: "claude-code,opencode",
          OPTIO_GIT_PLATFORMS: "gitlab",
          OPTIO_TRIGGERS: "manual,schedule,webhook,ticket,gitlab,jira,sentry,alertmanager",
          OPTIO_TICKET_SOURCES: "gitlab,jira",
          OPTIO_CONNECTION_PROVIDERS: "postgres,filesystem,custom-http,custom-mcp",
        }),
      ),
    ).toEqual([
      "manual",
      "schedule",
      "webhook",
      "ticket",
      "gitlab",
      "jira",
      "sentry",
      "alertmanager",
    ]);
  });

  it("moves an example onto GitLab with GitLab selected and leaves it alone by default", () => {
    const assign = PRESETS.find((p) => p.id === "assign")!.apply(EMPTY_DRAFT);
    expect(assign.trigger.ticketSource).toBe("github");
    expect(draftForFeatures(assign, featuresFromEnv({}))).toBe(assign);
    const standard = draftForFeatures(
      assign,
      featuresFromEnv({
        OPTIO_RUNTIMES: "claude-code,opencode",
        OPTIO_GIT_PLATFORMS: "gitlab",
        OPTIO_TRIGGERS: "manual,schedule,webhook,ticket,gitlab,jira,sentry,alertmanager",
        OPTIO_TICKET_SOURCES: "gitlab,jira",
        OPTIO_CONNECTION_PROVIDERS: "postgres,filesystem,custom-http,custom-mcp",
      }),
    );
    expect(standard.trigger.ticketSource).toBe("gitlab");
    expect(standard.event.type).toBe("gitlab");
    expect(standard.event.config).toEqual({
      events: ["review_requested", "mentioned"],
      username: "",
    });
  });

  it("moves an agent the restricted deployment doesn't offer onto Claude Code", () => {
    const codex: WorkDraft = { ...EMPTY_DRAFT, runtime: "codex", agentOptions: { model: "x" } };
    expect(draftForFeatures(codex, featuresFromEnv({}))).toBe(codex);
    const standard = draftForFeatures(
      codex,
      featuresFromEnv({
        OPTIO_RUNTIMES: "claude-code,opencode",
        OPTIO_GIT_PLATFORMS: "gitlab",
        OPTIO_TRIGGERS: "manual,schedule,webhook,ticket,gitlab,jira,sentry,alertmanager",
        OPTIO_TICKET_SOURCES: "gitlab,jira",
        OPTIO_CONNECTION_PROVIDERS: "postgres,filesystem,custom-http,custom-mcp",
      }),
    );
    expect(standard.runtime).toBe("claude-code");
    expect(standard.agentOptions).toEqual({});
    const opencode: WorkDraft = { ...EMPTY_DRAFT, runtime: "opencode" };
    expect(
      draftForFeatures(
        opencode,
        featuresFromEnv({
          OPTIO_RUNTIMES: "claude-code,opencode",
          OPTIO_GIT_PLATFORMS: "gitlab",
          OPTIO_TRIGGERS: "manual,schedule,webhook,ticket,gitlab,jira,sentry,alertmanager",
          OPTIO_TICKET_SOURCES: "gitlab,jira",
          OPTIO_CONNECTION_PROVIDERS: "postgres,filesystem,custom-http,custom-mcp",
        }),
      ).runtime,
    ).toBe("opencode");
    const terminal: WorkDraft = { ...EMPTY_DRAFT, runtime: TERMINAL };
    expect(
      draftForFeatures(
        terminal,
        featuresFromEnv({
          OPTIO_RUNTIMES: "claude-code,opencode",
          OPTIO_GIT_PLATFORMS: "gitlab",
          OPTIO_TRIGGERS: "manual,schedule,webhook,ticket,gitlab,jira,sentry,alertmanager",
          OPTIO_TICKET_SOURCES: "gitlab,jira",
          OPTIO_CONNECTION_PROVIDERS: "postgres,filesystem,custom-http,custom-mcp",
        }),
      ).runtime,
    ).toBe(TERMINAL);
  });
});

suite("independent feature lists in fresh drafts", () => {
  it("chooses an offered runtime and event rather than assuming Claude Code or GitLab", () => {
    const features = featuresFromEnv({ OPTIO_RUNTIMES: "codex", OPTIO_TRIGGERS: "schedule,slack" });
    const draft = draftForFeatures({ ...EMPTY_DRAFT, when: "github" }, features);
    expect(draft.runtime).toBe("codex");
    expect(draft.when).toBe("schedule");
    expect(draft.event.type).toBe("slack");
    expect(draft.agentOptions).toEqual({});
  });
});

suite("new work with narrow deployment choices", () => {
  it("initializes a schedule and keeps edits to it", () => {
    const features = featuresFromEnv({ OPTIO_TRIGGERS: "schedule" });
    expect(draftAvailable(EMPTY_DRAFT, features)).toBe(false);
    expect(draftAvailable({ ...EMPTY_DRAFT, when: "schedule" }, features)).toBe(false);
    const draft = draftForFeatures(EMPTY_DRAFT, features);
    expect(draft.trigger).toEqual({ type: "schedule", cronExpression: "0 9 * * *" });
    expect(draftAvailable(draft, features)).toBe(true);
    draft.trigger.cronExpression = "5 2 * * *";
    expect(draftForFeatures(draft, features)).toBe(draft);
  });

  it("generates a signed webhook once and preserves saved keys", () => {
    const features = featuresFromEnv({ OPTIO_TRIGGERS: "webhook" });
    const draft = draftForFeatures(EMPTY_DRAFT, features);
    expect(draft.trigger.webhookPath).toMatch(/^hook-[a-z2-7]{16}$/);
    expect(draft.trigger.webhookKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(draftForFeatures(draft, features).trigger).toBe(draft.trigger);
    const saved = { type: "webhook" as const, webhookPath: "alerts", hasWebhookKey: true };
    expect(draftForFeatures({ ...draft, trigger: saved }, features).trigger).toBe(saved);
  });

  it("uses an offered ticket source, preserving any labels", () => {
    const features = featuresFromEnv({ OPTIO_TRIGGERS: "ticket", OPTIO_TICKET_SOURCES: "jira" });
    const draft = draftForFeatures(EMPTY_DRAFT, features);
    expect(draft.trigger).toEqual({ type: "ticket", ticketSource: "jira", ticketLabels: [] });
    const assign = PRESETS.find((p) => p.id === "assign")!.apply(EMPTY_DRAFT);
    expect(draftForFeatures(assign, features).trigger).toEqual({
      type: "ticket",
      ticketSource: "jira",
      ticketLabels: ["optio"],
    });
  });

  it("initializes an event-only deployment with its own configuration", () => {
    const features = featuresFromEnv({ OPTIO_TRIGGERS: "jira" });
    const draft = draftForFeatures(EMPTY_DRAFT, features);
    expect(draft.event).toEqual({
      type: "jira",
      config: { events: ["assigned", "mentioned"], user: "" },
    });
    expect(draftAvailable(draft, features)).toBe(true);
  });

  it("never turns a pod-only agent into a command on a machine", () => {
    const features = featuresFromEnv({ OPTIO_RUNTIMES: "copilot" });
    const machine = {
      ...EMPTY_DRAFT,
      location: { ...EMPTY_DRAFT.location, runTarget: "local" as const },
    };
    const draft = draftForFeatures(machine, features);
    expect(draft.runtime).toBe("copilot");
    expect(draftAvailable(draft, features)).toBe(false);
    expect(presetsFor(features).map((p) => p.id)).not.toContain("chat");
    expect(
      draftForFeatures(machine, featuresFromEnv({ OPTIO_RUNTIMES: "copilot,gemini" })).runtime,
    ).toBe("gemini");
  });
});
