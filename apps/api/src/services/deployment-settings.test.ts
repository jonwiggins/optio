import { describe, expect, it } from "vitest";
import { configPinnedRefusal, envSwitch, pinnedBy } from "./deployment-settings.js";

// The "config wins" mechanism, pure: which env var pins a setting, and the 409's message.

const PINNED = { key: "a.b", env: "OPTIO_A", configWins: true } as const;
const DEFAULT_ONLY = { key: "c.d", env: "OPTIO_C" } as const;

describe("pinnedBy", () => {
  it("pins a configWins setting whenever its variable is set, true or false", () => {
    expect(pinnedBy(PINNED, { OPTIO_A: "true" })).toBe("OPTIO_A");
    expect(pinnedBy(PINNED, { OPTIO_A: "false" })).toBe("OPTIO_A");
    expect(pinnedBy(PINNED, { OPTIO_A: "0" })).toBe("OPTIO_A");
  });

  it("leaves it to the app when the variable is unset or blank (Helm's default)", () => {
    expect(pinnedBy(PINNED, {})).toBeNull();
    expect(pinnedBy(PINNED, { OPTIO_A: "" })).toBeNull();
    expect(pinnedBy(PINNED, { OPTIO_A: "  " })).toBeNull();
  });

  it("never pins a setting whose variable is only a default", () => {
    expect(pinnedBy(DEFAULT_ONLY, { OPTIO_C: "true" })).toBeNull();
  });

  it("reads a pinned false as off", () => {
    expect(envSwitch(PINNED, { OPTIO_A: "false" })).toBe(false);
  });
});

describe("configPinnedRefusal", () => {
  it("names the field and the variable of the first pinned change", () => {
    expect(
      configPinnedRefusal(
        [
          ["other", DEFAULT_ONLY],
          ["mine", PINNED],
        ],
        { OPTIO_A: "true", OPTIO_C: "true" },
      ),
    ).toBe("mine is set by OPTIO_A in the deployment config; change it there");
  });

  it("is null when nothing asked for is pinned", () => {
    expect(configPinnedRefusal([["mine", PINNED]], {})).toBeNull();
    expect(configPinnedRefusal([], { OPTIO_A: "true" })).toBeNull();
  });
});
