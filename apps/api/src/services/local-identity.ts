import { createHmac, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { deploymentSettings } from "../db/schema.js";
import { currentEncryptionKey } from "./secret-service.js";

// A deployment has one encryption root shared by its replicas. Derive a
// separate Ed25519 key for Local so a moved DNS entry, replaced tunnel target
// or newly installed server at the same URL requires fresh local approval.
// The client pins the public key. No reusable secret appears in this proof.
export const localChallenge = /^[A-Za-z0-9_-]{43}$/;

// Include independent random input per database, even when two deployments
// share the same encryption key. This also keeps a public signing key from
// providing an offline check of an operator's encryption passphrase.
let installation: string | undefined;
async function installationId() {
  if (installation) return installation;
  const key = "local.identity";
  await db
    .insert(deploymentSettings)
    .values({ key, value: randomBytes(32).toString("hex") })
    .onConflictDoNothing();
  const [row] = await db
    .select({ value: deploymentSettings.value })
    .from(deploymentSettings)
    .where(eq(deploymentSettings.key, key));
  if (typeof row?.value !== "string" || !/^[a-f0-9]{64}$/.test(row.value))
    throw new Error("Local identity unavailable");
  installation = row.value;
  return installation;
}

export async function localProof(
  challenge: string,
  scope: [boolean] | [string, string | null, string | null],
) {
  const root = currentEncryptionKey();
  if (!localChallenge.test(challenge)) throw new Error("Local identity unavailable");
  const seed = createHmac("sha256", root)
    .update("optio-local-identity:v1:" + (await installationId()))
    .digest();
  const privateKey = createPrivateKey({
    // RFC 8410 PKCS#8 Ed25519 prefix + 32-byte seed.
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  return {
    publicKey: createPublicKey(privateKey)
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
    signature: sign(
      null,
      Buffer.from(JSON.stringify(["optio-local:v1", challenge, ...scope])),
      privateKey,
    ).toString("base64url"),
  };
}
