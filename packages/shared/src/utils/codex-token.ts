/**
 * Decode the two fields the external ChatGPT token flow needs. This checks
 * the shape of a Codex access token; OpenAI validates its signature. Never
 * authorize a pairing or infer an Optio user from these unverified claims.
 * The daemon also needs to inspect expired tokens to decide when to renew.
 */
export function codexTokenInfo(token: string): { accountId: string; expiresAt: number } {
  try {
    if (token.length <= 32_768 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      const accountId = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
      const exactAudience = "https://api.openai.com/v1";
      const validAudience = Array.isArray(claims.aud)
        ? claims.aud.some((value: unknown) => value === exactAudience)
        : claims.aud === exactAudience;
      if (
        validAudience &&
        typeof accountId === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(accountId) &&
        Number.isSafeInteger(claims.exp) &&
        claims.exp > 0 &&
        claims.exp <= 8_640_000_000_000
      ) {
        return { accountId, expiresAt: claims.exp * 1000 };
      }
    }
  } catch {
    // JSON parse errors can include part of the credential.
  }
  throw new Error("Invalid Codex ChatGPT access token");
}
