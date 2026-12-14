import { beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({
  session: vi.fn(),
  terminal: vi.fn(),
  pod: vi.fn(),
  status: vi.fn(),
  turn: vi.fn(),
  online: vi.fn(),
}));
vi.mock("./interactive-session-service.js", () => ({ getSession: mock.session }));
vi.mock("./local-terminal-service.js", () => ({ getTerminal: mock.terminal }));
vi.mock("./local-relay.js", () => ({ isHostOnline: mock.online }));
vi.mock("./agent-pod-pool.js", () => ({ getPod: mock.pod, podHandle: (p: unknown) => p }));
vi.mock("./container-service.js", () => ({ getRuntime: () => ({ status: mock.status }) }));
vi.mock("./session-turn-service.js", () => ({ latestSessionTurn: mock.turn }));
import { sessionRecovery } from "./session-recovery-service.js";
beforeEach(() => {
  vi.resetAllMocks();
  mock.session.mockResolvedValue({
    state: "active",
    podId: "p",
    createdAt: new Date("2026-10-06T12:00:00Z"),
  });
  mock.pod.mockResolvedValue({ podName: "p", isolationKey: "isolated", managedBy: "statefulset" });
  mock.status.mockResolvedValue({ state: "running" });
});
it("reports process loss after a pod restart even when the replacement is running", async () => {
  mock.status.mockResolvedValue({
    state: "running",
    startedAt: new Date("2026-10-06T12:01:00Z"),
  });
  expect(await sessionRecovery("pod", "s")).toMatchObject({
    state: "resumable",
    automaticReplay: false,
    message: expect.stringContaining("previous processes stopped"),
  });
  mock.pod.mockResolvedValue({ podName: "p", isolationKey: "isolated", managedBy: "bare" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "lost" });
  mock.status.mockResolvedValue({
    state: "running",
    startedAt: new Date("2026-10-06T11:59:00Z"),
  });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "live" });
});
it("distinguishes transient status loss, recoverable storage and an interrupted turn", async () => {
  mock.status.mockRejectedValueOnce(new Error("Kubernetes temporarily unavailable"));
  expect(await sessionRecovery("pod", "s")).toMatchObject({
    state: "reconnecting",
    automaticReplay: false,
  });
  mock.status.mockResolvedValueOnce({ state: "pending" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "reconnecting" });
  mock.turn.mockResolvedValueOnce({ state: "interrupted" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "resumable" });
});
it("reports a lost ephemeral pod and retains ended history", async () => {
  mock.pod.mockResolvedValue({ podName: "p", isolationKey: "isolated", managedBy: "bare" });
  mock.status.mockResolvedValue({ state: "failed" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({
    state: "lost",
    automaticReplay: false,
  });
  mock.session.mockResolvedValue({ state: "ended" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "ended" });
});
it("waits for an offline Local daemon and offers conversation resume after process exit", async () => {
  mock.terminal.mockResolvedValue({ state: "running", hostId: "h" });
  mock.online.mockReturnValue(false);
  expect(await sessionRecovery("local", "s")).toMatchObject({ state: "reconnecting" });
  mock.terminal.mockResolvedValue({ state: "exited", agentSessionId: "conversation" });
  expect(await sessionRecovery("local", "s")).toMatchObject({
    state: "resumable",
    automaticReplay: false,
  });
});
it("treats an agent session without a pod as ready, since the pod starts with the next message", async () => {
  mock.session.mockResolvedValue({ state: "active", podId: null, agentRuntime: "claude-code" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({
    state: "live",
    automaticReplay: false,
  });
  mock.session.mockResolvedValue({ state: "active", podId: "gone", agentRuntime: "claude-code" });
  mock.pod.mockResolvedValue(null);
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "live" });
  mock.turn.mockResolvedValue({ state: "running" });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "lost" });
  mock.turn.mockResolvedValue(null);
  mock.session.mockResolvedValue({ state: "active", podId: null });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "lost" });
});
it("does not report an agent session as lost because its pod started after the session", async () => {
  mock.session.mockResolvedValue({
    state: "active",
    podId: "p",
    agentRuntime: "claude-code",
    createdAt: new Date("2026-10-06T12:00:00Z"),
  });
  mock.pod.mockResolvedValue({ podName: "p", isolationKey: "isolated", managedBy: "bare" });
  mock.status.mockResolvedValue({ state: "running", startedAt: new Date("2026-10-06T12:01:00Z") });
  mock.turn.mockResolvedValue({ state: "succeeded", startedAt: new Date("2026-10-06T12:01:30Z") });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "live" });
  mock.turn.mockResolvedValue({ state: "running", startedAt: new Date("2026-10-06T12:01:30Z") });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "live" });
  mock.status.mockResolvedValue({ state: "running", startedAt: new Date("2026-10-06T12:02:00Z") });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "lost" });
});

it("distinguishes first provisioning from a lost repository checkout", async () => {
  const createdAt = new Date("2026-10-06T12:00:00Z");
  const session = {
    state: "active",
    agentRuntime: "codex",
    repoUrl: "https://github.com/example/repo",
    createdAt,
  };
  mock.session.mockResolvedValue({ ...session, podId: null });
  mock.turn.mockResolvedValue({ state: "running", startedAt: createdAt });
  expect(await sessionRecovery("pod", "s")).toMatchObject({
    state: "reconnecting",
    message: expect.stringContaining("Provisioning"),
  });
  mock.session.mockResolvedValue({ ...session, podId: "p" });
  mock.pod.mockResolvedValue({
    podName: "p",
    isolationKey: "isolated",
    createdAt: new Date("2026-10-06T12:00:02Z"),
    updatedAt: new Date("2026-10-06T12:00:20Z"),
  });
  mock.status.mockResolvedValue({ state: "running", startedAt: new Date("2026-10-06T12:00:18Z") });
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "live" });
  mock.pod.mockResolvedValue(null);
  expect(await sessionRecovery("pod", "s")).toMatchObject({ state: "lost" });
});
