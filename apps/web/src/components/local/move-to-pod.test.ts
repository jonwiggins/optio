import { describe, expect, it } from "vitest";
import type { LocalSessionMovePreview } from "@optio/shared";
import { leftBehind } from "./move-to-pod";

const move = (over: Partial<LocalSessionMovePreview>) =>
  ({
    hostName: "laptop",
    remoteUrl: "https://github.com/acme/app",
    commit: "a",
    dirty: false,
    unpushedCommits: 0,
    ...over,
  }) as LocalSessionMovePreview;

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
