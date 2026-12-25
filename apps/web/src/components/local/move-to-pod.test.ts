import { describe, expect, it } from "vitest";
import type { LocalSessionMovePreview } from "@optio/shared";
import { leftBehind, sinceTheMove, startsFrom, whatIsCopied } from "./move-to-pod";

const move = (over: Partial<LocalSessionMovePreview>) =>
  ({
    hostName: "laptop",
    remoteUrl: "https://github.com/acme/app",
    commit: "a",
    dirty: false,
    unpushedCommits: 0,
    ...over,
  }) as LocalSessionMovePreview;

describe("where the pod starts", () => {
  const pod = { repoUrl: "https://github.com/acme/app", branch: "main" };
  it("says so when the folder is on no branch, or one the remote doesn't have", () => {
    expect(startsFrom(move({ ...pod, machineBranch: "main" }))).toBeNull();
    expect(startsFrom(move({ ...pod, machineBranch: "feat/x" }))).toMatch(
      /^feat\/x isn't on the remote, so the pod starts from main/,
    );
    expect(startsFrom(move({ ...pod, machineBranch: null, commit: "c0ffee".repeat(6) }))).toMatch(
      /on commit c0ffeec0ff with no branch checked out. The pod starts from main/,
    );
  });
});

describe("a session that was moved before", () => {
  const since = (turns: number, machineChanged: boolean, lost = false) =>
    sinceTheMove(move({ existing: { sessionId: "s", lost, turns, machineChanged } }));
  it("says when the two are separate conversations", () => {
    expect(since(0, false)).toBeNull();
    expect(since(2, true)).toMatch(/Both have gone on.* separate conversations now/);
    expect(since(1, false)).toMatch(/answered 1 message in the pod.* separate now/);
    expect(since(0, true)).toMatch(/on laptop has gone on.* separate now/);
  });
  it("says what copying it again loses", () => {
    expect(since(0, false, true)).toMatch(/no longer has the conversation/);
    expect(since(3, false, true)).toMatch(/won't know about the 3 messages it answered/);
  });
});

it("says what is kept, what isn't masked, and whose sign-in goes on with it", () => {
  const said = (signIn: LocalSessionMovePreview["signIn"], signInMachine?: string) =>
    whatIsCopied(move({ agent: "codex", signIn, signInMachine })).join(" ");
  expect(said("own")).toMatch(/1,000 recent messages is also kept in Optio's database, even after/);
  expect(said("own")).toMatch(/any other secret in the chat stays readable/);
  expect(said("own")).toContain("your own Codex sign-in");
  expect(said("organization")).toContain("your organization's Codex sign-in");
  // The run borrows it: saying "not the one on laptop" would be false.
  expect(said("machine", "laptop")).toContain("goes on with the ChatGPT sign-in on laptop");
  expect(said("machine", "laptop")).not.toMatch(/not the one on/);
  expect(said(null)).toContain("Optio can't tell which Codex sign-in the pod will use");
});

describe("what a move leaves behind", () => {
  it("names it before anything is copied", () => {
    expect(leftBehind(move({}))).toBeNull();
    expect(leftBehind(move({ dirty: true, unpushedCommits: 1 }))).toBe(
      "This folder has uncommitted changes and 1 unpushed commit. They stay on laptop: the pod won't have them.",
    );
  });

  it("doesn't pass an unknown off as clean", () => {
    expect(leftBehind(move({ dirty: null }))).toMatch(/couldn't check/);
    expect(leftBehind(move({ dirty: null, remoteUrl: null, commit: null }))).toBeNull();
  });
});
