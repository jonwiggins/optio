import { expect, it } from "vitest";
import { nextProvisioningRetry, provisioningWaitReason } from "./provisioning-retry.js";

const waiting = {
  state: "queued",
  ...nextProvisioningRetry({ provisioningRetries: 1 }, "no").fields,
};

it("says why a run waits and when it is tried again, until then", () => {
  expect(provisioningWaitReason(waiting)).toMatch(
    /^Couldn't start: no\. Trying again at \d\d:\d\d UTC \(retry 2 of 5\)\.$/,
  );
  // The wait is over but there is no room to start: the time has passed.
  expect(provisioningWaitReason({ ...waiting, provisioningRetryAt: new Date() })).toBeNull();
  // Cancelled meanwhile.
  expect(provisioningWaitReason({ ...waiting, state: "failed" })).toBeNull();
});
