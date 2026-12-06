import { describe, expect, it } from "vitest";
import { isDatabaseUnavailable, waitForDatabase } from "./wait-for-database.js";

const err = (code: string) => Object.assign(new Error(code), { code });

describe("waitForDatabase", () => {
  it("waits out a database that is not there yet, then goes on", async () => {
    const failures = [
      err("ECONNREFUSED"),
      err("57P03"),
      new Error("x", { cause: err("ENOTFOUND") }),
    ];
    const logged: number[] = [];
    const slept: number[] = [];
    const attempts = await waitForDatabase(
      async () => {
        const next = failures.shift();
        if (next) throw next;
      },
      { log: (n) => logged.push(n), sleep: async (ms) => void slept.push(ms) },
    );
    expect(attempts).toBe(3);
    expect(logged).toEqual([1, 2, 3]);
    expect(slept).toEqual([500, 1000, 2000]);
  });

  it("fails at once on anything else, e.g. a wrong password", async () => {
    const wrong = err("28P01");
    let calls = 0;
    await expect(
      waitForDatabase(
        async () => {
          calls++;
          throw wrong;
        },
        { log: () => {}, sleep: async () => {} },
      ),
    ).rejects.toBe(wrong);
    expect(calls).toBe(1);
  });

  it("gives up with the last error after the timeout, backing off to 5s", async () => {
    let t = 0;
    const slept: number[] = [];
    const down = err("ECONNREFUSED");
    await expect(
      waitForDatabase(
        async () => {
          throw down;
        },
        {
          timeoutMs: 60_000,
          log: () => {},
          now: () => t,
          sleep: async (ms) => {
            slept.push(ms);
            t += ms;
          },
        },
      ),
    ).rejects.toBe(down);
    expect(Math.max(...slept)).toBe(5_000);
    expect(t).toBeGreaterThanOrEqual(60_000);
  });

  it("recognizes the driver's codes through wrappers", () => {
    expect(isDatabaseUnavailable(err("CONNECT_TIMEOUT"))).toBe(true);
    expect(isDatabaseUnavailable(new AggregateError([err("ECONNREFUSED")]))).toBe(true);
    expect(isDatabaseUnavailable(err("3D000"))).toBe(false);
    expect(isDatabaseUnavailable(new Error("plain"))).toBe(false);
    expect(isDatabaseUnavailable(null)).toBe(false);
  });
});
