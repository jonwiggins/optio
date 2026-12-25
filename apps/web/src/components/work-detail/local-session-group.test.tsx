import { Profiler } from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LocalSessionGroup } from "./local-session-group";
import { useWorkSession } from "./session-context";

const state = vi.hoisted(() => ({
  path: "",
  params: new URLSearchParams(),
  push: vi.fn(),
  get: vi.fn(),
  terminals: [] as { id: string; taskId?: string; workflowRunId?: string }[],
}));
vi.mock("next/navigation", () => ({
  usePathname: () => state.path,
  useSearchParams: () => state.params,
  useRouter: () => ({ push: state.push }),
}));
vi.mock("@/lib/api-client", () => ({ api: { getLocalTerminal: state.get } }));
vi.mock("@/components/local/local-feed", () => ({
  useLocalFeed: () => ({ terminals: state.terminals, hosts: [] }),
}));
vi.mock("@/components/local/local-work-pane", () => ({
  LocalWorkPane: ({ terminalId }: { terminalId: string }) => <span>Split {terminalId}</span>,
}));
const old = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const current = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const extra = "cccccccc-cccc-cccc-cccc-cccccccccccc";
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.clearAllMocks();
});
describe.each(["taskId", "workflowRunId"] as const)("Local %s", (parent) => {
  function show(attempt: string | null, valid = true, onRender: () => void = vi.fn()) {
    state.path = parent === "taskId" ? "/work/run" : "/jobs/job/runs/run";
    state.params = new URLSearchParams({ split: extra, layout: "rows" });
    if (attempt) state.params.set("session", attempt);
    state.terminals = [
      { id: old, [parent]: "run" },
      { id: current, [parent]: "run" },
    ];
    state.get.mockResolvedValue({ terminal: { [parent]: valid ? "run" : "other" } });
    return render(
      <Profiler id="local" onRender={onRender}>
        <LocalSessionGroup parent={parent} id="run" current={current}>
          {(pane, picker) => (
            <>
              {picker}
              <p>Primary {pane?.terminalId}</p>
            </>
          )}
        </LocalSessionGroup>
      </Profiler>,
    );
  }
  it("opens the latest attempt and preserves the panes when selecting another", () => {
    show(null);
    expect(screen.getByText("Primary " + current)).toBeVisible();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: old } });
    expect(state.push).toHaveBeenCalledWith(
      state.path + "?session=" + old + "&split=" + extra + "&layout=rows",
    );
  });
  it("validates a pinned attempt and marks it active in the session rail", async () => {
    const activeAtCommit: (string | null)[] = [];
    show(old, true, () => {
      if (document.body.textContent?.includes("Primary " + old)) {
        activeAtCommit.push(useWorkSession.getState().terminalId);
      }
    });
    expect(await screen.findByText("Primary " + old)).toBeVisible();
    expect(screen.getByText("Split " + extra)).toBeVisible();
    expect(useWorkSession.getState().terminalId).toEqual(old);
    expect(activeAtCommit[0]).toBe(old);
  });
  it("refuses a foreign attempt and recovers to the current session", async () => {
    show(old, false);
    fireEvent.click(await screen.findByText("Open current session"));
    expect(screen.queryByText(/Primary/)).toBeNull();
    expect(state.push).toHaveBeenCalledWith(state.path + "?split=" + extra + "&layout=rows");
  });
});
