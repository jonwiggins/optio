import { describe, expect, it } from "vitest";
import { codexTokenInfo } from "./codex-token.js";

function token(overrides: Record<string, unknown> = {}) {
  const claims = {
    aud: ["https://api.openai.com/v1"],
    exp: 1_700_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" },
    ...overrides,
  };
  return "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".test";
}

describe("codexTokenInfo", () => {
  it("reads only the ChatGPT account and expiry, including expired credentials", () => {
    for (const access of [token(), token({ aud: "https://api.openai.com/v1" })]) {
      expect(codexTokenInfo(access)).toEqual({
        accountId: "synthetic-account",
        expiresAt: 1_700_000_000_000,
      });
    }
  });

  it.each(["prefixhttps://api.openai.com/v1", "https://api.openai.com/v1suffix"])(
    "rejects non-exact audiences in strings and arrays (%s)",
    (value) => {
      for (const aud of [value, ["other", value]]) {
        expect(() => codexTokenInfo(token({ aud }))).toThrow(
          /^Invalid Codex ChatGPT access token$/,
        );
      }
    },
  );

  it("rejects API keys, ID tokens, malformed accounts and unsafe dates without echoing input", () => {
    for (const value of [
      "sk-private",
      "header." + Buffer.from("not-json-private").toString("base64url") + ".sig",
      token() + ".extra",
      token({ aud: "client-id" }),
      token({ "https://api.openai.com/auth": { chatgpt_account_id: "bad\naccount" } }),
      token({ "https://api.openai.com/auth": {} }),
      token({ exp: "1700000000" }),
      token({ exp: 0 }),
      token({ exp: Number.MAX_SAFE_INTEGER }),
    ]) {
      expect(() => codexTokenInfo(value)).toThrow(/^Invalid Codex ChatGPT access token$/);
    }
  });
});
