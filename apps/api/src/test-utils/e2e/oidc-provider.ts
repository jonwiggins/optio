/**
 * A stand-in OpenID Connect provider for e2e tests: discovery, a signed ID
 * token and userinfo over plain HTTP on 127.0.0.1, which the API accepts
 * outside production. It approves every sign-in at once, as `account`.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export interface OidcProviderHandle {
  issuer: string;
  /** Who the next sign-in is; `null` refuses it, as a person pressing Cancel does. */
  account: { sub: string; email: string; name: string } | null;
  stop(): Promise<void>;
}

export async function startOidcProvider(clientId: string): Promise<OidcProviderHandle> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "e2e", alg: "RS256", use: "sig" };
  const codes = new Map<string, { nonce: string | null; redirectUri: string }>();
  const server = http.createServer((req, res) => {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", handle.issuer);
    const account = handle.account;
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        return json({
          issuer: handle.issuer,
          authorization_endpoint: `${handle.issuer}/authorize`,
          token_endpoint: `${handle.issuer}/token`,
          userinfo_endpoint: `${handle.issuer}/userinfo`,
          jwks_uri: `${handle.issuer}/jwks`,
        });
      case "/jwks":
        return json({ keys: [jwk] });
      case "/authorize": {
        const redirectUri = url.searchParams.get("redirect_uri")!;
        const back = new URL(redirectUri);
        back.searchParams.set("state", url.searchParams.get("state")!);
        if (account) {
          const code = randomBytes(16).toString("hex");
          codes.set(code, { nonce: url.searchParams.get("nonce"), redirectUri });
          back.searchParams.set("code", code);
        } else {
          back.searchParams.set("error", "access_denied");
        }
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      case "/token": {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", async () => {
          const form = new URLSearchParams(body);
          const grant = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          if (!grant || !account || form.get("redirect_uri") !== grant.redirectUri) {
            return json({ error: "invalid_grant" }, 400);
          }
          const idToken = await new SignJWT({
            ...account,
            email_verified: true,
            ...(grant.nonce ? { nonce: grant.nonce } : {}),
          })
            .setProtectedHeader({ alg: "RS256", kid: "e2e" })
            .setIssuer(handle.issuer)
            .setAudience(clientId)
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(privateKey);
          json({ access_token: "e2e", token_type: "Bearer", expires_in: 300, id_token: idToken });
        });
        return;
      }
      case "/userinfo":
        return json({ ...account, email_verified: true });
      default:
        return json({ error: "not_found" }, 404);
    }
  });
  const handle: OidcProviderHandle = {
    issuer: "",
    account: { sub: "person-1", email: "person@acme.test", name: "Person One" },
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  handle.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return handle;
}
