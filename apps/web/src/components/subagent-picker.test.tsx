import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SessionSubagent } from "@optio/shared";
import { SubagentPicker } from "./subagent-picker";
import { SubagentRailGroup, useSubagentDirectory } from "./subagent-navigation";

afterEach(cleanup);

const first: SessionSubagent = {
  id: "reader",
  name: "Read docs",
  parentId: null,
  runtime: "codex",
  status: "completed",
  entryCount: 2,
  toolCalls: 1,
  startedAt: null,
  lastActivityAt: null,
  usage: null,
};
const second: SessionSubagent = {
  ...first,
  id: "reviewer",
  name: "Review docs",
  parentId: first.id,
  status: "running",
  toolCalls: 2,
  usage: {
    inputTokens: 600,
    outputTokens: 100,
    cacheReadTokens: 400,
    cacheWriteTokens: 100,
    turns: 1,
    model: "gpt-6.2-sol",
    costUsd: null,
    updatedAt: "2026-12-13T16:00:00Z",
  },
};

function mount() {
  const props = { current: first, onSelect: vi.fn(), onClose: vi.fn() };
  const picker = (agents: SessionSubagent[]) => <SubagentPicker {...props} agents={agents} />;
  const { rerender } = render(picker([first, second]));
  const trigger = screen.getByRole("combobox", { name: "Subagent session" });
  return { ...props, trigger, refresh: (agents: SessionSubagent[]) => rerender(picker(agents)) };
}

it("shows recorded details and picks a child or returns to the main session", () => {
  const { trigger, onSelect, onClose } = mount();
  fireEvent.click(trigger);
  expect(screen.getByRole("option", { selected: true }).textContent).not.toContain("tokens");
  const row = screen.getByRole("option", { name: /Review docs/ });
  const details = ["Running", "gpt-6.2-sol", "2 tool calls", "1.2k tokens", "From Read docs"];
  for (const detail of details) expect(row.textContent).toContain(detail);
  fireEvent.click(row);
  expect(onSelect).toHaveBeenCalledWith(second.id);
  expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "Main session" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps the keyboard highlight attached to the same child during a live update", () => {
  const { trigger, onSelect, refresh } = mount();
  fireEvent.click(trigger);
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  refresh([first, { ...first, id: "another" }, second]);
  expect(onSelect).not.toHaveBeenCalled();
  expect(trigger.getAttribute("aria-activedescendant")).toBe(
    screen.getByRole("option", { name: /Review docs/ }).id,
  );
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(onSelect).toHaveBeenCalledWith(second.id);
});

it("supports typeahead and outside dismissal without changing the transcript", () => {
  const { trigger, onSelect, refresh } = mount();
  for (const key of "rev") fireEvent.keyDown(trigger, { key });
  expect(trigger.getAttribute("aria-activedescendant")).toBe(
    screen.getByRole("option", { name: /Review docs/ }).id,
  );
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(onSelect).not.toHaveBeenCalled();
  refresh([first]);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByRole("heading").textContent).toContain(first.name);
});

it("updates the recorded span and estimate without inventing missing prices", () => {
  const { trigger, refresh } = mount();
  fireEvent.click(trigger);
  expect(screen.queryByTitle("Estimated cost")).toBeNull();
  const timed = {
    ...second,
    startedAt: "2026-12-13T15:58:30Z",
    lastActivityAt: "2026-12-13T16:00:00Z",
  };
  refresh([first, { ...timed, usage: { ...second.usage!, costUsd: 0.48 } }]);
  expect(screen.getByRole("option", { name: /Review docs/ }).textContent).toContain("1m 30s");
  expect(screen.getByTitle("Estimated cost").textContent).toBe("~$0.48");
  refresh([first, { ...timed, usage: { ...second.usage!, costUsd: 0.002 } }]);
  expect(screen.getByTitle("Estimated cost").textContent).toBe("<$0.01");
});

it("shows status, calls and per-agent cost in the expanded sidebar", () => {
  useSubagentDirectory.setState({
    sources: { demo: [first, { ...second, usage: { ...second.usage!, costUsd: 0.73 } }] },
  });
  try {
    render(<SubagentRailGroup owner="demo" href="/work/demo" active={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Subagents 2" }));
    const child = screen.getByRole("link", { name: /Review docs/ });
    expect(child.textContent).toContain("Running");
    expect(child.textContent).toContain("2 tool calls");
    expect(child.textContent).toContain("~$0.73");
    expect(child.getAttribute("href")).toBe("/work/demo?subagents=reviewer&childOf=demo");
  } finally {
    cleanup();
    useSubagentDirectory.setState({ sources: {} });
  }
});
