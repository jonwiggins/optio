/** The iOS app's sign-in against a real server and an OpenID Connect provider. */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startApiServer, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";
import { startOidcProvider, type OidcProviderHandle } from "../src/test-utils/e2e/oidc-provider.js";

/** Nothing listens here: on a phone, this address is the phone. */
const UNREACHABLE = "http://localhost:30999";
let provider: OidcProviderHandle;
let server: ApiServerHandle;

beforeAll(async () => {
  provider = await startOidcProvider("optio-e2e");
  server = await startApiServer({
    env: {
      OPTIO_AUTH_DISABLED: "false",
      OPTIO_OUTBOUND_ALLOWED_HOSTS: "127.0.0.1",
      PUBLIC_URL: UNREACHABLE,
      PUBLIC_API_URL: UNREACHABLE,
      OIDC_ISSUER_URL: provider.issuer,
      OIDC_CLIENT_ID: "optio-e2e",
      OIDC_CLIENT_SECRET: "secret",
      OIDC_DISPLAY_NAME: "Acme SSO",
    },
  });
}, 150_000);

afterAll(async () => {
  await server?.stop();
  await provider?.stop();
});

const post = (path: string, body: unknown) =>
  fetch(`${server.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** What the phone does: start, follow the browser, relay the localhost callback. */
async function signIn() {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const started = await post("/api/auth/cli/start", {
    provider: "oidc",
    callback: "optio://auth/callback",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    client_name: "iPhone",
  });
  expect(started.status).toBe(200);
  const { url, redirectUri } = (await started.json()) as { url: string; redirectUri: string };
  expect(redirectUri).toBe(`${UNREACHABLE}/api/auth/oidc/callback`);
  const approved = await fetch(url, { redirect: "manual" });
  const returned = new URL(approved.headers.get("location")!);
  expect(returned.origin + returned.pathname).toBe(redirectUri);
  const relayed = await fetch(`${server.baseUrl}${returned.pathname}${returned.search}`, {
    redirect: "manual",
  });
  const back = new URL(relayed.headers.get("location")!);
  expect(back.href).toMatch(/^optio:\/\/auth\/callback\?/);
  expect(back.searchParams.get("state")).toBe(state);
  return { back, verifier };
}

it("offers its providers to the app", async () => {
  const res = await fetch(`${server.baseUrl}/api/auth/providers`);
  expect(await res.json()).toMatchObject({
    appSignIn: true,
    authDisabled: false,
    providers: [{ name: "oidc", displayName: "Acme SSO" }],
  });
});

it("ends in a working key named after the device", async () => {
  const { back, verifier } = await signIn();
  const exchange = { code: back.searchParams.get("code"), code_verifier: verifier };
  const issued = await post("/api/auth/cli/token", exchange);
  expect(issued.status).toBe(200);
  const { token } = (await issued.json()) as { token: string };
  expect((await post("/api/auth/cli/token", exchange)).status).toBe(400);

  const headers = { authorization: `Bearer ${token}` };
  const me = await fetch(`${server.baseUrl}/api/auth/me`, { headers });
  expect((await me.json()).user.email).toBe("person@acme.test");
  const keys = await fetch(`${server.baseUrl}/api/auth/api-keys`, { headers });
  expect((await keys.json()).keys).toEqual([
    expect.objectContaining({ name: expect.stringMatching(/^iPhone \(/) }),
  ]);
});

it("tells the app when the person cancels at the provider", async () => {
  const account = provider.account;
  provider.account = null;
  try {
    const { back } = await signIn();
    expect(back.searchParams.get("error")).toBe("provider_error");
    expect(back.searchParams.get("code")).toBeNull();
  } finally {
    provider.account = account;
  }
});
