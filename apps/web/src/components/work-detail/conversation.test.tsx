import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionChat } from "../session-chat";
import { TranscriptView } from "../local/transcript-view";
import { ChatTab } from "./agent-chat-tab";
import { ChatComposer } from "../chat-box";
import { useChatDisplayStore } from "../local/chat-display-store";

vi.mock("@/hooks/use-logs", () => ({ useLogs: () => ({}) }));
vi.mock("@/hooks/use-session-logs", () => ({ useSessionLogs: () => session }));

const timestamp = "2026-01-01T00:00:00Z";
const session = {
  logs: [
    {
      content: "Run tests",
      stream: "stdout",
      timestamp,
      logType: "tool_use",
      metadata: { toolName: "Bash", toolUseId: "abc" },
    },
    { content: "27 passed", stream: "stdout", timestamp, logType: "tool_result" },
    { content: "Release ready", stream: "stdout", timestamp, logType: "text" },
  ],
  userMessages: [{ text: "Check release", timestamp, status: "sent" }],
  status: "thinking",
  model: "test-model",
  connected: true,
  capped: false,
  queuedMessages: [],
  approvals: [],
  canQueue: false,
  clear: vi.fn(),
  interrupt: vi.fn(),
  sendMessage: vi.fn(() => true),
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  useChatDisplayStore.getState().reset();
  session.canQueue = false;
});

it("uses Local's conversation rows and reading width for pod messages and their composer", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { rerender, container } = render(
    <TranscriptView
      entries={[
        {
          seq: 1,
          at: timestamp,
          kind: "text",
          role: "assistant",
          text: "Release ready",
          detail: null,
          toolName: null,
          toolUseId: null,
          isError: false,
        },
      ]}
      live={false}
      runtime="codex"
    />,
  );
  fireEvent.click(screen.getByLabelText("Wider column"));
  const localReply = screen.getByText("Release ready").closest("[data-role=assistant]");
  expect(localReply).toBeVisible();
  rerender(<SessionChat sessionId="pod" runtime="codex" />);
  const podReply = screen.getByText("Release ready").closest("[data-role=assistant]");
  expect(podReply?.outerHTML).toBe(localReply?.outerHTML);
  expect(screen.getByText("Check release").closest("[data-role=user]")).toBeVisible();
  expect(screen.getByText("test-model")).toBeVisible();
  expect(screen.getByTestId("local-transcript")).toBeVisible();
  expect(screen.getByPlaceholderText("Reply to the agent…")).toBeVisible();
  expect(screen.queryByText("27 passed")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Bash/ }));
  expect(screen.getByText("27 passed").closest("[data-role=tool]")).toBeVisible();
  expect(container.querySelector("[data-conversation-column]")).toHaveStyle({ maxWidth: "1024px" });
  expect(container.querySelector("[data-composer-panel]>div")).toHaveStyle({ maxWidth: "1024px" });
});

it("keeps pod interruption independent of a draft and only queues when available", () => {
  const { rerender } = render(<SessionChat sessionId="pod" />);
  fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
  expect(session.interrupt).toHaveBeenCalledTimes(1);
  const input = screen.getByLabelText("Message the agent");
  fireEvent.change(input, { target: { value: "continue" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(session.sendMessage).not.toHaveBeenCalled();
  session.canQueue = true;
  rerender(<SessionChat sessionId="pod" />);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(session.sendMessage).toHaveBeenCalledWith("continue");
  expect(input).toHaveValue("");
  rerender(<SessionChat sessionId="pod" readOnly />);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Interrupt" })).toBeNull();
});

it("still requires a replacement draft when stopping a task with feedback", () => {
  render(<ChatComposer value="" onChange={vi.fn()} onSend={vi.fn()} onInterrupt={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
});

it("keeps agent sender attribution, processing and archived state in the shared inbox", () => {
  render(
    <ChatTab
      agent={{ state: "archived", agentRuntime: "codex", name: "Build bot" }}
      messages={[
        {
          id: "msg",
          senderType: "agent",
          senderName: "Release bot",
          broadcasted: true,
          processedAt: null,
          turnId: null,
          body: "Ship it",
          receivedAt: timestamp,
        },
      ]}
      liveLogs={session}
      draft=""
      setDraft={vi.fn()}
      submitMessage={vi.fn()}
      sending={false}
    />,
  );
  const row = screen.getByText("Ship it").closest("[data-role=assistant]");
  expect(row).toHaveTextContent("agent:Release bot");
  expect(row).toHaveTextContent("broadcast");
  expect(row).toHaveTextContent("Pending");
  expect(screen.getByPlaceholderText("Message Build bot…")).toBeDisabled();
});
