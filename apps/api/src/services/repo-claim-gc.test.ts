import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../db/schema.js", () => ({
  repoSharedDirectories: {
    id: "repo_shared_directories.id",
    repoId: "repo_shared_directories.repo_id",
  },
  repos: { id: "repos.id", repoUrl: "repos.repo_url" },
  agentPods: {
    id: "agent_pods.id",
    isolationKey: "agent_pods.isolation_key",
    statefulSetName: "agent_pods.stateful_set_name",
  },
  tasks: {
    id: "repo_tasks.id",
    repoUrl: "repo_tasks.repo_url",
    worktreeState: "repo_tasks.worktree_state",
  },
}));

vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
  and: vi.fn(),
  inArray: vi.fn(),
}));

const mockExecFile = vi.hoisted(
  () => vi.fn<(cmd: string, args: string[]) => Promise<{ stdout: string }>>(),
);

vi.mock("node:child_process", () => ({
  execFile: vi.fn((cmd: string, args: string[], cb: (err: unknown, ...out: string[]) => void) => {
    mockExecFile(cmd, args)
      .then((res: { stdout: string }) => cb(null, res.stdout, ""))
      .catch((err: unknown) => cb(err));
  }),
}));

vi.mock("node:util", () => ({
  promisify:
    (fn: (cmd: string, args: string[], cb: (err: unknown, ...out: string[]) => void) => void) =>
    (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        fn(
          args[0] as string,
          args[1] as string[],
          (err: unknown, ...out: string[]) =>
            err ? reject(err) : resolve({ stdout: out[0] ?? "", stderr: out[1] ?? "" }),
        );
      }),
}));

import { db } from "../db/client.js";
import { cleanupStaleRepoClaims, ensureCachePvcForPod } from "./shared-directory-service.js";

const HOUR = 60 * 60 * 1000;

const pvc = (name: string, createdHoursAgo: number, labels: Record<string, string>) => ({
  metadata: {
    name,
    creationTimestamp: new Date(Date.now() - createdHoursAgo * HOUR).toISOString(),
    labels,
  },
});

/** Points db.select at the result each query should see, by its column shape. */
const mockDbSelect = (results: {
  byKey?: Array<{ key: string | null }>;
  bySts?: Array<{ sts: string | null }>;
  preserved?: Array<{ url: string | null }>;
}) => {
  (db.select as ReturnType<typeof vi.fn>).mockImplementation((columns: Record<string, unknown>) => ({
    from: () => ({
      where: () => {
        if ("key" in columns) return Promise.resolve(results.byKey ?? []);
        if ("sts" in columns) return Promise.resolve(results.bySts ?? []);
        return Promise.resolve(results.preserved ?? []);
      },
    }),
  }));
};

describe("cleanupStaleRepoClaims", () => {
  const ORIGINAL_RUNTIME = process.env.OPTIO_RUNTIME;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OPTIO_RUNTIME = "kubernetes";
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ items: [] }) });
  });

  afterEach(() => {
    if (ORIGINAL_RUNTIME === undefined) delete process.env.OPTIO_RUNTIME;
    else process.env.OPTIO_RUNTIME = ORIGINAL_RUNTIME;
  });

  it("does nothing outside the kubernetes runtime", async () => {
    process.env.OPTIO_RUNTIME = "docker";
    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("deletes an old labeled claim whose key has no pod and lists the name in the kubectl delete", async () => {
    const claim = pvc("optio-home-aaaaaaaaaaaaaaaaaaaaaaaa", 100, {
      "managed-by": "optio",
      "optio.type": "home-pvc",
      "optio.isolation": "k1",
      "optio.repo-url": "github.com_acme_widget",
    });
    mockExecFile.mockImplementation(async (cmd, args) => {
      if (args.includes("-o") && args.includes("json"))
        return { stdout: JSON.stringify({ items: [claim] }) };
      return { stdout: "" };
    });
    mockDbSelect({});

    await expect(cleanupStaleRepoClaims()).resolves.toBe(1);
    const del = mockExecFile.mock.calls.find(([, args]) => (args as string[])[0] === "delete");
    expect(del).toBeDefined();
    expect(del![1] as string[]).toContain("optio-home-aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(del![1] as string[]).toContain("--ignore-not-found");
  });

  it("keeps a claim whose isolation key still has a pod row", async () => {
    const claim = pvc("optio-home-aaaaaaaaaaaaaaaaaaaaaaaa", 100, {
      "managed-by": "optio",
      "optio.isolation": "k1",
      "optio.repo-url": "github.com_acme_widget",
    });
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ items: [claim] }) });
    mockDbSelect({ byKey: [{ key: "k1" }] });

    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
    expect(mockExecFile.mock.calls.some(([, args]) => (args as string[])[0] === "delete")).toBe(
      false,
    );
  });

  it("keeps a claim younger than the retention window", async () => {
    const claim = pvc("optio-home-aaaaaaaaaaaaaaaaaaaaaaaa", 2, {
      "managed-by": "optio",
      "optio.isolation": "k1",
      "optio.repo-url": "github.com_acme_widget",
    });
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ items: [claim] }) });

    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("keeps a repo's claims while the repo has a preserved worktree", async () => {
    const claim = pvc("optio-home-aaaaaaaaaaaaaaaaaaaaaaaa", 100, {
      "managed-by": "optio",
      "optio.isolation": "k1",
      "optio.repo-url": "github.com_acme_widget",
    });
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ items: [claim] }) });
    mockDbSelect({ preserved: [{ url: "github.com/acme/widget" }] });

    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
  });

  it("leaves claims without the attribution labels alone", async () => {
    const legacy = pvc("optio-home-legacy-slug-name", 1000, {
      "managed-by": "optio",
      "optio.type": "home-pvc",
    });
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ items: [legacy] }) });

    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("keeps a StatefulSet claim whose set still has a pod row", async () => {
    const claim = pvc("home-optio-repo-bbbbbbbbbbbbbbbbbbbbbbbb-0", 100, {
      "managed-by": "optio",
      "optio.type": "workspace-pvc",
      "optio.isolation": "k2",
      "optio.repo-url": "github.com_acme_widget",
    });
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ items: [claim] }) });
    mockDbSelect({ bySts: [{ sts: "optio-repo-bbbbbbbbbbbbbbbbbbbbbbbb" }] });

    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
  });

  it("returns 0 when the cluster query fails", async () => {
    mockExecFile.mockRejectedValue(new Error("cluster down"));
    await expect(cleanupStaleRepoClaims()).resolves.toBe(0);
  });
});

describe("cache PVC attribution labels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OPTIO_RUNTIME = "kubernetes";
    mockExecFile.mockRejectedValue({ code: "NotFound" });
  });

  it("labels a cache PVC with its isolation key and repo", async () => {
    const key = "c" + "1".repeat(31);
    const dirs = [
      {
        id: "sd-1",
        repoId: "r-1",
        name: "npm-cache",
        mountLocation: "home",
        mountSubPath: ".npm",
        sizeGi: 5,
      },
    ] as never[];
    await ensureCachePvcForPod("github.com/acme/widget", 0, dirs, key);

    const bash = mockExecFile.mock.calls.find(([cmd]) => cmd === "bash");
    expect(bash).toBeDefined();
    const manifest = (bash![1] as string[]).join(" ");
    expect(manifest).toContain(`optio.isolation: ${key}`);
    expect(manifest).toContain("optio.repo-url: github.com_acme_widget");
  });

  it("creates a legacy cache PVC without an isolation label when no key is given", async () => {
    const dirs = [
      {
        id: "sd-1",
        repoId: "r-1",
        name: "npm-cache",
        mountLocation: "home",
        mountSubPath: ".npm",
        sizeGi: 5,
      },
    ] as never[];
    await ensureCachePvcForPod("github.com/acme/widget", 0, dirs);

    const bash = mockExecFile.mock.calls.find(([cmd]) => cmd === "bash");
    expect(bash).toBeDefined();
    const manifest = (bash![1] as string[]).join(" ");
    expect(manifest).not.toContain("optio.isolation");
    expect(manifest).toContain("optio.type: cache-pvc");
  });
});
