import { directoryPairing } from "../../local/pairing.js";
import { Command } from "commander";
import { red, green, dim } from "../../output/colors.js";
import { isJsonMode, outputJson } from "../../output/formatter.js";
import { DirAllowlistError, addAllowedDir } from "../../local/dir-allowlist.js";
import { friendlyError } from "../../utils/errors.js";

export const localAddCommand = new Command("add")
  .description("Add a directory to the Optio Local allowlist")
  .argument("<dir>", "Directory to expose to the daemon")
  .option("--pairing <name>", "Use this Local deployment")
  .action(async (dir: string, _opts, cmd) => {
    try {
      const pairing = directoryPairing(cmd.optsWithGlobals());
      let added;
      try {
        added = await addAllowedDir(dir, { pairing });
      } catch (err) {
        if (!(err instanceof DirAllowlistError)) throw err;
        process.stderr.write(red(`Error: ${err.message}`) + "\n");
        process.exit(1);
      }
      const { path, repoUrl, alreadyAdded } = added;

      if (isJsonMode()) {
        outputJson({ path, repoUrl: repoUrl ?? null, alreadyAdded: Boolean(alreadyAdded) });
        return;
      }
      const suffix = repoUrl ? ` ${dim(`(${repoUrl})`)}` : "";
      process.stdout.write(
        green(alreadyAdded ? `Updated ${path}` : `Added ${path}`) + suffix + "\n",
      );
      if (!alreadyAdded) {
        process.stdout.write(
          dim(
            pairing
              ? "Run optio local reconnect " + pairing.name + " to advertise it."
              : "Run optio local up to advertise it.",
          ) + "\n",
        );
      }
    } catch (err) {
      friendlyError(err);
    }
  });
