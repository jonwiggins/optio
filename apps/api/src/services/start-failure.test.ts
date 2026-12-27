import { expect, it } from "vitest";
import { classifyError } from "@optio/shared";
import { describeStartFailure } from "./start-failure.js";

it("names a failed query without what it was writing", async () => {
  const cause = Object.assign(new Error('value "Secret not found: FOO"'), { code: "53100" });
  const query = Object.assign(
    new Error("Failed query: … params: Secret not found: FOO", { cause }),
    {
      query: "update tasks",
      params: ["Secret not found: FOO"],
    },
  );
  for (const err of [query, new Error("could not record the pod", { cause: query })]) {
    const reason = await describeStartFailure(err, "run");
    expect(reason).toBe("Database query failed (53100)");
    expect(classifyError(reason).retryable).toBe(true);
  }
  expect(await describeStartFailure(new Error("exceeded quota"), "run")).toBe("exceeded quota");
});
