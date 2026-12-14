import { afterAll, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { CODEX_AUTH_MODE_ERROR } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviewRuns, prReviews, secrets, users } from "../db/schema.js";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { buildAgentEnvironment } from "../services/agent-environment-service.js";
import { storeSecret } from "../services/secret-service.js";
import { prReviewRunQueue, startPrReviewWorker } from "./pr-review-worker.js";

// Prevent any external access even if mode resolution regresses.
vi.mock("../services/agent-environment-service.js", () => ({
  buildAgentEnvironment: vi.fn().mockRejectedValue(new Error("Unexpected launch")),
}));

afterAll(async () => {
  await prReviewRunQueue.close();
});

it("fails a Codex PR review before launch when its creator's saved mode cannot be read", async () => {
  const { id: workspaceId } = await insertWorkspace();
  const repo = await insertRepo({ workspaceId, reviewAgentType: "codex" });
  const [user] = await db
    .insert(users)
    .values({
      provider: "google",
      externalId: "review-owner",
      email: "review@example.invalid",
      displayName: "Reviewer",
    })
    .returning();
  await storeSecret("OPENAI_API_KEY", "synthetic-key");
  await storeSecret("CODEX_AUTH_MODE", "api-key");
  await storeSecret("CODEX_AUTH_MODE", "app-server", "user", undefined, user.id);
  await db
    .update(secrets)
    .set({ authTag: Buffer.alloc(16) })
    .where(and(eq(secrets.name, "CODEX_AUTH_MODE"), eq(secrets.userId, user.id)));
  const [review] = await db
    .insert(prReviews)
    .values({
      workspaceId,
      createdBy: user.id,
      repoUrl: repo.repoUrl,
      repoOwner: "it-org",
      repoName: repo.fullName.split("/")[1],
      prUrl: repo.repoUrl + "/pull/1",
      prNumber: 1,
      headSha: "abc",
      state: "reviewing",
    })
    .returning();
  const [run] = await db
    .insert(prReviewRuns)
    .values({ prReviewId: review.id, state: "queued" })
    .returning();
  const worker = startPrReviewWorker();
  try {
    const processed = new Promise<void>((resolve, reject) => {
      worker.once("completed", () => resolve());
      worker.once("failed", (_, err) => reject(err));
    });
    await prReviewRunQueue.add("process-pr-review-run", { runId: run.id });
    await processed;
    const [failed] = await db.select().from(prReviewRuns).where(eq(prReviewRuns.id, run.id));
    expect(failed).toMatchObject({
      state: "failed",
      errorMessage: "AgentCredentialError: " + CODEX_AUTH_MODE_ERROR,
    });
    expect(buildAgentEnvironment).not.toHaveBeenCalled();
  } finally {
    await worker.close();
  }
});
