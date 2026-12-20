import { checkPromptKeywords, promptDeliveryFor } from "@optio/shared";
import { describe, it, expect, vi } from "vitest";

// ── Mocks ──────────────────────────────────────────────────────────────────────

vi.mock("../db/client.js", () => {
  const mockSelect = vi.fn().mockReturnThis();
  const mockFrom = vi.fn().mockReturnThis();
  const mockWhere = vi.fn().mockReturnThis();
  const mockUpdate = vi.fn().mockReturnThis();
  const mockSet = vi.fn().mockReturnThis();
  const mockReturning = vi.fn().mockResolvedValue([]);
  const mockInsert = vi.fn().mockReturnThis();
  const mockValues = vi.fn().mockReturnThis();

  return {
    db: {
      select: mockSelect,
      from: mockFrom,
      where: mockWhere,
      update: mockUpdate,
      set: mockSet,
      returning: mockReturning,
      insert: mockInsert,
      values: mockValues,
    },
  };
});

vi.mock("../db/schema.js", () => ({
  tasks: { id: "id", state: "state" },
  workflowRuns: { id: "id", workflowId: "workflow_id", state: "state" },
  workDefinitions: { id: "id", runTarget: "run_target" },
  workflowPods: { id: "id" },
}));

vi.mock("../services/redis-config.js", () => ({
  getBullMQConnectionOptions: () => ({ url: "redis://localhost:6379", maxRetriesPerRequest: null }),
  getBullMQOptions: () => ({
    connection: { url: "redis://localhost:6379", maxRetriesPerRequest: null },
    prefix: "bull",
  }),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(function () {
    return {
      add: vi.fn().mockResolvedValue({}),
      close: vi.fn().mockResolvedValue(undefined),
    };
  }),
  Worker: vi.fn().mockImplementation(function (_name: string, _fn: unknown, _opts: unknown) {
    return {
      on: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock("../services/workflow-service.js", () => ({
  getWorkflow: vi.fn(),
  getWorkflowRun: vi.fn(),
  appendWorkflowRunLog: vi.fn().mockResolvedValue({}),
  isCommandJob: (w: { agentRuntime: string }) => w.agentRuntime === "shell",
}));

vi.mock("../services/workflow-pool-service.js", () => ({
  getOrCreateWorkflowPod: vi.fn(),
  startRunInPod: vi.fn(),
  releaseRun: vi.fn(),
}));

vi.mock("../services/agent-event-parser.js", () => ({
  parseClaudeEvent: vi.fn().mockReturnValue({ entries: [], sessionId: undefined }),
}));

vi.mock("../services/event-bus.js", () => ({
  publishWorkflowRunEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../services/secret-service.js", () => ({
  resolveSecretsForTask: vi.fn().mockResolvedValue({}),
  retrieveSecretWithFallback: vi.fn().mockResolvedValue(null),
}));

vi.mock("../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

// Import after mocks
import {
  buildWorkflowAgentCommand,
  jobRunOutput,
  renderJobInput,
  renderWorkflowPrompt,
  shouldRetryWorkflowProvisioning,
} from "./workflow-worker.js";

describe("renderWorkflowPrompt", () => {
  it("warns about literal conditionals before a Claude Job command", () => {
    const template = "{{#if urgent}}/goal tests pass{{/if}}";
    const rendered = renderWorkflowPrompt(template, { urgent: true });
    expect(rendered).toBe(template);
    const context = {
      harness: "claude-code",
      delivery: promptDeliveryFor("standalone", false),
      skills: [],
    };
    expect(checkPromptKeywords(template, context)[0]).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("Jobs leave"),
    });
    expect(checkPromptKeywords("/goal {{target}}", context)[0].severity).toBe("active");
  });

  it("replaces param variables in the template", () => {
    const template = "Analyze {{repo}} and fix {{issue}}";
    const params = { repo: "my-app", issue: "bug #42" };
    const result = renderWorkflowPrompt(template, params);
    expect(result).toBe("Analyze my-app and fix bug #42");
  });

  it("leaves unknown variables as-is", () => {
    const template = "Process {{known}} and {{unknown}}";
    const params = { known: "value" };
    const result = renderWorkflowPrompt(template, params);
    expect(result).toBe("Process value and {{unknown}}");
  });

  it("handles empty params", () => {
    const template = "No params here";
    const result = renderWorkflowPrompt(template, {});
    expect(result).toBe("No params here");
  });

  it("handles null/undefined params", () => {
    const template = "No params here";
    const result = renderWorkflowPrompt(template, undefined);
    expect(result).toBe("No params here");
  });

  it("converts non-string param values to strings", () => {
    const template = "Count: {{count}}, active: {{active}}";
    const params = { count: 42, active: true };
    const result = renderWorkflowPrompt(template, params);
    expect(result).toBe("Count: 42, active: true");
  });
});

describe("buildWorkflowAgentCommand", () => {
  describe("claude-code agent", () => {
    it("produces a claude command with stream-json output", () => {
      const cmds = buildWorkflowAgentCommand("claude-code", {
        OPTIO_PROMPT: "Run analysis",
      });

      expect(cmds.some((c) => c.includes("claude --print"))).toBe(true);
      expect(cmds.some((c) => c.includes("--dangerously-skip-permissions"))).toBe(true);
      expect(cmds.some((c) => c.includes("--output-format stream-json"))).toBe(true);
      expect(cmds.some((c) => c.includes("--verbose"))).toBe(true);
    });

    it("uses workflow maxTurns when specified", () => {
      const cmds = buildWorkflowAgentCommand(
        "claude-code",
        {
          OPTIO_PROMPT: "Do work",
        },
        { maxTurns: 50 },
      );
      expect(cmds.some((c) => c.includes("--max-turns 50"))).toBe(true);
    });

    it("defaults to 250 max turns when not specified", () => {
      const cmds = buildWorkflowAgentCommand("claude-code", {
        OPTIO_PROMPT: "Do work",
      });
      expect(cmds.some((c) => c.includes("--max-turns 250"))).toBe(true);
    });

    it("adds --model flag when OPTIO_CLAUDE_MODEL is set", () => {
      const cmds = buildWorkflowAgentCommand("claude-code", {
        OPTIO_PROMPT: "Do work",
        OPTIO_CLAUDE_MODEL: "sonnet",
      });
      expect(cmds.some((c) => c.includes("--model 'sonnet'"))).toBe(true);
    });

    it("does not embed the prompt in the command", () => {
      const cmds = buildWorkflowAgentCommand("claude-code", {
        OPTIO_PROMPT: "SECRET PROMPT TEXT",
      });
      const joined = cmds.join("\n");
      expect(joined).not.toContain("SECRET PROMPT TEXT");
    });
  });

  describe("codex agent", () => {
    it("produces a codex exec command", () => {
      const cmds = buildWorkflowAgentCommand("codex", {
        OPTIO_PROMPT: "Build feature",
      });
      expect(cmds.some((c) => c.includes("codex exec"))).toBe(true);
      expect(cmds.some((c) => c.includes("--dangerously-bypass-approvals-and-sandbox"))).toBe(true);
    });
  });

  describe("unknown agent", () => {
    it("produces an error for unknown agent types", () => {
      const cmds = buildWorkflowAgentCommand("unknown-agent", {
        OPTIO_PROMPT: "Do something",
      });
      expect(cmds.some((c) => c.includes("Unknown agent type"))).toBe(true);
      expect(cmds.some((c) => c.includes("exit 1"))).toBe(true);
    });
  });
});

describe("renderJobInput", () => {
  it("passes a command Job's params as shell variables and leaves an agent's prompt as written", () => {
    const params = { name: "a b" };
    expect(renderJobInput({ agentRuntime: "shell", promptTemplate: "echo {{name}}" }, params)).toBe(
      `OPTIO_PARAM_name='a b'\necho "\${OPTIO_PARAM_name}"`,
    );
    expect(
      renderJobInput({ agentRuntime: "claude-code", promptTemplate: "Greet {{name}}" }, params),
    ).toBe("Greet a b");
  });
});

describe("jobRunOutput", () => {
  it("stores the run's summary without NULs (Postgres refuses one in jsonb)", () => {
    expect(jobRunOutput({ summary: "half\u0000done" })).toEqual({ summary: "half\uFFFDdone" });
    expect(jobRunOutput({ summary: "clean" })).toEqual({ summary: "clean" });
    expect(jobRunOutput({})).toEqual({ summary: undefined });
  });
});

describe("shouldRetryWorkflowProvisioning", () => {
  it("retries a transient error while the run is running and no execution was attempted", () => {
    expect(
      shouldRetryWorkflowProvisioning(new Error("Temporary pod timeout"), false, "running"),
    ).toBe(true);
  });

  it("never retries after the agent execution started", () => {
    expect(
      shouldRetryWorkflowProvisioning(new Error("Temporary pod timeout"), true, "running"),
    ).toBe(false);
  });

  it("never retries unless the run is still running", () => {
    for (const state of ["queued", "failed", "completed", "cancelled"]) {
      expect(
        shouldRetryWorkflowProvisioning(new Error("Temporary pod timeout"), false, state),
      ).toBe(false);
    }
  });

  it("does not provision-retry non-retryable provisioning errors", () => {
    expect(
      shouldRetryWorkflowProvisioning(
        new Error("Secret not found: ANTHROPIC_API_KEY (scope: global)"),
        false,
        "running",
      ),
    ).toBe(false);
  });

  it("does not provision-retry duplicate MCP names or Codex sign-in errors", () => {
    expect(
      shouldRetryWorkflowProvisioning(
        new Error(
          'Duplicate MCP name "demo" from global MCP server (a) and connection (b). Rename one.',
        ),
        false,
        "running",
      ),
    ).toBe(false);
    expect(
      shouldRetryWorkflowProvisioning(
        new Error(
          "Codex pods no longer support app-server sign-in. Pick an OpenAI API key or Bedrock.",
        ),
        false,
        "running",
      ),
    ).toBe(false);
  });
});
