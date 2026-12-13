/**
 * Browser-only examples for the product tour. Don't queue work, contact a git
 * provider, or write any of these simulated runs back to the playback lab.
 */
import { comparePrInboxItems, derivePrStatus } from "../../packages/shared/dist/index.js";

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const repo = {
  id: "11111111-1111-4111-8111-111111111111",
  fullName: "example/storefront",
  repoUrl: "https://github.com/example/storefront",
};
const checks = [
  ["Payment retries", "failure"],
  ["Safari checkout", "in_progress"],
  ["Preview deployment", "queued"],
  ["Type check", "success"],
  ["Unit tests", "success"],
  ["Accessibility", "success"],
].map(([name, status], i) => ({
  name,
  status,
  url: `${repo.repoUrl}/actions/runs/81/job/${70 + i}`,
}));

function inbox() {
  const viewer = { handles: ["maya"], source: "sign-in", suggestedHandle: null };
  const reviewed = { author: "leo", state: "approved", submittedAt: ago(20) };
  function item(number, title, fields = {}, agent = null) {
    const facts = {
      number,
      title,
      repoFullName: repo.fullName,
      url: `${repo.repoUrl}/pull/${number}`,
      headBranch: title.toLowerCase().replaceAll(" ", "-"),
      baseBranch: "main",
      headSha: "eb54a722",
      author: "maya",
      platform: "github",
      isFork: false,
      draft: false,
      mergeState: "clean",
      checks: "passing",
      failingChecks: [],
      reviewDecision: "review_required",
      reviews: [],
      requestedReviewers: ["leo"],
      requestedTeams: [],
      assignees: [],
      threads: [],
      comments: [],
      bodyMentions: [],
      createdAt: ago(155),
      updatedAt: ago(12),
      lastPushAt: ago(48),
      ...fields,
    };
    return {
      facts,
      repo,
      agent,
      optioReview: null,
      status: derivePrStatus(facts, viewer, { agent }),
    };
  }
  const items = [
    item(218, "Prevent duplicate orders", { checks: "failing", failingChecks: [checks[0].name] }),
    item(217, "Show pickup times at checkout", { author: "leo", requestedReviewers: ["maya"] }),
    item(215, "Compress product thumbnails", { reviewDecision: "approved", reviews: [reviewed] }),
    item(213, "Preserve discounts on return visits", {
      author: "elena",
      requestedReviewers: ["maya"],
    }),
    item(211, "Build a faster product search", { checks: "pending" }),
    item(
      208,
      "Add stock alerts to product pages",
      { author: "optio-agent[bot]", checks: "pending" },
      {
        taskId: "22222222-2222-4222-8222-222222222222",
        title: "Add stock alerts to product pages",
        state: "running",
        startedByViewer: true,
      },
    ),
  ];
  return { viewer, items: items.sort(comparePrInboxItems), errors: [], fetchedAt: ago(0) };
}

export async function installQueueFixtures(page) {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: inbox() }));
  await page.route("**/api/pull-requests/checks?*", (route) =>
    route.fulfill({ json: { headSha: "eb54a722", partial: false, checks } }),
  );
  await page.route("**/api/auth/usage*", (route) =>
    route.fulfill({
      json: {
        usage: {
          available: true,
          fiveHour: { utilization: 48, resetsAt: ago(-85) },
          sevenDay: { utilization: 63, resetsAt: ago(-3010) },
        },
      },
    }),
  );
  const searchPr = `${repo.repoUrl}/pull/211`;
  const checkoutTicket = "https://linear.app/example/issue/WEB-94";
  await page.route("**/api/work-links/status?*", (route) =>
    route.fulfill({
      json: {
        statuses: [
          { url: searchPr, state: "open", checks: "pending", review: "none" },
          { url: checkoutTicket, state: "in_progress" },
        ],
      },
    }),
  );
  await page.route("**/api/work", async (route) => {
    const response = await route.fetch();
    const feed = await response.json();
    const openSession = (who) =>
      feed.rows.find(
        (row) => row.source === "local-terminal" && row.status !== "done" && row.who === who,
      );
    openSession("codex").links = [
      { url: searchPr, kind: "pr", provider: "github", label: "storefront#211" },
    ];
    openSession("claude-code").links = [
      { url: checkoutTicket, kind: "issue", provider: "linear", label: "WEB-94" },
    ];
    const reviewer = feed.rows.find((row) => row.name === "Release reviewer");
    Object.assign(reviewer, { status: "running", statusLabel: "running", lastActivity: ago(4) });
    const runs = [
      ["running", "Add stock alerts to product pages", "copilot", "github"],
      ["queued", "Audit focus order on mobile", "gemini", "linear"],
      ["queued", "Update the payments SDK", "cursor", "schedule"],
      ["queued", "Check the preview rollout", "opencode", "webhook"],
    ];
    for (const [i, [status, name, who, type]] of runs.entries()) {
      const id = crypto.randomUUID();
      feed.rows.push({
        id,
        name,
        status,
        who,
        source: "repo-task",
        key: `task-${id}`,
        href: `/tasks/${id}`,
        when: "on a trigger",
        where: { target: "pod", detail: repo.fullName },
        then: "until-merged",
        statusLabel: status,
        note: null,
        prUrl: null,
        recurring: false,
        spawned: true,
        editHref: null,
        lastActivity: ago(i + 2),
        triggers: [{ type }],
      });
    }
    await route.fulfill({ json: feed });
  });
}
