import { expect, it } from "vitest";
import { gitlabTokenLink } from "./gitlab-link.js";

it("builds token settings links for a GitLab host or host and port", () => {
  expect(gitlabTokenLink("", false)).toMatch(/^https:\/\/gitlab\.com\/-\/user_settings\//);
  expect(gitlabTokenLink("git.example:8443", true)).toContain("https://git.example:8443/-/");
  for (const host of [
    "",
    "GitLab.com.",
    "https://git.example",
    "name@git.example",
    "git.example/path",
    "host:99999",
  ]) {
    expect(gitlabTokenLink(host, true)).toBeNull();
  }
});
