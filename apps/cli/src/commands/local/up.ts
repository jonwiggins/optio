import { Command } from "commander";
import { runDaemon } from "../../local/supervisor.js";
import { collectDir } from "../../local/flag-dirs.js";
import { friendlyError } from "../../utils/errors.js";

export const localUpCommand = new Command("up")
  .description("Run the Optio Local daemon (foreground): serve terminals on this machine")
  .option(
    "--no-remote-dirs",
    "Don't let Optio add or remove this machine's directories (use `optio local add|remove` here)",
  )
  .option(
    "--no-session-titles",
    "List this machine's sessions in Optio without their titles, for this run",
  )
  .option(
    "--dir <path>",
    "Also offer this directory, for this run only (repeatable)",
    collectDir,
    [],
  )
  .option(
    "--approve",
    "Approve first launch with execution and remote directory management (unless disabled)",
  )
  .option("--pairing <name>", "Deployment to receive temporary directories and machine name")
  .option("--name <name>", "This machine's name in Optio")
  .action(async (opts, cmd) => {
    try {
      const globals = cmd.optsWithGlobals();

      await runDaemon({
        connection: globals,
        pairing: opts.pairing,
        remoteDirs: opts.remoteDirs !== false,
        sessionTitles: opts.sessionTitles !== false,
        dirs: opts.dir,
        name: opts.name,
      });
    } catch (err) {
      friendlyError(err);
    }
  });
