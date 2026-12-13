import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { promptSkills, type KeywordContext } from "@optio/shared";
import { PromptEditor } from "./prompt-editor";

afterEach(cleanup);

const claudeJob: KeywordContext = {
  harness: "claude-code",
  delivery: "start",
  skills: [{ name: "deploy", on: true }],
};

function Harness({ initial, context }: { initial: string; context: KeywordContext }) {
  const [value, setValue] = useState(initial);
  return <PromptEditor ariaLabel="Prompt" value={value} onChange={setValue} context={context} />;
}

const list = () => screen.getByRole("list", { name: "Keywords in this prompt" });

describe("PromptEditor", () => {
  it("highlights the keywords the harness acts on and describes them", () => {
    render(<Harness initial="/goal npm test passes, ultrathink" context={claudeJob} />);
    const marks = screen.getByTestId("prompt-highlights").querySelectorAll("mark");
    expect([...marks].map((m) => [m.textContent, m.dataset.severity])).toEqual([
      ["/goal", "active"],
      ["ultrathink", "active"],
    ]);
    expect(screen.getByRole("textbox", { name: "Prompt" })).toHaveAttribute(
      "aria-describedby",
      list().id,
    );
    expect(within(list()).getByText(/keeps taking turns/)).toBeInTheDocument();
  });

  it("warns when the keyword belongs to another harness", () => {
    render(<Harness initial="/goal ship it" context={{ ...claudeJob, harness: "codex" }} />);
    const item = within(list()).getByRole("listitem");
    expect(item).toHaveAttribute("data-severity", "warning");
    expect(item).toHaveTextContent(/Codex runs \/goal only when it is typed/);
  });

  it("offers an editable Codex goal request without rewriting a saved prompt on load", () => {
    render(
      <Harness
        initial="/goal green tests"
        context={{ ...claudeJob, harness: "codex", delivery: null }}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Prompt" });
    expect(box).toHaveValue("/goal green tests");
    fireEvent.click(screen.getByRole("button", { name: "Request goal" }));
    expect(box).toHaveValue(
      "Use the create_goal tool to set and pursue the following objective.\ngreen tests",
    );
    expect(within(list()).getByRole("button")).toHaveAttribute(
      "title",
      expect.stringMatching(/model must call the tool/),
    );
  });

  it("warns when a skill isn't enabled for the work", () => {
    render(
      <Harness
        initial="/triage the queue"
        context={{ ...claudeJob, skills: [{ name: "triage", on: false }] }}
      />,
    );
    expect(within(list()).getByRole("listitem")).toHaveTextContent(/triage is off for this work/);
  });

  it("warns about a normalized Codex collision until the user disables one skill", () => {
    const env = {
      skills: ["deploy", "deploy "].map((name, index) => ({
        id: String(index),
        name,
        scope: "workspace",
        default: true,
      })),
      connections: [],
      catalog: [],
      mcpServers: [],
      repo: null,
    };
    const editor = (remove: string[]) => (
      <Harness
        initial="$deploy"
        context={{
          harness: "codex",
          delivery: "start",
          skills: promptSkills(env, "codex", { skills: { remove } }),
        }}
      />
    );
    const { rerender } = render(editor([]));
    const item = () => within(list()).getByRole("listitem");
    expect(item()).toHaveAttribute("data-severity", "warning");
    expect(item()).toHaveTextContent(/Multiple custom skills/);
    rerender(editor(["0"]));
    expect(item()).toHaveAttribute("data-severity", "active");
  });

  it("adds a keyword with one click", () => {
    render(<Harness initial="Make CI green" context={claudeJob} />);
    fireEvent.click(screen.getByRole("button", { name: "/goal" }));
    expect(screen.getByRole("textbox", { name: "Prompt" })).toHaveValue("/goal Make CI green");
    // Now it is there, it is no longer offered.
    expect(screen.queryByRole("button", { name: "/goal" })).toBeNull();
  });

  it("selects a keyword in the prompt from the list", () => {
    render(<Harness initial="Plan it. ultrathink" context={claudeJob} />);
    fireEvent.click(within(list()).getByRole("button", { name: /ultrathink/ }));
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
    expect([box.selectionStart, box.selectionEnd]).toEqual([9, 19]);
  });

  it("shows nothing for a plain prompt", () => {
    render(<Harness initial="Fix the flaky test" context={{ ...claudeJob, delivery: "file" }} />);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("Add")).toBeNull();
  });
});
