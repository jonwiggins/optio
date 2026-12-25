import { Command } from "commander";
import { controlCommand, pairCommand, listCommand, grantsCommand } from "./pairings.js";
import { localUpCommand } from "./up.js";
import { localAddCommand } from "./add.js";
import { localRemoveCommand } from "./remove.js";
import { localDirsCommand } from "./dirs.js";
import { localStatusCommand } from "./status.js";
import { localClaimCommand } from "./claim.js";
import { localSessionsCommand } from "./sessions.js";

export const localCommand = new Command("local")
  .description("Run terminals on this machine from the Optio UI")
  .addCommand(pairCommand)
  .addCommand(listCommand)
  .addCommand(grantsCommand)
  .addCommand(controlCommand("pause", "Disconnect one deployment, keeping its terminals running"))
  .addCommand(controlCommand("reconnect", "Resume or reconnect one deployment"))
  .addCommand(controlCommand("unpair", "Remove this local pairing and stop its terminals"))
  .addCommand(localUpCommand)
  .addCommand(localAddCommand)
  .addCommand(localRemoveCommand)
  .addCommand(localDirsCommand)
  .addCommand(localStatusCommand)
  .addCommand(localClaimCommand)
  .addCommand(localSessionsCommand);
