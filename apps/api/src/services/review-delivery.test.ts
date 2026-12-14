import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRepoUrl } from "@optio/shared";
import { GitHubPlatform } from "./git-platform/github.js";
import { beginReviewProof, reviewDelivered } from "./review-delivery.js";

const resolver = vi.hoisted(() => vi.fn());
vi.mock("./git-token-service.js", () => ({ getGitPlatformForRepo: resolver }));
const task = {
  repoUrl: "https://github.com/acme/widgets",
  metadata: { reviewPrUrl: "https://github.com/acme/widgets/pull/42" },
  ownerUserId: "owner",
  workspaceId: "team",
};
const pr = {
  html_url: "https://github.com/Acme/Widgets/pull/42",
  number: 42,
  state: "open",
  head: { sha: "current" },
  base: { ref: "main" },
};
const request = vi.fn();
function json(body: unknown) {
  return new Response(JSON.stringify(body));
}
beforeEach(() => {
  vi.stubGlobal("fetch", request);
  resolver.mockResolvedValue({
    ri: parseRepoUrl(task.repoUrl),
    platform: new GitHubPlatform("fixture"),
    token: "fixture",
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function start() {
  request.mockResolvedValueOnce(json(pr)).mockResolvedValueOnce(json({ id: 17 }));
  const env = { OPTIO_PROMPT: "Review PR 42." };
  const proof = await beginReviewProof(task, env);
  expect(proof).toBeTruthy();
  expect(resolver).toHaveBeenCalledWith(task.repoUrl, {
    workspaceId: "team",
    userId: "owner",
    server: false,
  });
  const marker = env.OPTIO_PROMPT.split("\n").at(-1)!;
  expect(marker).toMatch(/^<!-- optio-review:/);
  expect(JSON.stringify(proof)).not.toContain("fixture");
  expect(JSON.stringify(proof)).not.toContain(marker);
  return {
    proof,
    review: {
      user: { id: 17, login: "agent" },
      state: "COMMENTED",
      body: `Review summary\n${marker}`,
      commit_id: "current",
    },
  };
}

describe("checking delivery of a generated GitHub review", () => {
  it.each(["COMMENTED", "APPROVED", "CHANGES_REQUESTED"])(
    "accepts a posted %s from this run after reattachment",
    async (state) => {
      const { proof, review } = await start();
      request.mockResolvedValueOnce(json([{ ...review, state }])).mockResolvedValueOnce(json(pr));
      expect(await reviewDelivered(task, JSON.parse(JSON.stringify(proof)))).toBe(true);
    },
  );
  it.each([
    { user: { id: 18, login: "agent" } },
    { commit_id: "earlier" },
    { state: "DISMISSED" },
    { body: "no marker" },
  ])("rejects mismatched evidence %j", async (change) => {
    const { proof, review } = await start();
    request.mockResolvedValueOnce(json([{ ...review, ...change }])).mockResolvedValueOnce(json(pr));
    expect(await reviewDelivered(task, proof)).toBe(false);
  });
  it("rejects an earlier run by the same actor on the same commit", async () => {
    const { review } = await start();
    const { proof } = await start();
    request.mockResolvedValueOnce(json([review])).mockResolvedValueOnce(json(pr));
    expect(await reviewDelivered(task, proof)).toBe(false);
  });
  it("does not carry a posting over to a new head", async () => {
    const { proof, review } = await start();
    request
      .mockResolvedValueOnce(json([review]))
      .mockResolvedValueOnce(json({ ...pr, head: { sha: "new" } }));
    expect(await reviewDelivered(task, proof)).toBe(false);
  });
  it("confirms a mixed-case target and rejects delivery after a repository transfer", async () => {
    const { proof, review } = await start();
    request
      .mockResolvedValueOnce(json([review]))
      .mockResolvedValueOnce(json({ ...pr, html_url: "https://github.com/other/widgets/pull/42" }));
    expect(await reviewDelivered(task, proof)).toBe(false);
    request.mockResolvedValueOnce(json({ ...pr, base: { repo: { full_name: "other/widgets" } } }));
    expect(await beginReviewProof(task, { OPTIO_PROMPT: "Review" })).toBeNull();
  });
  it("leaves identity failures unconfirmed", async () => {
    request
      .mockResolvedValueOnce(json(pr))
      .mockResolvedValueOnce(new Response("", { status: 403 }));
    const env = { OPTIO_PROMPT: "Review PR 42." };
    expect(await beginReviewProof(task, env)).toBeNull();
    expect(env.OPTIO_PROMPT).toBe("Review PR 42.");
  });
});
