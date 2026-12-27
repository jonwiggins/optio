import { afterEach, expect, it, vi } from "vitest";

const openBrowser = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock("../utils/browser.js", () => ({ openBrowser }));
vi.mock("../auth/store-login.js", () => ({
  storeLogin: vi.fn((host: string, data: { user: unknown }) => ({ host, user: data.user })),
}));

import { performLogin } from "../auth/login.js";

afterEach(() => vi.unstubAllGlobals());

it("serves the logged-in page as UTF-8, so its check mark isn't garbled", async () => {
  const realFetch = globalThis.fetch;
  let started = { callback: "", state: "" };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/auth/cli/start")) {
      started = JSON.parse(String(init?.body));
      return Response.json({ url: "https://sign-in.example" });
    }
    return Response.json({ token: "t", tokenId: "1", user: { id: "1", email: "a@example.com" } });
  });

  let page: Response | undefined;
  openBrowser.mockImplementationOnce(async () => {
    page = await realFetch(`${started.callback}?code=c&state=${started.state}`);
  });
  await performLogin("http://optio.example", "google");

  expect(page?.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(await page?.text()).toContain("✓ Logged in to Optio");
});
