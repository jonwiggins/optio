import { commandPairing } from "../../local/pairing.js";
import { Command, InvalidArgumentError, Option } from "commander";
import type { LocalMachineSessionsResponse } from "@optio/shared";
import { dim, red, yellow } from "../../output/colors.js";
import { isJsonMode, outputJson } from "../../output/formatter.js";
import { printTable } from "../../output/table.js";
import { friendlyError } from "../../utils/errors.js";

function pageSize(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 50)
    throw new InvalidArgumentError("Give a number from 1 to 50.");
  return n;
}

/**
 * `optio local sessions`: the Claude Code and Codex sessions on this machine
 * as Optio sees them (its daemon must be running). `optio local claim <id>`
 * continues one in Optio.
 */
export const localSessionsCommand = new Command("sessions")
  .description("List this machine's Claude Code and Codex sessions, to continue one in Optio")
  .argument("[search...]", "Words in the title, folder, branch, agent or id")
  .option("--host <id>", "The machine to ask (default: this one)")
  .addOption(
    new Option("--agent <agent>", "Only this agent's sessions").choices(["claude-code", "codex"]),
  )
  .option("--scripted", "Also list scripted runs (`claude -p`, `codex exec`)")
  .option("--limit <n>", "How many to list, up to 50", pageSize, 25)
  .option("--cursor <cursor>", "Continue a list where it ended")
  .option("--pairing <name>", "Use this Local deployment")
  .action(async (search: string[], opts, cmd) => {
    try {
      const { pair, client } = await commandPairing(cmd.optsWithGlobals());
      const hostId = opts.host ?? pair?.hostId;
      if (!hostId) {
        process.stderr.write(
          red("Error: this machine isn't paired with Optio — run `optio local up` first") +
            ", or pass --host <id>\n",
        );
        process.exit(1);
      }
      const query = new URLSearchParams({ limit: String(opts.limit) });
      if (search.length) query.set("search", search.join(" "));
      if (opts.agent) query.set("agent", opts.agent);
      if (opts.scripted) query.set("includeScripted", "true");
      if (opts.cursor) query.set("cursor", opts.cursor);
      const page = await client.get<LocalMachineSessionsResponse>(
        `/api/local/hosts/${encodeURIComponent(hostId)}/sessions?${query}`,
      );
      if (isJsonMode()) {
        outputJson(page);
        return;
      }
      if (pair) process.stdout.write("Deployment " + pair.name + " (" + pair.server + ")\n");
      if (page.sessions.length === 0) process.stdout.write(dim("No sessions to show.") + "\n");
      else
        printTable(
          [
            { header: "SESSION", key: "id" },
            { header: "AGENT", key: "agent" },
            { header: "TITLE", key: "title", width: 40 },
            { header: "DIR", key: "dir" },
            { header: "LAST ACTIVITY", key: "at" },
            { header: "", key: "state" },
          ],
          page.sessions.map((s) => ({
            id: s.sessionId,
            agent: s.agent,
            title: (s.title ?? "").slice(0, 40),
            dir: s.dir,
            at: s.lastActivityAt,
            state: s.work ? `in Optio: ${s.work.id}` : s.open ? "open now" : "",
          })),
        );
      const notes = [
        page.hiddenCount && `${page.hiddenCount} more in folders this machine doesn't share`,
        page.missingCount && `${page.missingCount} more in folders that no longer exist`,
        page.titlesHidden && "Titles stay on this machine (--no-session-titles)",
      ].filter(Boolean);
      for (const note of notes) process.stdout.write(dim(String(note)) + "\n");
      if (page.nextCursor)
        process.stdout.write(yellow(`More: add --cursor ${page.nextCursor}`) + "\n");
      if (page.sessions.some((s) => !s.work))
        process.stdout.write(dim("Continue one in Optio: optio local claim <session>") + "\n");
    } catch (err) {
      friendlyError(err);
    }
  });
