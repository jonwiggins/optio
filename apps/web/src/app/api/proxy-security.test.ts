// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET, POST } from "./[...path]/route.js";
import { GET as callback } from "../auth/callback/route.js";

// Independently check the standard S256 browser challenge using the browser API.
async function expectedChallenge(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("base64url");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("browser authentication boundaries", () => {
  it("binds a successful LDAP password login to its private browser verifier", async () => {
    vi.stubEnv("PUBLIC_URL", "https://optio.example");
    const fetch = vi.fn().mockResolvedValue(Response.json({ code: "ldap-code" }));
    vi.stubGlobal("fetch", fetch);
    const response = await POST(
      new NextRequest("https://optio.example/api/auth/ldap/login?browserChallenge=attacker", {
        method: "POST",
        headers: { origin: "https://optio.example", "content-type": "application/json" },
        body: JSON.stringify({ username: "ada", password: "test-password" }),
      }),
    );
    const verifier = response.cookies.get("__Host-optio_oauth_verifier")!;
    expect(verifier.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("Secure");
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("browserChallenge")).toBe(
      await expectedChallenge(verifier.value),
    );
    expect(await response.json()).toEqual({ code: "ldap-code" });
  });

  it("does not establish an LDAP browser binding after failed credentials or a hostile Origin", async () => {
    vi.stubEnv("PUBLIC_URL", "https://optio.example");
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ error: "Wrong username or password" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const request = (origin: string) =>
      new NextRequest("https://optio.example/api/auth/ldap/login", {
        method: "POST",
        headers: { origin },
        body: "{}",
      });
    expect(
      (await POST(request("https://optio.example"))).cookies.get("__Host-optio_oauth_verifier"),
    ).toBeUndefined();
    const hostile = await POST(request("https://evil.example"));
    expect(hostile.status).toBe(403);
    expect(hostile.cookies.get("__Host-optio_oauth_verifier")).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("answers 404 for the API's pod-only /api/internal paths without forwarding them", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    for (const path of [
      "/api/internal",
      "/api/internal/git-credentials?scope=x",
      "/api/internal/persistent-agents/inbox",
      "/api/%69nternal/persistent-agents",
      "//api//internal/persistent-agents",
    ]) {
      const res = await GET(new NextRequest(`https://optio.example${path}`));
      expect(res.status, path).toBe(404);
    }
    const posted = await POST(
      new NextRequest("https://optio.example/api/internal/persistent-agents/send", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(posted.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    // Paths that merely start with the same letters still go through.
    await GET(new NextRequest("https://optio.example/api/internals"));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("forwards the browser's address so the API's per-client limits count the browser", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await GET(
      new NextRequest("https://optio.example/api/tasks", {
        headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.12", "x-forwarded-host": "evil" },
      }),
    );
    const sent: Headers = fetch.mock.calls[0][1].headers;
    expect(sent.get("x-forwarded-for")).toBe("203.0.113.7, 10.0.0.12");
    // Only the address: never a forwarded host or protocol the API would believe.
    expect(sent.get("x-forwarded-host")).toBeNull();
  });
  it("preserves the explicit bootstrap setup token through the proxy", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ bootstrap: true }));
    vi.stubGlobal("fetch", fetch);
    await GET(
      new NextRequest("https://optio.example/api/auth/sign-in", {
        headers: { "x-optio-setup-token": "explicit-bootstrap-token" },
      }),
    );
    expect(fetch.mock.calls[0][1].headers.get("x-optio-setup-token")).toBe(
      "explicit-bootstrap-token",
    );
  });
  it("rejects a same-site hostile Origin before forwarding the session", async () => {
    vi.stubEnv("PUBLIC_URL", "https://optio.example.com");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const response = await POST(
      new NextRequest("https://optio.example.com/api/tasks", {
        method: "POST",
        headers: { origin: "https://evil.example.com", cookie: "optio_session=secret" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("creates a private browser verifier and forwards only its hash on login", async () => {
    vi.stubEnv("PUBLIC_URL", "https://optio.example");
    const fetch = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "https://provider.example/authorize" },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const response = await GET(
      new NextRequest("https://optio.example/api/auth/google/login?browserChallenge=attacker"),
    );
    const verifier = response.cookies.get("__Host-optio_oauth_verifier")!;
    expect(verifier.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("Secure");
    const target = new URL(fetch.mock.calls[0][0]);
    expect(target.searchParams.get("browserChallenge")).toBe(
      await expectedChallenge(verifier.value),
    );
  });

  it("tells a native app that this is the web's address, not the API's", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ providers: [] })));
    const response = await GET(new NextRequest("http://my-mac.local:30310/api/auth/providers"));
    expect(response.headers.get("x-optio-web-proxy")).toBe("1");
  });

  it("never accepts a sibling-domain cookie in place of the HTTPS session cookie", async () => {
    vi.stubEnv("PUBLIC_URL", "https://optio.example");
    const fetch = vi.fn().mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await GET(
      new NextRequest("https://optio.example/api/auth/me", {
        headers: { cookie: "optio_session=planted" },
      }),
    );
    expect(fetch.mock.calls[0][1].headers.get("authorization")).toBeNull();
    await GET(
      new NextRequest("https://optio.example/api/auth/me", {
        headers: { cookie: "__Host-optio_session=real; optio_session=planted" },
      }),
    );
    expect(fetch.mock.calls[1][1].headers.get("authorization")).toBe("Bearer real");
  });

  it("refuses a callback supplied to a browser that did not initiate login", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const response = await callback(
      new NextRequest("https://optio.example/auth/callback?code=attacker-code"),
    );
    expect(response.headers.get("location")).toContain("invalid_state");
    expect(response.cookies.get("optio_session")).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exchanges the callback with its cookie verifier and removes the verifier", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ token: "session" }));
    vi.stubGlobal("fetch", fetch);
    const response = await callback(
      new NextRequest("https://optio.example/auth/callback?code=code", {
        headers: { cookie: `optio_oauth_verifier=${"v".repeat(43)}` },
      }),
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      code: "code",
      browserVerifier: "v".repeat(43),
    });
    expect(response.cookies.get("optio_session")?.value).toBe("session");
    expect(response.cookies.get("optio_oauth_verifier")?.value).toBe("");
  });
});
