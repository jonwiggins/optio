import { randomUUID } from "node:crypto";
import { Command } from "commander";
import {
  audit,
  editPairing,
  editPairings,
  loadPairings,
  pairingStatus,
  selectPairing,
  titlesCommand,
  type Grants,
} from "../../config/pairings.js";
import {
  checkTarget,
  confirmGrants,
  matchesTarget,
  pairServer,
  publicPairing,
} from "../../local/pairing.js";
import { isJsonMode, outputJson } from "../../output/formatter.js";
import { friendlyError } from "../../utils/errors.js";

function approval(command: Command) {
  return command
    .argument("<name>", "Local deployment name")
    .option("--execute", "Run shells and read session history as this OS user")
    .option("--remote-dirs", "Allow remote directory changes")
    .option("--refresh-claude", "Share Claude access tokens with this deployment")
    .option("--refresh-codex", "Share Codex ChatGPT access tokens with this deployment")
    .option(
      "--session-titles",
      "List this machine's sessions with their titles (the default for a new pairing)",
    )
    .option("--no-session-titles", "List this machine's sessions without their titles")
    .option("--approve", "Explicitly approve this selection without an interactive prompt");
}

function grants(opts: Partial<Grants>): Grants {
  return {
    execute: !!opts.execute,
    remoteDirs: !!opts.remoteDirs,
    refreshClaude: !!opts.refreshClaude,
    ...(opts.refreshCodex ? { refreshCodex: true } : {}),
    ...(opts.sessionTitles === undefined ? {} : { sessionTitles: opts.sessionTitles }),
  };
}

export const pairCommand = approval(
  new Command("pair").description("Approve a deployment. Only selected grants are enabled."),
).action(async (name, opts, cmd) => {
  try {
    // Titles come with listing sessions, which the prompt says; never with less than `execute`.
    const sessionTitles = opts.sessionTitles ?? (opts.execute ? true : undefined);
    const pair = await pairServer(name, cmd.optsWithGlobals(), grants({ ...opts, sessionTitles }));
    if (isJsonMode()) outputJson(publicPairing(pair));
    else
      process.stdout.write(
        "Paired " +
          pair.name +
          ". A running daemon will connect automatically. Otherwise run optio local up.\n",
      );
  } catch (err) {
    friendlyError(err);
  }
});

export const listCommand = new Command("list")
  .description("List verified deployments and their effective permissions")
  .action((_opts, cmd) => {
    try {
      const target = cmd.optsWithGlobals();
      const list = loadPairings()
        .filter((p) => matchesTarget(p, target))
        .map((p) => ({
          ...publicPairing(p),
          ...pairingStatus(p),
          titlesCommand: titlesCommand(p),
        }));
      if (!list.length) checkTarget(undefined, target);
      if (isJsonMode()) outputJson(list);
      else if (!list.length)
        process.stdout.write("No deployments paired. Run optio local pair <name>.\n");
      else
        for (const p of list) {
          const allowed = Object.entries(p.grants)
            .filter(([name, enabled]) => enabled && name !== "sessionTitles")
            .map(([name]) => name);
          process.stdout.write(
            [
              [p.name, p.state, p.server, p.fingerprint].join("  "),
              "  Account " +
                JSON.stringify(p.account) +
                "  Workspace " +
                JSON.stringify(p.workspaceId ?? "local") +
                "  Host " +
                JSON.stringify(p.hostId ?? "pending"),
              "  Grants " + (allowed.join(", ") || "none"),
              ...(p.grants.execute && !p.grants.sessionTitles
                ? ["  Session titles stay on this machine. To send them: " + p.titlesCommand]
                : []),
              "",
            ].join("\n"),
          );
        }
    } catch (err) {
      friendlyError(err);
    }
  });

export const grantsCommand = approval(
  new Command("grants").description(
    "Replace all grants for a deployment. Omitted permissions are revoked.",
  ),
).action(async (name, opts, cmd) => {
  try {
    const pair = selectPairing(name)!;
    checkTarget(pair, cmd.optsWithGlobals());
    // Not a permission that omission revokes: leaving it out must never turn titles back on.
    const sessionTitles = opts.sessionTitles ?? pair.grants.sessionTitles;
    const updated = { ...pair, grants: grants({ ...opts, sessionTitles }) };
    await confirmGrants(updated, opts.approve);
    editPairing(pair, (current) => {
      current.grants = updated.grants;
      current.revision = randomUUID();
    });
    audit(updated, "grants");
  } catch (err) {
    friendlyError(err);
  }
});

export function controlCommand(action: "pause" | "reconnect" | "unpair", description: string) {
  return new Command(action)
    .description(description)
    .argument("<name>")
    .action((name, _opts, cmd) => {
      try {
        const pair = editPairings((pairs) => {
          const index = pairs.findIndex((p) => p.name === name);
          if (index === -1) throw new Error("Unknown Local pairing");
          const p = pairs[index];
          checkTarget(p, cmd.optsWithGlobals());
          if (action === "unpair") pairs.splice(index, 1);
          else {
            p.paused = action === "pause";
            p.revision = randomUUID();
          }
          return p;
        });
        audit(pair, action);
        if (isJsonMode()) outputJson({ name, action });
        else if (action === "unpair")
          process.stdout.write("Pairing removed. Revoke its API key separately under Settings.\n");
      } catch (err) {
        friendlyError(err);
      }
    });
}
