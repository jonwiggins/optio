import { afterEach, it, expect, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { formatSession, SessionExport } from "./session-export";
import { TranscriptView } from "../local/transcript-view";
import { LogViewer } from "../log-viewer";
import { useChatDisplayStore } from "../local/chat-display-store";
import { ChatComposer } from "../chat-box";
import { WorkSwitcher } from "./work-switcher";
import { RunPanes } from "./run-panes";

vi.mock("@/hooks/use-logs", () => ({ useLogs: () => ({}) }));
vi.mock("@/hooks/use-current-user", () => ({ useCurrentUser: () => ({ canMutate: false }) }));
vi.mock("@/hooks/use-work-feed", () => ({
  useWorkFeed: () => ({
    rows: [
      {
        key: "1",
        name: "Ship",
        where: { target: "pod" },
        who: "codex",
        then: "until-merged",
        href: "/tasks/t",
      },
      {
        key: "2",
        name: "Compile",
        where: { target: "machine" },
        who: "terminal",
        then: "exits",
        href: "/jobs/j/runs/r",
      },
    ],
  }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useChatDisplayStore.getState().reset();
});

it("switches across work types and keeps creation hidden for viewers", () => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
  };
  render(<WorkSwitcher />);
  fireEvent.click(screen.getByTitle("Switch work"));
  expect(screen.getByText("Ship").closest("a")).toHaveAttribute("href", "/work/t");
  expect(screen.queryByText("New work")).toBeNull();
  fireEvent.change(screen.getByLabelText("Search work"), { target: { value: "MACHINE" } });
  expect(screen.queryByText("Ship")).toBeNull();
  expect(screen.getByText("Compile").closest("a")).toHaveAttribute("href", "/jobs/j/runs/r");
});

it("keeps server exports for tasks and preserves multiline output for loaded sessions", () => {
  const serverExport = vi.fn();
  const entries = vi.fn(() => [{ time: null, label: "assistant", text: "one\ntwo" }]);
  render(<SessionExport serverExport={serverExport} entries={entries} />);
  fireEvent.click(screen.getByTitle("Export logs"));
  fireEvent.click(screen.getByText("Export as Markdown"));
  expect(serverExport).toHaveBeenCalledWith("markdown");
  expect(entries).not.toHaveBeenCalled();
  expect(JSON.parse(formatSession(entries(), "json"))).toEqual(entries());
  expect(formatSession(entries(), "plaintext")).toBe("assistant one\ntwo");
  expect(formatSession(entries(), "markdown")).toBe("### assistant\n\none\ntwo");
});

it("searches folded local steps and carries display choices into pod logs", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { rerender } = render(
    <TranscriptView
      runtime="codex"
      live={false}
      entries={[
        {
          seq: 1,
          kind: "tool_use",
          role: "assistant",
          text: "Open",
          detail: "hidden-file.ts",
          isError: false,
          toolName: "Read",
          toolUseId: "t",
          at: null,
        },
      ]}
    />,
  );
  fireEvent.click(screen.getByLabelText("Larger text"));
  fireEvent.click(screen.getByLabelText("Wider column"));
  fireEvent.click(screen.getByTitle("Search conversation"));
  fireEvent.change(screen.getByLabelText("Find in conversation"), { target: { value: "HIDDEN" } });
  expect(screen.getByText("hidden-file.ts")).toBeVisible();
  rerender(
    <LogViewer
      externalLogs={{
        logs: [{ content: "Pod reply", stream: "stdout", timestamp: "2026-01-01T00:00:00Z" }],
        clear: vi.fn(),
        connected: false,
        capped: false,
      }}
    />,
  );
  expect(screen.getByText("Pod reply").closest(".mx-auto")).toHaveStyle({
    fontSize: "14px",
    maxWidth: "1024px",
  });
  expect(screen.getByTitle("Export loaded entries")).toBeVisible();
});

it("shares send shortcuts without submitting a newline or an IME composition", () => {
  const send = vi.fn();
  render(<ChatComposer value="draft" onSend={send} onChange={vi.fn()} />);
  const field = screen.getByRole("textbox");
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  expect(send).toHaveBeenCalledTimes(2);
});

it("keeps the session draft mounted while inspecting run details on a phone", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private notify: (entries: { contentRect: { width: number } }[]) => void) {}
      observe() {
        this.notify([{ contentRect: { width: 360 } }]);
      }
      disconnect() {}
    },
  );
  render(<RunPanes session={<textarea aria-label="Draft" />} details={<div>Pipeline</div>} />);
  const draft = screen.getByLabelText("Draft");
  fireEvent.change(draft, { target: { value: "work in progress" } });
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(screen.getByText("Pipeline").closest("section")).toHaveAttribute("aria-hidden", "false");
  fireEvent.click(screen.getByRole("button", { name: "Session" }));
  expect(screen.getByLabelText("Draft")).toHaveValue("work in progress");
});
