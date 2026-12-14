import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";
import { CODEX_APP_SERVER_ERROR, CODEX_AUTH_MODE_ERROR } from "@optio/shared";
import { GlobalAuthProvider } from "@/components/layout/global-auth-banner";
import Job from "@/app/jobs/[id]/runs/[runId]/page";
import { TaskWorkspace } from "@/components/tasks/task-workspace";
import type { ReactNode } from "react";

const state = vi.hoisted(() => ({ expired: false, message: "", canManage: true }));
vi.mock("@/hooks/use-current-user", () => ({
  useCurrentUser: () => ({
    isAdmin: true,
    canManageDeploymentSecrets: state.canManage,
    authDisabled: false,
    user: { workspaceRole: "admin" },
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("@/hooks/use-task", () => ({
  useTask: () => ({
    task: {
      id: "task",
      createdAt: "2026-12-12T01:12:00.000Z",
      state: "failed",
      agentType: state.message.includes("Codex") ? "codex" : "claude-code",
      errorMessage: state.message,
      repoUrl: "https://github.com/acme/fixture",
      repoBranch: "main",
      prompt: "Synthetic",
    },
    events: [],
  }),
}));
vi.mock("@/hooks/use-optio-chat", () => ({ useOptioChatStore: () => ({}) }));
vi.mock("@/components/split-pane", () => ({
  SplitPane: ({ right }: { right: ReactNode }) => right,
}));
vi.mock("@/components/tasks/task-relations", () => ({ TaskRelations: () => null }));
vi.mock("@/components/tasks/task-prs", () => ({ TaskPrs: () => null }));
vi.mock("@/components/pipeline-timeline", () => ({ PipelineTimeline: () => null }));
vi.mock("@/components/activity-feed", () => ({ ActivityFeed: () => null }));
vi.mock("@/components/local/terminal-pane", () => ({ TerminalPane: () => null }));
vi.mock("@/hooks/use-page-title", () => ({ usePageTitle: () => {} }));
vi.mock("@/hooks/use-workflow-run-logs", () => ({ useWorkflowRunLogs: () => [] }));
vi.mock("@/components/log-viewer", () => ({ LogViewer: () => null }));
vi.mock("@/components/workflow-run-pipeline-timeline", () => ({
  WorkflowRunPipelineTimeline: () => null,
}));
vi.mock("@/components/pr-status-bar", () => ({ PrStatusBar: () => null }));
vi.mock("@/components/local/embedded-session", () => ({ EmbeddedLocalSession: () => null }));
vi.mock("@/components/resolved-work-avatar", () => ({ ResolvedWorkAvatar: () => null }));
vi.mock("@/components/detail-header", () => ({ DetailHeader: () => null }));
vi.mock("@/lib/api-client", () => ({
  api: {
    getAuthStatus: async () => ({ subscription: { expired: state.expired } }),
    getWorkflowRun: async () => ({
      run: {
        id: "run",
        state: "failed",
        errorMessage: state.message,
        createdAt: "2026-12-12T01:12:00.000Z",
      },
    }),
    getWorkflow: async () => ({ workflow: { id: "job", name: "Synthetic job" } }),
    listLocalHosts: async () => ({ hosts: [] }),
  },
}));

afterEach(cleanup);
describe.each(["Job", "Task"])("%s detail recovery", (page) => {
  async function show(message: string, expired = false, canManage = true) {
    Object.assign(state, { message, expired, canManage });
    const params = Promise.resolve({ id: "job", runId: "run" });
    await act(async () => {
      render(
        <GlobalAuthProvider>
          {page === "Task" ? <TaskWorkspace id="task" /> : <Job params={params} />}
        </GlobalAuthProvider>,
      );
    });
  }
  it.each([CODEX_APP_SERVER_ERROR, CODEX_AUTH_MODE_ERROR])(
    "shows Codex recovery without a Claude paste form for %s",
    async (message) => {
      await show("AgentCredentialError: " + message);
      expect(await screen.findByText("Codex sign-in needs an update")).toBeInTheDocument();
      expect(screen.getByText(/change CODEX_AUTH_MODE/)).toBeInTheDocument();
      expect(screen.queryByPlaceholderText(/Paste token/)).toBeNull();
    },
  );

  const expiredClaude = "Claude OAuth token has expired (detected by pre-flight validation)";
  it("keeps shared Claude recovery visible beside a separate private token update", async () => {
    await show(expiredClaude, true);
    expect(await screen.findByRole("button", { name: "Update my token" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Deployment secrets" })).toHaveAttribute(
      "href",
      "/settings#integrations",
    );
  });
  it("asks a workspace admin without global access to contact a deployment admin", async () => {
    await show(expiredClaude, true, false);
    expect(
      await screen.findByText(/Ask a deployment admin to replace the shared token/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Deployment secrets" })).toBeNull();
  });
  it("does not suggest a shared credential update for a private failure", async () => {
    await show(expiredClaude);
    expect(await screen.findByRole("button", { name: "Update my token" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Deployment secrets" })).toBeNull();
  });
});
