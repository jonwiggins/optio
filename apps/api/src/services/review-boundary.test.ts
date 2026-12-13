import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getTask: vi.fn(),
  getRepoByUrl: vi.fn(),
  getGitPlatformForRepo: vi.fn(),
  createSubtask: vi.fn(),
  transitionTask: vi.fn(),
  add: vi.fn(),
}));
vi.mock("./task-service.js", () => ({
  getTask: mocks.getTask,
  transitionTask: mocks.transitionTask,
}));
vi.mock("./repo-service.js", () => ({ getRepoByUrl: mocks.getRepoByUrl }));
vi.mock("./git-token-service.js", () => ({ getGitPlatformForRepo: mocks.getGitPlatformForRepo }));
vi.mock("./subtask-service.js", () => ({ createSubtask: mocks.createSubtask }));
vi.mock("./optio-settings-service.js", () => ({ getSettings: vi.fn().mockResolvedValue(null) }));
vi.mock("../workers/task-worker.js", () => ({ taskQueue: { add: mocks.add } }));
import { launchReview, restoreReviewOverride } from "./review-service.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getRepoByUrl.mockResolvedValue({ reviewModel: "sonnet" });
  mocks.createSubtask.mockResolvedValue({ id: "review-1" });
  mocks.getGitPlatformForRepo.mockResolvedValue({
    ri: {},
    platform: {
      getPullRequest: vi.fn().mockResolvedValue({ body: "PR" }),
      getReviews: vi.fn().mockResolvedValue([]),
      getIssueComments: vi.fn().mockResolvedValue([]),
      getInlineComments: vi.fn().mockResolvedValue([]),
    },
  });
});

it.each([null, "personal-owner"])(
  "resolves review configuration and Git access in the work's boundary (owner %s)",
  async (ownerUserId) => {
    mocks.getTask.mockResolvedValue({
      id: "parent",
      title: "A change",
      prompt: "Implement it",
      repoUrl: "https://github.com/org/repo",
      prUrl: "https://github.com/org/repo/pull/42",
      workspaceId: "tenant-b",
      ownerUserId,
      createdBy: "different-creator",
    });
    await launchReview("parent");
    expect(mocks.getRepoByUrl).toHaveBeenCalledWith("https://github.com/org/repo", "tenant-b");
    expect(mocks.getGitPlatformForRepo).toHaveBeenCalledWith("https://github.com/org/repo", {
      workspaceId: "tenant-b",
      userId: ownerUserId ?? undefined,
      server: !ownerUserId,
    });
  },
);

const parent = {
  id: "parent",
  title: "A change",
  prompt: "Implement it",
  workspaceId: "workspace",
  ownerUserId: "owner",
  repoUrl: "https://github.com/org/repo",
  prUrl: "https://github.com/org/repo/pull/42",
};
const child = {
  parentTaskId: parent.id,
  workspaceId: parent.workspaceId,
  ownerUserId: parent.ownerUserId,
  repoUrl: parent.repoUrl,
  prompt: "Review PR #42 for: A change",
  agentType: "claude-code",
  metadata: { reviewPrUrl: parent.prUrl },
};

it("rebuilds a legacy queued review with the same owner, agent and review context", async () => {
  mocks.getTask.mockResolvedValue(parent);
  mocks.getRepoByUrl.mockResolvedValue({ reviewAgentType: "gemini", reviewModel: "sonnet" });
  const restored = await restoreReviewOverride({ ...child, metadata: null });
  expect(restored.model).toBe("sonnet");
  expect(restored.taskFileContent).toContain(parent.prompt);
  expect(restored.taskFileContent).toContain(parent.prUrl);
  expect(mocks.getGitPlatformForRepo).toHaveBeenCalledWith(parent.repoUrl, {
    userId: parent.ownerUserId,
    server: false,
    workspaceId: parent.workspaceId,
  });
  expect(mocks.createSubtask).not.toHaveBeenCalled();
  expect(mocks.add).not.toHaveBeenCalled();
});

it.each([
  { ownerUserId: null },
  { workspaceId: "another" },
  { repoUrl: "https://github.com/org/another" },
  { metadata: { retention: { prunedAt: "2026-12-13" } } },
  { prUrl: null },
  { prUrl: "https://github.com/org/repo/pull/43" },
])("refuses to rebuild a review after a parent change (%j)", async (change) => {
  mocks.getTask.mockResolvedValue({ ...parent, ...change });
  await expect(restoreReviewOverride(child)).rejects.toThrow();
  await expect(restoreReviewOverride({ ...child, metadata: null })).rejects.toThrow();
  expect(mocks.getGitPlatformForRepo).not.toHaveBeenCalled();
});
