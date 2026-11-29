import { expect, it } from "vitest";
import { opencodeProviderSecrets, opencodeRunSecrets } from "./opencode-provider-secrets.js";

const stored = (values: Record<string, string>) => async (name: string) => values[name] ?? null;

it("signs in with an OpenCode Zen / Go key alone", async () => {
  expect(await opencodeProviderSecrets(stored({ OPENCODE_API_KEY: "zen" }), undefined)).toEqual({
    OPENCODE_API_KEY: "zen",
  });
});
it("still signs in with Anthropic and OpenAI keys and no others", async () => {
  expect(
    await opencodeProviderSecrets(
      stored({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" }),
      undefined,
    ),
  ).toEqual({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" });
});
it("needs no key with a custom base URL", async () => {
  expect(await opencodeProviderSecrets(stored({}), "http://llm.internal/v1")).toEqual({});
});
it("names every accepted key when none is stored", async () => {
  await expect(opencodeProviderSecrets(stored({}), undefined)).rejects.toThrow(
    /ANTHROPIC_API_KEY, OPENAI_API_KEY, GROQ_API_KEY or OPENCODE_API_KEY/,
  );
});

// What the task and PR-review workers call (a pod that reads a PR's diff).
const everyKey = {
  ANTHROPIC_API_KEY: "a",
  OPENAI_API_KEY: "o",
  GROQ_API_KEY: "g",
  OPENCODE_API_KEY: "zen",
};
it("a run with a custom base URL gets no stored key, and none is even read", async () => {
  const read: string[] = [];
  const secret = async (name: string) => {
    read.push(name);
    return stored(everyKey)(name);
  };
  expect(await opencodeRunSecrets(secret, "http://llm.internal/v1")).toEqual({});
  expect(read).toEqual([]);
});
it("a run without a base URL gets every stored key, and one is enough", async () => {
  expect(await opencodeRunSecrets(stored(everyKey), undefined)).toEqual(everyKey);
  expect(await opencodeRunSecrets(stored({ OPENCODE_API_KEY: "zen" }), "")).toEqual({
    OPENCODE_API_KEY: "zen",
  });
  await expect(opencodeRunSecrets(stored({}), undefined)).rejects.toThrow(/OpenCode needs one of/);
});
