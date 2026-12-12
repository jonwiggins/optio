/**
 * The chart's Docker-in-Docker values, rendered with `helm template`: the
 * privileged gate reaches the API as OPTIO_DIND_PRIVILEGED (off unless set),
 * and `dockerInDocker.caCert` renders the CA ConfigMap and points the API at
 * it. Skipped where helm is not installed, like the other chart renders.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

const hasHelm = spawnSync("helm", ["version", "--short"]).status === 0;
const CERT = "-----BEGIN CERTIFICATE-----\nMIIB0zCCAVmgAwIBAgIE\n-----END CERTIFICATE-----\n";

function render(settings: string[], showOnly: string[]): Record<string, any>[] {
  const text = execFileSync(
    "helm",
    [
      "template",
      "optio",
      "helm/optio",
      "--kube-version",
      "1.33.0",
      ...showOnly.flatMap((t) => ["--show-only", t]),
      ...[
        "postgresql.auth.password=fixture-not-a-real-password",
        `encryption.key=${"0123456789abcdef".repeat(4)}`,
        "publicUrl=https://optio.example.test",
        ...settings,
      ].flatMap((setting) => ["--set", setting]),
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return parseAllDocuments(text)
    .map((doc) => doc.toJSON())
    .filter(Boolean);
}

function apiEnv(docs: Record<string, any>[]): Record<string, string | undefined> {
  const deployment = docs.find(
    (doc) => doc.kind === "Deployment" && doc.metadata.name === "optio-api",
  )!;
  const env = deployment.spec.template.spec.containers[0].env as {
    name: string;
    value?: string;
  }[];
  return Object.fromEntries(env.map((e) => [e.name, e.value]));
}

const API = "templates/api-deployment.yaml";
const CA = "templates/dind-ca-configmap.yaml";

describe.skipIf(!hasHelm)("chart: Docker-in-Docker values", () => {
  // helm template is slow on a loaded machine: three renders, once each.
  let defaults: Record<string, any>[];
  let privileged: Record<string, any>[];
  let withCa: Record<string, any>[];
  beforeAll(() => {
    defaults = render([], []); // the whole chart, to show what is not there
    privileged = render(["dockerInDocker.privileged=true"], [API]);
    withCa = render([`dockerInDocker.caCert=${CERT}`], [API, CA]);
  }, 300_000);

  it("leaves the privileged DinD spec off by default", () => {
    expect(apiEnv(defaults).OPTIO_DIND_PRIVILEGED).toBe("false");
  });

  it("sets OPTIO_DIND_PRIVILEGED only for dockerInDocker.privileged=true", () => {
    expect(apiEnv(privileged).OPTIO_DIND_PRIVILEGED).toBe("true");
  });

  it("renders the CA ConfigMap and points the API at it when caCert is set", () => {
    const configMap = withCa.find((doc) => doc.kind === "ConfigMap")!;
    expect(configMap.metadata.name).toBe("optio-dind-ca");
    expect(configMap.data["ca.crt"]).toContain("BEGIN CERTIFICATE");
    expect(apiEnv(withCa).OPTIO_DIND_CA_CONFIGMAP).toBe("optio-dind-ca");
  });

  it("renders no CA ConfigMap and no env without caCert", () => {
    expect(defaults.some((doc) => doc.metadata?.name === "optio-dind-ca")).toBe(false);
    expect(apiEnv(defaults)).not.toHaveProperty("OPTIO_DIND_CA_CONFIGMAP");
  });
});
