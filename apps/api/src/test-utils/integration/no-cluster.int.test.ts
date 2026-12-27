import { KubeConfig } from "@kubernetes/client-node";
import { expect, it } from "vitest";

it("has no cluster to reach through the default kubeconfig", () => {
  const config = new KubeConfig();
  config.loadFromDefault();
  expect(config.getCurrentCluster()?.server).toBe("http://127.0.0.1:1");
});
