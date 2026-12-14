import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { featuresFromEnv } from "@optio/shared/features";
vi.mock("@/hooks/use-features", () => ({
  useFeatures: () => ({ features: featuresFromEnv({}), loaded: true }),
}));
vi.mock("@/hooks/use-current-user", () => ({
  useCurrentUser: () => ({
    user: null,
    loaded: true,
    authDisabled: true,
    isAdmin: true,
    canManageDeploymentSecrets: true,
    canMutate: true,
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
const createSecret = vi.fn().mockResolvedValue({});
const getAuthStatus = vi.fn().mockResolvedValue({ subscription: { available: false } });
vi.mock("@/lib/api-client", () => ({
  api: {
    getAuthProviders: vi
      .fn()
      .mockResolvedValue({ authDisabled: true, setupRequired: false, providers: [] }),
    getHealth: vi.fn().mockResolvedValue({ healthy: true }),
    getGitHubAppStatus: vi.fn().mockResolvedValue({ configured: true }),
    getAuthStatus: () => getAuthStatus(),
    validateOpenAIKey: vi.fn().mockResolvedValue({ valid: true }),
    validateAnthropicKey: vi.fn().mockResolvedValue({ valid: true }),
    createSecret: (...args: unknown[]) => createSecret(...args),
    listUserRepos: vi.fn().mockResolvedValue({ repos: [] }),
  },
}));
import SetupPage from "./page";
afterEach(() => {
  cleanup();
  createSecret.mockClear();
});
async function openAgentStep() {
  render(<SetupPage />);
  const start = screen.getByRole("button", { name: /Get Started/ });
  await waitFor(() => expect(start).not.toBeDisabled());
  fireEvent.click(start);
  await screen.findByRole("heading", { name: "Git Provider" });
  const next = screen.getByRole("button", { name: /Continue/ });
  await waitFor(() => expect(next).not.toBeDisabled());
  fireEvent.click(next);
  await screen.findByRole("heading", { name: "Agent Configuration" });
}
describe("setup OpenCode Zen / Go key", () => {
  it("lets an OpenCode key alone finish the agent step and stores it as OPENCODE_API_KEY", async () => {
    await openAgentStep();
    const next = screen.getByRole("button", { name: /Continue/ });
    expect(next).toBeDisabled();

    fireEvent.click(screen.getByRole("radio", { name: /OpenCode Zen \/ Go API key/ }));
    fireEvent.change(screen.getByPlaceholderText("OpenCode API key"), {
      target: { value: " oc-test-key " },
    });
    await waitFor(() => expect(next).not.toBeDisabled());
    fireEvent.click(next);

    await waitFor(() =>
      expect(createSecret).toHaveBeenCalledWith({
        name: "OPENCODE_API_KEY",
        value: "oc-test-key",
        scope: "global",
      }),
    );
  });
});

describe("setup sign-in scope", () => {
  async function saveAgentStep() {
    const next = screen.getByRole("button", { name: /Continue/ });
    await waitFor(() => expect(next).not.toBeDisabled());
    fireEvent.click(next);
    await waitFor(() => expect(createSecret).toHaveBeenCalled());
  }

  it.each([
    ["global", false],
    ["user", false],
    ["global", true],
  ] as const)(
    "stores only the Codex key and mode for a %s OpenAI key (existing Claude subscription: %s)",
    async (scope, detected) => {
      getAuthStatus.mockResolvedValueOnce({ subscription: { available: detected } });
      await openAgentStep();
      if (detected) await screen.findByText(/Claude subscription token detected/);
      if (scope === "user") fireEvent.click(screen.getByRole("radio", { name: /Private/ }));
      fireEvent.paste(screen.getByLabelText("OpenAI API key"), {
        clipboardData: { getData: () => "sk-synthetic-codex" },
      });
      await screen.findByText("API key valid");
      await saveAgentStep();
      await waitFor(() =>
        expect(createSecret.mock.calls.map(([secret]) => secret)).toEqual([
          { name: "OPENAI_API_KEY", value: "sk-synthetic-codex", scope },
          { name: "CODEX_AUTH_MODE", value: "api-key", scope },
        ]),
      );
    },
  );

  it.each([
    ["oauth-token", "CLAUDE_CODE_OAUTH_TOKEN", "synthetic-token"],
    ["api-key", "ANTHROPIC_API_KEY", "sk-ant-synthetic"],
    ["vertex-ai", "CLAUDE_VERTEX_PROJECT_ID", "synthetic-project"],
  ])(
    "stores a chosen private Claude %s mode after its private credential",
    async (mode, name, value) => {
      await openAgentStep();
      fireEvent.click(screen.getByRole("radio", { name: /Private/ }));
      if (mode === "api-key") {
        fireEvent.click(screen.getByRole("radio", { name: /Pay-per-use via the Anthropic API/ }));
        fireEvent.paste(screen.getByPlaceholderText("sk-ant-..."), {
          clipboardData: { getData: () => value },
        });
      } else if (mode === "vertex-ai") {
        fireEvent.click(screen.getByRole("radio", { name: /Route Claude API calls/ }));
        fireEvent.change(screen.getByPlaceholderText("GCP Project ID (required)"), {
          target: { value },
        });
      } else {
        fireEvent.change(await screen.findByPlaceholderText("Paste token here"), {
          target: { value },
        });
      }
      await saveAgentStep();
      await waitFor(() =>
        expect(createSecret).toHaveBeenLastCalledWith({
          name: "CLAUDE_AUTH_MODE",
          value: mode,
          scope: "user",
        }),
      );
      expect(createSecret).toHaveBeenNthCalledWith(1, { name, value, scope: "user" });
      for (const [saved] of createSecret.mock.calls) expect(saved.scope).toBe("user");
    },
  );
});
