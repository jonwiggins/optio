# Prompt keywords and goals

In **New work → What**, type a prompt or insert a keyword with an **Add** button.
A highlight marks the words the selected agent can use. Amber means something
needs attention, such as a disabled skill or a command in a task file. The list
below the field explains each highlight. Hover over a keyword button for its
description or click a listed keyword to select it. Warnings never block saving
or change the prompt.

**Library → Prompts** uses the prompt's **Default agent type**. Choose
`claude-code` or `codex` for a check against that owner's workspace defaults.
Leave the field blank for hints about both agents. New work checks the prompt
again with the actual repo, owner, agent and skill overrides.

## Which words take effect?

| Prompt text                          | Claude Code                                                           | Codex                                                  |
| ------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------ |
| `/goal Tests pass on both platforms` | Sets a completion condition when the prompt starts the first message. | Reads the launch prompt as text. Use **Request goal**. |
| `/deploy staging`                    | Invokes the deploy skill at the start of the message.                 | Use `$deploy`.                                         |
| `Use $deploy for staging`            | Use `/deploy` at the start.                                           | Loads the deploy skill into the turn if available.     |
| `ultrathink`                         | Requests deeper reasoning on that turn.                               | Choose a reasoning effort under **Who**.               |
| `@src/app.ts`                        | References the file if Claude can read it.                            | Describe which file to read.                           |

The editor recognizes common built-ins and custom commands. Availability
depends on the CLI version, account, permissions, and interaction mode. Optio
doesn't check other runtimes' command sets. Shell commands use a plain text
field.

- Jobs and Local launches send the prompt directly. Local work uses the
  machine's skills. Optio can't check which ones are installed there.
  Jobs substitute simple `{{param}}` values and leave `{{#if}}` blocks as text.
  Place the command first, before any template markers.
- Repo Tasks and scheduled repo work in pods put the prompt in a task file.
  The agent reads the file after receiving its instructions. A command in that
  file doesn't reach the CLI's command parser.
- A persistent agent receives its initial prompt after its role and notes.
  Slash commands there can't start the message.
- A template may render differently depending on the trigger. The editor checks
  literal words in the template and leaves parameter expansion to the run.

For pod work, **Where → Environment** and the editor use the same
`GET /api/work/environment` response. Switch a skill on or off there to
recheck the prompt. Repo files and machine-local skills can also supply names
outside that list. Codex pods get custom skills and connection notes in
`$CODEX_HOME/skills/<name>/SKILL.md` under the run's own home. Optio supplies
the configured name and any missing description. Single-file custom commands
also become Codex skills. Marketplace skills remain specific to Claude Code.

An enabled connection with a note reserves its skill directory. For example,
a connection named **My AWS** provides `connection-my-aws` and takes precedence
over a custom skill with that name. If two connected names produce the same
slug, each note gets a separate name ending in `--<connection-id>`. The editor
warns when the shorter name would be ambiguous. Renaming a connection or
changing its toggle updates these names.

[Codex limits skill names to 64 characters](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/skills/src/parser.rs).
Optio shortens connection names to fit, including the `connection-` prefix.
If the shortened names collide, Optio reserves space for the full ID suffix.
Codex trims skill names and turns each run of whitespace into one space.
If two enabled custom skills now share a name, Optio leaves both out of the
Codex pod and warns in the editor. Enable just one under **Where → Environment**
or rename one. A connection note still takes precedence over a custom skill.
Codex pods skip oversized custom skills and the editor warns on mentions
of them. Optio omits extra files named `SKILL.md` from Codex skills because
Codex would discover them as separate skills.

## Set a goal

**Claude Code** supports [`/goal`](https://code.claude.com/docs/en/goal)
in print and interactive mode from version 2.1.139. For a direct prompt,
click **/goal** to make the prompt the completion condition. Claude checks
progress between turns. Give a specific outcome, such as
`/goal All tests in the payments package pass and the new migration rolls back cleanly`.

**Codex** handles [`/goal`](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)
in its own composer. For Optio work, click **Request goal** to insert an
editable instruction asking Codex to use its [goal tool](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tools/src/goal_spec.rs).
This replaces a leading `/goal` and keeps the objective. The model must call
the tool. A CLI without goal tools or a disabled feature can leave the request
unfulfilled. To set a goal directly in an interactive Codex session, type
`/goal` in its terminal.

A request to create a goal doesn't extend Optio's turn limits or restart a
finished run. Verify completion from the run's output.

## GPT-6.3 Astra and Persistent

Choose **OpenAI Codex → GPT-6.3-Astra → Reasoning effort → Persistent** under
**Who**. The [Codex 0.177.3 catalog](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/models-manager/models.json)
lists `persistent` as a reasoning effort. Optio passes it through the existing
`agentOptions.copilotEffort` setting to `-c 'model_reasoning_effort="persistent"'`
on a machine and in a pod. The picker only offers it for a model that lists it.
Optio's fallback remains GPT-6.2-Sol. A connected machine can supply its own
model list and defaults. Make sure the CLI and account support the selected model.

[Persistent mode](https://openai.com/index/introducing-gpt-6-3-astra/) can
spend hours on one request and use more tokens. Check your budget and the
run's time limit. It works independently of goals. To keep an agent available
for later messages, choose **Persistent agent** in the work form.

## Verification

Checked Codex CLI 0.177.3 with a temporary home, a loopback Responses endpoint
and no real credentials. The first request from `codex exec` included the
literal `/goal` text. A `$name` mention loaded a synthetic skill from
`$CODEX_HOME/skills`. The CLI accepted Persistent and translated it to the
wire effort `disabled`. Goal tools can be [deferred until discovery](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/ext/goal/src/extension.rs).
See also the [Codex mention parser](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/skills/src/mentions.rs),
[Claude Code commands](https://code.claude.com/docs/en/commands), and
[Claude Code reasoning settings](https://code.claude.com/docs/en/model-config#use-ultrathink-for-one-off-deep-reasoning).
