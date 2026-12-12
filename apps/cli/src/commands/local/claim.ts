import { Command, Option } from "commander";
import { parseSessionKey, type LocalTerminal } from "@optio/shared";
import { buildClient } from "../../api/client.js";
import { ApiError } from "../../api/errors.js";
import { getHostIdForServer, loadLocalConfig } from "../../config/local-store.js";
import { hostIdentity } from "../../local/host-identity.js";
import { dim, green, red, yellow } from "../../output/colors.js";
import { isJsonMode, outputJson } from "../../output/formatter.js";
import { friendlyError } from "../../utils/errors.js";

/**
 * `optio local claim <id>`: bring a Claude Code or Codex session started
 * in a terminal outside Optio into Optio, on this machine (its daemon must
 * be running: `optio local up`). The daemon finds the session in the
 * agent's own transcripts and Optio opens it as a terminal running
 * `claude --resume <id>` / `codex resume <id>` in the directory it ran in.
 */
export const localClaimCommand = new Command("claim")
  .description(
    "Claim a Claude Code or Codex session started outside Optio, to continue it in Optio",
  )
  .argument(
    "<session>",
    "The session id (from `claude --resume <id>` / `codex resume <id>`), or the command holding it",
  )
  .option("--host <id>", "The machine the session is on (default: this one)")
  .addOption(
    new Option("--agent <agent>", "Look only for this agent's session").choices([
      "claude-code",
      "codex",
    ]),
  )
  .option("--title <title>", "Name the session in Optio")
  .option("--force", "Claim it even though it looks open in another terminal")
  .action(async (key: string, opts, cmd) => {
    try {
      const globals = cmd.optsWithGlobals();
      const client = buildClient(globals);
      if (!parseSessionKey(key)) {
        process.stderr.write(red(`Error: no session id in "${key}"`) + "\n");
        process.exit(1);
      }
      const hostId =
        opts.host ??
        hostIdentity({ savedHostId: getHostIdForServer(loadLocalConfig(), client.serverUrl) })
          .hostId;
      if (!hostId) {
        process.stderr.write(
          red("Error: this machine isn't paired with Optio — run `optio local up` first") +
            ", or pass --host <id>\n",
        );
        process.exit(1);
      }
      let result: { terminal: LocalTerminal; reused: boolean };
      try {
        result = await client.post(`/api/local/hosts/${hostId}/claim`, {
          key,
          ...(opts.agent ? { agent: opts.agent } : {}),
          ...(opts.title ? { title: opts.title } : {}),
          ...(opts.force ? { force: true } : {}),
        });
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.body.details === "session_live" &&
          !isJsonMode() &&
          typeof err.body.error === "string"
        ) {
          process.stderr.write(red(`Error: ${err.body.error}`) + "\n");
          process.stderr.write(yellow("Tip: pass --force to claim it anyway.") + "\n");
          process.exit(1);
        }
        throw err;
      }
      const { terminal, reused } = result;
      const url = `${client.serverUrl.replace(/\/+$/, "")}/work/${terminal.id}`;
      if (isJsonMode()) {
        outputJson({ terminal, reused, url });
        return;
      }
      process.stdout.write(
        green(reused ? "Already in Optio:" : "Claimed:") +
          ` ${terminal.title} ${dim(`(${terminal.dir})`)}\n` +
          `${url}\n`,
      );
    } catch (err) {
      friendlyError(err);
    }
  });
