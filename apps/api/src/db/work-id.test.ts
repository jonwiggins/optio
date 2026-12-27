import { expect, it } from "vitest";
import { newWorkId, withWorkIds } from "./work-id.js";

it("hands out the reserved ids, also to a query that runs only when awaited", async () => {
  const unused: string[][] = [];
  const keep = async (ids: string[]) => void unused.push(ids);
  // Like a Drizzle builder: nothing happens before `then`.
  const lazy = { then: (done: (id: string) => void) => done(newWorkId()) };
  expect(await withWorkIds(["a", "b"], () => lazy as unknown as Promise<string>, keep)).toBe("b");
  expect(unused).toEqual([["a"]]);
  await expect(withWorkIds(["a"], async () => [newWorkId(), newWorkId()], keep)).rejects.toThrow(
    "more work than was reserved",
  );
  // Outside, or after the call has returned, ids are ordinary.
  let late = () => "";
  await withWorkIds(["a"], async () => void (late = () => newWorkId()), keep);
  expect(late()).toHaveLength(36);
});
