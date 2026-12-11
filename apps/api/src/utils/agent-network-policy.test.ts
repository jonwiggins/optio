import { execFileSync, spawnSync } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { restrictedAgentNetworkPolicy } from "./agent-network-policy.js";

interface Peer {
  ipBlock?: { cidr: string; except?: string[] };
  namespaceSelector?: { matchLabels: Record<string, string> };
  podSelector?: { matchLabels: Record<string, string> };
}
interface Target {
  ip: string;
  namespace?: string;
  labels?: Record<string, string>;
  port: number;
  protocol?: string;
}

function inCidr(ip: string, cidr: string): boolean {
  const [network, bits] = cidr.split("/");
  if (isIP(ip) !== isIP(network)) return false;
  const block = new BlockList();
  const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
  block.addSubnet(network, Number(bits), family);
  return block.check(ip, family);
}

function allows(target: Target, deniedCidrs: string[] = []): boolean {
  const { egress } = restrictedAgentNetworkPolicy("repo-0", "optio", 4000, deniedCidrs).spec;
  return egress.some(
    (rule) =>
      rule.ports.some(
        (port) => port.port === target.port && port.protocol === (target.protocol ?? "TCP"),
      ) &&
      (rule.to as Peer[]).some((peer) => {
        if (peer.ipBlock)
          return (
            inCidr(target.ip, peer.ipBlock.cidr) &&
            !peer.ipBlock.except?.some((cidr) => inCidr(target.ip, cidr))
          );
        return (
          (!peer.namespaceSelector ||
            peer.namespaceSelector.matchLabels["kubernetes.io/metadata.name"] ===
              target.namespace) &&
          (!peer.podSelector ||
            Object.entries(peer.podSelector.matchLabels).every(
              ([key, value]) => target.labels?.[key] === value,
            ))
        );
      }),
  );
}

/**
 * What the Kubernetes API server refuses in an ipBlock (ValidateIPBlock): an
 * `except` entry that is not a strictly narrower range inside `cidr`, and a
 * range written as an IPv4-mapped IPv6 address, which it reads as IPv4 (so it
 * is never inside an IPv6 `cidr`) and, from 1.36, rejects by name.
 */
function ipBlockErrors(peers: Peer[]): string[] {
  const mapped = (cidr: string) =>
    isIP(cidr.split("/")[0]) === 6 &&
    /^\[::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}\]$/.test(
      new URL(`http://[${cidr.split("/")[0]}]/`).hostname,
    );
  const errors: string[] = [];
  for (const { ipBlock } of peers) {
    if (!ipBlock) continue;
    const family = isIP(ipBlock.cidr.split("/")[0]);
    for (const cidr of [ipBlock.cidr, ...(ipBlock.except ?? [])])
      if (mapped(cidr)) errors.push(`${cidr}: must not have an IPv4-mapped IPv6 address`);
    for (const except of ipBlock.except ?? []) {
      const [network, bits] = except.split("/");
      if (
        isIP(network) !== family ||
        mapped(except) ||
        !inCidr(network, ipBlock.cidr) ||
        Number(bits) <= Number(ipBlock.cidr.split("/")[1])
      )
        errors.push(`${except}: must be a strict subset of ${ipBlock.cidr}`);
    }
  }
  return errors;
}

const ipBlocksOf = (egress: { to?: unknown }[]) =>
  egress.flatMap((rule) => (rule.to ?? []) as Peer[]).filter((peer) => peer.ipBlock);

describe("agent egress policies are ones Kubernetes admits", () => {
  const denied = ["1.1.1.0/24", "2606:4700:4700::/48"];

  it("the check itself refuses what the API server refuses", () => {
    expect(
      ipBlockErrors([{ ipBlock: { cidr: "::/0", except: ["::ffff:0:0/96", "fc00::/7"] } }]),
    ).toEqual([
      "::ffff:0:0/96: must not have an IPv4-mapped IPv6 address",
      "::ffff:0:0/96: must be a strict subset of ::/0",
    ]);
    expect(ipBlockErrors([{ ipBlock: { cidr: "::/0", except: ["10.0.0.0/8"] } }])).toHaveLength(1);
    expect(ipBlockErrors([{ ipBlock: { cidr: "10.0.0.0/8", except: ["10.0.0.0/8"] } }])).toEqual([
      "10.0.0.0/8: must be a strict subset of 10.0.0.0/8",
    ]);
  });

  it("a restricted repo's policy", () => {
    for (const cidrs of [[], denied]) {
      const { egress } = restrictedAgentNetworkPolicy("repo-0", "optio", 4000, cidrs).spec;
      expect(ipBlocksOf(egress)).toHaveLength(2);
      expect(ipBlockErrors(ipBlocksOf(egress))).toEqual([]);
    }
  });

  const hasHelm = spawnSync("helm", ["version", "--short"]).status === 0;
  it.skipIf(!hasHelm)("the chart's policy, which excludes the same ranges", () => {
    const text = execFileSync(
      "helm",
      [
        "template",
        "optio",
        "helm/optio",
        "--kube-version",
        "1.36.0",
        "--show-only",
        "templates/network-policy.yaml",
        ...[
          "postgresql.auth.password=fixture-not-a-real-password",
          `encryption.key=${"0123456789abcdef".repeat(4)}`,
          "publicUrl=https://optio.example.test",
          "networkPolicy.enabled=true",
          `networkPolicy.deniedEgressCidrs={${denied.join(",")}}`,
          "networkPolicy.internalEgress.cidrs={10.20.0.0/24}",
        ].flatMap((setting) => ["--set", setting]),
      ],
      { cwd: fileURLToPath(new URL("../../../../", import.meta.url)), encoding: "utf8" },
    );
    const [policy] = parseAllDocuments(text).map((doc) => doc.toJSON());
    expect(policy.kind).toBe("NetworkPolicy");
    const chart = ipBlocksOf(policy.spec.egress);
    expect(chart).toHaveLength(3);
    expect(ipBlockErrors(chart)).toEqual([]);
    const ours = ipBlocksOf(
      restrictedAgentNetworkPolicy("repo-0", "optio", 4000, denied).spec.egress,
    );
    expect(chart.slice(0, 2)).toEqual(ours);
  });
});

describe("restricted agent egress", () => {
  it("keeps deployment-specific exclusions in the additive repo policy", () => {
    const denied = ["1.1.1.0/24", "2606:4700:4700::/48"];
    expect(allows({ ip: "1.1.1.1", port: 443 }, denied)).toBe(false);
    expect(allows({ ip: "2606:4700:4700::1111", port: 443 }, denied)).toBe(false);
    expect(allows({ ip: "8.8.8.8", port: 443 }, denied)).toBe(true);
    expect(allows({ ip: "1.1.1.1", port: 443 })).toBe(true);
  });
  it.each([null, {}, ["bad"], ["1.1.1.1/33"], ["::1/129"]])(
    "fails closed for invalid deployment exclusions %j",
    (denied) => {
      expect(() => restrictedAgentNetworkPolicy("repo-0", "optio", 4000, denied)).toThrow(
        "Invalid agent denied egress",
      );
    },
  );
  it.each([
    "169.254.169.254",
    "169.254.170.2",
    "10.0.0.1",
    "172.16.1.1",
    "192.168.1.1",
    "100.64.0.1",
    "127.0.0.1",
    "fd00:ec2::254",
    "fe80::1",
    "::1",
  ])("blocks internal/metadata destination %s even on HTTPS", (ip) => {
    expect(allows({ ip, port: 443 })).toBe(false);
    expect(allows({ ip, port: 80 })).toBe(false);
  });
  it("allows public HTTPS, the API port and CoreDNS", () => {
    expect(allows({ ip: "1.1.1.1", port: 443 })).toBe(true);
    expect(allows({ ip: "2606:4700:4700::1111", port: 443 })).toBe(true);
    expect(
      allows({ ip: "10.0.0.2", namespace: "optio", labels: { app: "optio-api" }, port: 4000 }),
    ).toBe(true);
    expect(
      allows({
        ip: "10.0.0.3",
        namespace: "kube-system",
        labels: { "k8s-app": "kube-dns" },
        port: 53,
        protocol: "UDP",
      }),
    ).toBe(true);
  });
  it("never grants all namespace ports or arbitrary DNS/HTTPS destinations", () => {
    expect(
      allows({ ip: "10.0.0.2", namespace: "optio", labels: { app: "redis" }, port: 6379 }),
    ).toBe(false);
    expect(
      allows({ ip: "10.0.0.3", namespace: "optio", labels: { app: "postgres" }, port: 5432 }),
    ).toBe(false);
    expect(
      allows({ ip: "10.0.0.4", namespace: "optio", labels: { app: "other" }, port: 443 }),
    ).toBe(false);
    expect(
      allows({ ip: "10.0.0.5", namespace: "other", labels: { app: "optio-api" }, port: 4000 }),
    ).toBe(false);
    expect(allows({ ip: "10.0.0.3", namespace: "optio", port: 53, protocol: "UDP" })).toBe(false);
  });
});
