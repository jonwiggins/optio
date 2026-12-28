# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- The Optio Agent can run a team of agents. It proposes one plan with each member's goal, agent, place, time limit and acceptance check, and you approve it on one card. **Team** shows who started whom, what each member is doing and what it spent, with Stop on each one and on the whole team. Their reports come back to the conversation. Workspace admins limit agents working at once, levels, spend and time in Settings → Agents → Optio agent. See `docs/agent-teams.md`.
- **See the Claude Code and Codex sessions on your machine and resume one with a click.** **Continue a session** on Work, and on each machine's card, lists them by day with search and filters, including ones started outside Optio; `optio local sessions` does the same in the terminal. It replaces the Claim a session dialog: paste a session id, resume command or transcript path into the search box to continue one that isn't listed. Only sessions that ran entirely in shared folders are listed. Titles come from the agents themselves, never your prompts. New pairings send them unless you pass `--no-session-titles`; existing pairings don't until you run the command the list shows. Machines need the updated CLI.
- **Move a Claude Code or Codex session from your machine to a pod.** "Move to a pod", in Continue a session and on an ended Local session, copies the conversation into a private pod session that resumes it when you write. It shows the repo and branch first and warns about uncommitted changes and unpushed commits, which stay on your machine with the original session. The text of up to 1,000 recent messages is also kept in Optio's database, even after the pod is gone, with only recognized token formats masked; the dialog says so, and whose sign-in the agent goes on with, including a paired machine's. Machines need the updated CLI.
- On iOS, sign in with Google or any other provider the server has turned on, instead of copying an API key. A server that only knows itself as `localhost` works from a phone on the same network. API keys still work, and an older server asks for one.
- Limit Google sign-in to named accounts, personal Gmail addresses included, in Settings → Access → Sign-in.
- On iOS, dismiss a pending Codex question and reopen it with your draft intact. Chat highlights goals and skills. Overview counters open the matching Work filters, with clearer selection and reduced motion support.
- A `dotnet` agent image preset (`optio-agent-dotnet`, amd64 and arm64): the base image plus the .NET 10 SDK (LTS) and the .NET 11 SDK side by side, 10.0.405 and 11.0.101, from Microsoft's release archives checked against the SHA-512s Microsoft publishes for each architecture (the image download check, `scripts/image-downloads.test.mjs`, now takes a pinned SHA-512 per architecture as well as a SHA-256). A repo with a `global.json`, `*.sln`, `*.slnx`, `*.csproj` or `*.fsproj` at its root is detected as `dotnet` with `dotnet test`, also when it has a `package.json` (the base image has Node.js, the `full` preset has no .NET); with any other language it still gets `full`. The offline kit and the Zarf package carry it with the other presets. `docs/image-presets.md` says how to move to a new SDK release.
- `agent.pvc.singleVolume` keeps a repo pod's home and workspace on one claim instead of two, so a node that can attach few disks fits more repo pods. Off by default; existing StatefulSets keep the claims they were created with.
- `OPTIO_WAITING_REPO_POD_RELEASE_MS` lets an operator release a repo pod whose tasks only wait on their pull requests or on a person (`pr_opened`, `needs_attention`), instead of keeping it, and the memory and node room it reserves, running until every PR merges (#1053). Once the pod has been unused for that long, its StatefulSet is deleted and its volume claims are kept; the next run on it, such as a resume after review, CI failure or conflicts, starts it again under the same pod record and continues in the same worktree, on the claims it kept even if `agent.pvc.singleVolume` was switched since. Unset or 0 (the default) keeps today's behaviour. Run-scoped pods are never released.

### Changed

- Work an agent starts now counts toward its team's limits and ends with it. A persistent agent that another agent creates is archived after 24 hours unless you approve keeping it, and a schedule saved by an agent other than the Optio Agent is switched off then, and its run in progress ends. A team that no person started, such as a long-lived agent that starts Jobs, counts its spend over the last 24 hours. Members of a team can only change work they started and message their own team. If your workspace limits the Optio Agent to chosen tools, enable the new Agent teams tools in Settings.
- An agent with no pod secrets of its own can no longer give secrets to work it starts.
- An agent acting on its own can no longer change a person's saved work. It can't edit, schedule, switch on or off or delete it, change its triggers or the saved prompts it uses, give its runs a new prompt, cancel runs it didn't start, or edit, submit, chat with or schedule a person's pull request review. It can still ask for another review, read and run that work, and change work its own team made until a person saves or edits it. Definitions saved before this version have no record of which agent made them, so they count as a person's. Runs of the same Job share what they made. A persistent agent can still change its own schedule and pause itself; its turns are then held to the team spend limit per 24 hours until a person saves the schedule. API keys and your own Optio Agent conversation work as before.
- An agent can't message an agent or run that a team made if it has secrets, connections or a sign-in the sender lacks. Messages to a person's own agents work as before.
- Work an agent's team made and no person approved is switched off when its part in the team ends, also if a person paused it or edited a field. Its page says why; switch it on to keep it.
- What a person stopped or cancelled can't be started again by a later run of the same Job, or by another agent, until a person runs it.
- Putting work that came from an agent team on a schedule always asks a person first, even with confirmations off.

### Fixed

- A PR review is posted once when two people, or a person and an agent, submit it together. If GitHub, GitLab or CodeCommit doesn't answer, Optio gives up after a while, looks for the review on the pull request and otherwise asks a person to check, instead of posting it again. Automatic posting tries once more, a minute or more after a server error (5xx), if the review isn't there.
- Resumed agent runs no longer count earlier turns' cost again. After `--resume`, recent Claude Code reports the cost of the whole conversation, and Optio added that total each time: for Tasks that resumed their agent, PR reviews that continued an earlier run, and older pod chats. Three $0.45 turns were recorded as $2.70 instead of $1.35. A run stopped midway is now counted with the next one that resumes it. Spend already recorded stays as it was.
- An emoji cut in half by a length limit no longer makes a write fail.
- A task or Job run whose pod can't be created is tried again after 30 seconds, then 1, 2, 5 and 10 minutes, and fails after the fifth retry, about 18 minutes in all, also across an API restart. While it waits it says why and when it tries next, as a notice, and Retry (new for a waiting run, on the web and in the API), Run now for a task and Cancel act at once. Waiting for a pod another run is starting spends no retry; waiting for one that nobody is making does, such as a StatefulSet's pod that a quota refuses. A run whose API instance goes away while setting it up starts again at once the first time, and waits like the others when it happens again. The reason shown masks the run's secrets as its logs do, and never quotes a database query. A Job run's `workflow_run.failed` webhook and email are sent once, when it has failed for good, no longer for each failed start. Before, the run was started again at once, over and over, for as long as the trouble lasted. A Redo while a task's pod is being created is no longer undone when the attempt before it fails.
- The "Logged in to Optio" page that `optio login` opens shows its check mark instead of garbled characters. Update the CLI on your machines for this.
- A profile picture that fails to load shows the placeholder icon instead of a broken image.
- On iOS, sending clears the composer and preserves follow-up typing, including when delivery fails. Work keeps the last available rows during temporary outages and identifies sources that failed to refresh. Late sign-in responses no longer affect a different server.
- A repo pod whose creator went away while it waited for the pod (an API restart or rollout mid-create) no longer keeps every run of the repo in `provisioning` forever, retrying "Timed out waiting for pod" every two minutes while the pod runs unused. Its pod record, still provisioning and never named after `OPTIO_STALE_PROVISIONING_MS` (10 min), is provisioned again under the same id: the StatefulSet and its running pod are found again and the record is marked ready. The record is not removed, so the pod's workspace is kept as before. If the cluster refuses that attempt before the pod is waited for (a 503 from the Kubernetes API, for example), the record is left as it was found and the next run of the repo tries again.
- A failed database query is reported as "Database query failed" with its error code. Before, its text and values could be included in API and chat responses, in errors stored on runs and config syncs, and in the API log. An API request that fails unexpectedly answers with a generic message; answers that refuse a request for any other reason read as before.
- Traces of background jobs record a failed job's error by category, as documented, instead of its message.

## [0.30.0] - 2026-12-20

### Added

- Inspect native subagents from Optio Agent, including nested status, reported usage and saved child transcripts.
- Configure Streamable HTTP MCP servers and use Linear’s official service with existing Linear connections. Update agent images alongside the API.
- Map sign-in groups to workspace roles and optionally provision people with LDAP directory sync or SCIM. Automatic organization joining and directory sync start off.
- Choose email or chat webhook notifications with retries. SMTP requires a verified TLS connection. Opt in to ticket updates and GitHub or GitLab bot mentions. Configure comment delivery and a bot account before enabling mentions.
- Set review depth and optionally require auto-merge confirmation. Filter and export audit events. History pruning requires an explicit retention setting.
- Pause new work across a deployment or confirm a separate stop that cancels queued work and ends running sessions. Configure pod policies, shared Git credential scope, credential-use recording and log redaction.

### Upgrade notes

- Configure GitHub Enterprise hosts using `GITHUB_HOSTS` or `OPTIO_GITHUB_HOSTS`. GitHub.com needs no extra configuration.
- GitHub comment filters use RE2 syntax. Update existing `bodyMatches` expressions that depend on JavaScript-only features such as lookahead.
- New and rotated self-secret webhook tokens use salted scrypt verification. Existing tokens continue to work until rotated.

### Fixed

- Choose **Wait for me** on iOS and Android for manual pod chats across supported runtimes with or without a repository. Send the first message after opening the session.
- Skip zero averages when checking analytics for cost anomalies.

## [0.29.3] - 2026-12-18

### Security

- Updated Node.js to 26.15.1 across service images, agent images, development, CI and the offline kit. Rebuild or upgrade images and replace running pods to pick up the patched runtime.
- Updated the GitLab CLI bundled in agent images from 1.91.0 to 1.140.0.

## [0.29.2] - 2026-12-18

### Changed

- The web and iOS subagent pickers show each agent’s status, model, tool calls, token counts, activity span and estimated cost when available. Parent links make it easier to follow nested work, and the web sidebar uses a more compact layout (#1048).

### Fixed

- On iOS, tapping anywhere on a session row in Work, including the timestamp, opens the session. Closing one pane in Duo keeps navigation controls available in the remaining session (#1041).

### Security

- Updated the workspace Vite override to 7.3.8 to address GHSA-p4f5-76q4-ffq7 (#1041).

## [0.29.1] - 2026-12-16

### Added

- Switch between Chat and the live Codex or Claude Code terminal during interactive repository pod turns. Deployments can enable this with `OPTIO_AGENT_TERMINAL=true`. Chat flags native input requests and stalled turns (#1024).

### Changed

- Web sessions now share navigation, pane controls and a workspace layout across work types. Pod conversations use the same chat view as Local sessions (#1019, #1021, #1022).
- Session rows include subagent counts (#1016).
- Updated Node.js in the operations assistant image (#996), OpenTelemetry packages (#999), the Android Kotlin and Compose toolchain and Roborazzi (#1004), and the Node.js setup action in CI (#998).

### Fixed

- Fresh repo pods configure the Git credential helper before the first task fetches from origin (#1012).
- Release verification accepts Helm manifests that omit the optional top-level `mediaType` field and still checks their signed digest (#1009).

### Security

- Updated semver to 7.8.6 in the workspace and the Pi and OpenClaw images to fix a denial of service in version range parsing ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6), #1027).

## [0.29.0] - 2026-12-14

### Added

- Open a terminal beside chat in a repository-backed pod session. Split the view or reconnect to the same checkout. Choose **Start** to send the saved prompt once. If a budget hold or cancellation interrupts startup, copy the prompt back to the draft (#1007).
- Pair one [Optio Local](docs/optio-local.md) daemon with several deployments at once. Give each deployment separate permissions to run commands, manage starting directories or refresh a Claude access token. Pause or disconnect one without stopping work on the others. Existing users approve the `default` pairing on the next `optio local up` after upgrading the CLI (#1008).
- The subagent picker in Work shows each agent’s status, model, parent, tool calls and token usage. The picker supports keyboard navigation and returning to the main session (#981).
- Workspace admins can give each new repository task and PR review a [dedicated pod](docs/pod-scope.md). Choose **One per run** under **Pods → Pod scaling** or set the deployment default with Helm `agent.podScope` or `OPTIO_POD_SCOPE`. Shared pods remain the default (#803).
- Admins can [run setup commands in fresh worktrees](docs/tasks.md) on the default branch. Review worktrees require separate opt-in. A retry that reuses a checkout keeps files such as local dependencies (#989).
- Overview and Ask Optio can [preview an update](docs/update-manifest.md) and explain what still needs attention. Installing updates remains a manual operation (#982).
- Stable releases include a signed manifest for verifying the Helm chart and API and web images. A separate [operation journal](docs/update-operation.md) records approval and recovery state for future assisted upgrades (#985, #988).

### Security

- Repository-backed pod agent sessions refuse to start a shell or an agent when they cannot enforce a repository’s network policy or legacy secret proxy. Chat shows tool activity summaries to keep raw tool inputs and results out of history (#1007).
- When a review is required, auto-merge checks for an eligible reviewer’s explicit approval of the current commit and reads both GitHub checks and external statuses. Review-required GitLab merges stay manual (#983).
- Changing budgets and using MCP to manage reviews require sign-in. You can still inspect accessible reviews and pull request checks with sign-in disabled (#987).
- PR review follow-ups verify who can use the original session and credentials. Choose **Re-review** if Optio cannot verify an older session (#803).

### Changed

- Codex pods no longer offer app-server sign-in. [Migrate saved settings](docs/model-providers.md#migrating-codex-sign-in) to an OpenAI API key or configured provider, or run Codex on a paired machine. Optio stops on unreadable settings. Codex setup and runs no longer require Claude credentials (#992).
- A task or review warns if Claude Code stays open and silent for a minute after a successful result. Automatic stopping is opt-in with `OPTIO_CLAUDE_RESULT_STOP_MS` (#990).

### Fixed

- Expand the [CI badge](docs/pull-requests.md#inspect-individual-ci-checks) on connected GitHub sessions and the primary PR in a coding task to see individual checks. With sign-in disabled, this also works for a private repository that the session knows about even if it is absent from the workspace’s repository list (#984, #986).
- Conflicting MCP server names now stop setup with a clear error that keeps private identifiers out of logs. Resolve the conflict and retry manually (#991).
- When two workspaces register the same repository URL, Work and pod setup use the connections assigned in the selected workspace (#993).

## [0.28.0] - 2026-12-13

### Security

- Repo tasks and PR reviews clear inherited GitHub and GitLab token variables before applying the credentials for that run (#959).
- New generic webhooks in the web UI get a signing key by default. Copy it before saving. After configuring existing senders, admins can [require signatures](docs/trigger-delivery.md#requiring-signatures-across-a-deployment) for all generic hooks with Helm `webhook.requireSigned: true`. Keyless deliveries then return HTTP 401.
- Signed generic webhooks verify the exact HTTP body. Senders must sign the same bytes they send. Optio encrypts existing signing keys at startup and stores only digests of Pylon, Alertmanager, Datadog and Jenkins tokens. See [upgrade and rollback notes](docs/trigger-delivery.md#authenticating-incoming-hooks).
- Optio Local authenticates Claude Code hooks with a separate random token for each terminal. Upgrade the CLI and restart the daemon to use it.
- **Private Job and connection activity is visible only to its owner.** This includes actions by admins, such as deleting a private resource. The action log and activity feed also protect older entries. When a deployment admin deletes a workspace through the cross-workspace grant, the deployment log records who deleted it and the workspace's ID and name.
- **The Optio action log and the activity feed no longer show one workspace's entries to another.** `GET /api/optio/actions` (any member) listed every entry in the deployment: other workspaces' actions, and the deployment's own entries with no workspace, such as `usage.export` from the deployment cost report, `database.restored` and `secrets.key_rotated`. It now lists the caller's current workspace's entries, and the deployment's own only for a deployment admin. The activity feed (`GET /api/activity`) showed every workspace admin, and anyone can create a workspace and be its admin, the deployment's own actions, legacy tasks with no workspace, every auth failure of the deployment's agent and git credentials, and every workspace's pod health events (pod names, repo URLs, crash messages); the system status (`GET /api/optio/system-status`, anyone signed in) listed every workspace's recent pod crashes as alerts. Pod health events now record their pod's workspace (a migration fills it in for pods that still exist) and are shown only in it; auth failures, and anything with no workspace, go to deployment admins only. Job and connection actions, which were logged without a workspace, now record it, and the migration gives existing ones whose Job, run or connection still exists their workspace back; `deployment_settings.update` is now logged as the deployment's. With auth disabled (local development) everything is still shown.

### Added

- Helm can read the passwords for bundled PostgreSQL and Redis from Kubernetes Secrets you already manage. Set `postgresql.auth.existingSecret` or `redis.auth.existingSecret` in your values file (#906).
- **Prompt keywords in New work and Prompts.** Claude Code and Codex prompts highlight commands, skills and modes and flag mismatches with the selected agent or environment. Insert Claude Code's `/goal` or ask Codex to create a goal. Codex pods can now load Optio skills from their run's own home. See [Prompt keywords and goals](docs/prompt-keywords.md).
- **GPT-6.3 Astra and Persistent reasoning effort** are available for Codex. Optio keeps GPT-6.2 Sol as its fallback model.
- **Claim a Claude Code or Codex session you started outside Optio.** Paste the session's resume key (the id in `claude --resume <id>` or `codex resume <id>`, or the command itself) into **Claim a session** on the Work list or on a machine on the Machines page, or run `optio local claim <id>` on the machine, and Optio continues it there as an Optio Local session you can watch and chat with from the web and the apps, earlier conversation included. The machine's daemon finds the session in the agent's own transcripts and resumes it in the directory it ran in, which must be one the machine shares with Optio (the dialog offers to add it). A session that still looks open in another terminal is refused. Close it there and wait at least a minute before trying again. `POST /api/local/hosts/:id/claim`; restart `optio local up` after upgrading the CLI. Claiming into a pod is not supported yet. See "Claim a session started outside Optio" in `docs/optio-local.md`.
- On **Work → Active**, switch between the list and a board of ongoing sessions and runs. Cards move between status columns on refresh, and the board follows your search and filters.
- **New work** has an optional **Compact** view on the web and iOS. Switch at the top without losing the draft. Standard remains the default. The browser and iOS app each remember your choice per account.
- **Run retention: delete old run logs, transcripts and prompts (off by default).** A deployment admin sets it on Settings → Access → Run retention: Keep forever (the default) or Delete after N days (whole days, 1 to 36500). It is deployment-wide: every workspace, private work included. The housekeeping tick then deletes the logs, Local terminal transcripts (subagents' included), session chat and review chat of work that finished more than N days ago, and clears its prompts, results and errors; the run rows, their cost, the state history, a Job run's params and the audit trail stay, and a run whose PR is still open or whose outcome is unknown (`recovery_required`) is never touched, nor is the Local terminal (transcripts, subagents, screen) of a Local task or Job run in any of those states, nor a review's chat while its PR is open. The deployment's config can set it instead (Helm `retention.runLogsDays`, `OPTIO_RUN_LOG_RETENTION_DAYS`) and then wins: Settings shows it read-only and `PUT /api/deployment-settings` answers 409. The chart renders the variable only when the value is set. Changes are deployment-admin only and recorded in the action log. A task whose prompt was removed can no longer be queued again by any path (retry, redo, resume, force-restart, a chat message, bulk retry, Slack, the controller, the PR panel): create a new task instead. See `docs/log-retention.md` (#751).
- **A deployment-wide usage and cost report.** Deployment admins get an **All workspaces** panel on `/usage`: pick a range of whole UTC days (up to 366) and group the usage ledger by workspace, person, repository, model, agent or month, then read the table or download it as CSV. The same report is `GET /api/admin/usage/report` (JSON) and `GET /api/admin/usage/report.csv`; both take the deployment admin role alone, whatever the caller's role in the current workspace, and every CSV download is recorded in the action log. CSV cells that a spreadsheet would read as a formula are prefixed with an apostrophe. See `docs/usage.md` (#758).
- **Deployment admins as admins of every workspace.** Settings → Access → **Admins of every workspace** (`deployment-admins.all-workspaces`; off by default) makes the deployment admins — the group managed under Sign-in → Deployment admins — admins of every workspace, including ones they aren't members of. A deployment admin turns it on there, or the deployment's config sets it (`OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES`, Helm `auth.deploymentAdminsAllWorkspaces`, unset by default): when config sets it, config wins — `GET /api/deployment-settings` reports `source: "config"` with `configEnv`, `PUT` refuses a change with a 409 ("Set by OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES in the deployment config; change it there"), and Settings shows the value greyed out. A role read on every request, never stored as a membership, so removing someone from the group or turning the switch off removes the access. Each workspace's members list shows them with their emails (`deploymentAdmins` in `GET /api/workspaces/:id/members`), its activity log records the days they act there (`workspace.deployment_admin_access`; from the web, the CLI, a token, the controller MCP or a WebSocket), and `GET /api/workspaces` marks the workspaces they reach this way (`viaDeploymentAdmin`). Removing a deployment admin is now logged too (`sign_in.deployment_admin_removed`). Membership, not the grant, still decides whose private secrets a workspace admin may delete. See `docs/sign-in.md` (#766).
- **Expand CI checks on a pull request.** See which jobs failed, which are still running and which passed, with direct links to GitHub and GitLab jobs. Open the CI chip on Pull requests, task and review details, or a session's PR badge.

### Fixed

- The Compact layout keeps fields visible on smaller laptops when the form shows Local or authentication warnings (#960).
- Tasks waiting for plan approval no longer show a failure notice or suggest recovery (#971).
- GitHub token status and replacement use the GitHub login when the profile has no display name (#972).
- On Android, if you lose the connection after approving a request, the app still reminds you to check Work before trying again (#973).
- When a task cannot read the status of an open PR, its log now explains why polling paused, when it will retry and how to resolve common GitHub or GitLab access errors (#975).
- Requeued PR reviews recover their instructions. Manual reviews keep your prompt, even without a PR. Both skip planning mode (#976).

### Changed

- The README shows the current web and iOS workflows. The [software factory roadmap](docs/software-factory.md) describes planned features (#958).
- The [Optio Local guide](docs/optio-local.md) explains how to sign in to Codex on paired machines and in pods. The previous instructions referred to a command the CLI never shipped (#974).
- The [MCP guide](docs/controller-mcp.md) explains which hosts work without authentication, when API keys require sign-in and how to use SSH forwarding (#977).

## [0.27.0] - 2026-12-11

### Security

- The OpenClaw CLI in the agent images uses `css-what` 8.1.0 (pinned in `images/openclaw`'s `overrides`), which fixes three advisories published December 10, 2026 against 8.0.0 (GHSA-4x64-245j-54h4: raw CSS delimiters accepted and re-emitted in selectors; GHSA-2xp8-p559-r942 and GHSA-9j36-46c5-8qff: deeply nested selectors overflow the call stack when parsed or serialized). Rebuild custom agent images to pick it up.
- Known and accepted, not fixed: two more node-tar advisories published December 7, 2026 against the `tar` 7.5.24 pinned under OpenClaw in the agent images (GHSA-5qxq-cgm8-6j7r, GHSA-343g-5v7x-x325: crafted symlink linkpaths make the async extract run out of memory). Both are fixed only in `tar` 8, which breaks `openclaw backup` under OpenClaw 2026.9.2, and no 7.x release fixes them; like the 20 accepted in 0.26.11, they matter only when OpenClaw unpacks an archive from an untrusted source. The OpenClaw image's dependency audit (`scripts/audit-openclaw-image.mjs`) now accepts these 22 and still fails on anything else.
- **The live model list no longer lets anyone force a probe, or read the gateway from its error.** `GET /api/agents/:provider/options?refresh=true` bypassed the cache and probed the provider with the workspace's agent credential (or the deployment's) for any signed-in caller, viewers included. Forcing a fresh probe now takes a workspace admin, as `POST …/options/refresh` already did; anyone else who asks gets the ordinary, cached answer, so the Refresh button in the web, iOS and Android pickers keeps working. A forced probe now runs at most once per credential every 30 seconds (every workspace that falls back to the deployment's credential shares that budget; a refresh inside the window gets the cached list), and a refresh no longer clears every workspace's cached list. When a probe fails, callers get "Couldn't reach the model provider" instead of the probe's own message, which could name the `ANTHROPIC_BASE_URL` gateway; the message goes to the API log, and only a deployment admin gets it in the response (`errorDetail`, shown in the picker's notice). The controller MCP's model list never returned the error.

- **The privileged Docker-in-Docker pod needs the deployment's consent and a working user namespace.** The spec that runs rootful dockerd (uid 0, `SYS_ADMIN`, `SYS_PTRACE`, `NET_ADMIN`, Unconfined seccomp and AppArmor) is used only when the operator sets `dockerInDocker.privileged` (`OPTIO_DIND_PRIVILEGED`); a workspace admin's `allowDockerInDocker` alone still gives the base spec (SYS_CHROOT in a user namespace). Every privileged pod is checked: the runtimes refuse those fields without `hostUsers: false`, the stored Pod or StatefulSet is read back and deleted if the API server dropped the field (a StatefulSet is created at zero replicas so no pod runs before that), and a `userns-guard` init container refuses to start the pod in the node's user namespace. `SYS_ADMIN` and `SYS_PTRACE` are accepted only in a pod with its own user namespace. See "Docker-in-Docker repo pods" in `docs/production-eks.md` (#900).

### Added

- **See the subagents Claude Code and Codex start.** A session's native child sessions are listed under it in the web session rail, and a child opens beside the session in a resizable pane; the iOS and Android apps show the same history and usage from the session's actions, including after the session ends. Each child's usage counts its model calls, input, output and cache tokens, with an estimated API cost where pricing is known. Local sessions get this from the `optio local` daemon, which reads the linked transcripts (restart `optio local up` after upgrading the CLI); pod runs carry the same events in their logs. Existing log retention applies (#941).
- The Optio agent can resume one of your finished Local Claude Code or Codex sessions: the controller MCP's `control_session` tool takes `action: "resume"`, through the same path as the web's **Resume chat** (an open resume is reused rather than a second one started), and session listings say which sessions can be resumed (`canResume`). A running session is refused (send it a message instead); a read-only controller grant gets a 403 (#935).

### Changed

- **The CLI (and `optio local up`) needs Node.js 22.12 or newer; it used to run on Node 20.** It now uses commander 15, which requires Node 22.12. Node 20 reached end of life in April 2026, and 22.12 is the oldest still-supported Node the new commander runs on, so anyone on a supported Node 22 or 24 keeps working. `GET /api/cli/install.sh` (what remote workspaces run to install the CLI) refuses an older Node with a message naming 22.12, `engines.node` is `>=22.12`, and the CLI is built for Node 22. The Codespaces and E2B examples now install Node 24, the active LTS; a remote workspace image of your own needs Node 22.12+. Command-line options behave as before: commander 15's one behavior change, how `--no-*` options get their defaults, only touches commands that define both `--foo` and `--no-foo`, and the CLI has none.
- **Helm: the bundled PostgreSQL is 18, and an existing 16 database is upgraded automatically.** PostgreSQL 18 does its TLS key exchange with the hybrid post-quantum group `X25519MLKEM768` first (`postgresql.tls.groups`, `ssl_groups=X25519MLKEM768:X25519:secp384r1`), so the API's connection to the in-cluster database is hybrid; 16 could only use one classical curve. On `helm upgrade`, a pod that finds a PostgreSQL 16 database upgrades it before the server starts: it dumps it with the pinned 16 image (server on its Unix socket only), restores the dump into a new 18 database, and starts 18 only once the restore succeeded. Roles and their passwords carry over. The 16 database stays in place until the restored 18 one replaces it in one atomic exchange, so a pod killed at any step, or a rollback to the previous chart, finds a database, never an empty data directory; the next start redoes or finishes the step (a dump the 16 database has moved on from since is made again). It needs about twice the database's size free on the volume (it refuses, with the numbers, otherwise), and a file system that can exchange two directories atomically (not NFS). Optio is unavailable while it runs (the API now waits up to 9 minutes for the database at boot instead of exiting); don't roll the chart back or force-delete the pod while it runs (the server and the upgrade containers hold one lock on the volume for as long as they run, so the next pod waits for a force-deleted one to stop; the previous chart's server does not take it, so a force-deleted pod of the previous chart can still write after the dump, and those writes are only in `pgdata-16`). A dump or restore whose temporary server does not come up now says so, instead of blaming a full volume. Settings made with `ALTER SYSTEM` and hand edits to `postgresql.conf` / `pg_hba.conf` are not carried over. Nothing is deleted: the 16 database stays on the volume as `pgdata-16`, and the dump as `pg-upgrade/dump-16.sql`, until you remove them (they hold the secrets sealed under the key of the time and the roles' password hashes: remove them when you rotate the encryption key); `docs/postgres-18.md` has the disk cost, how to free it and how to go back. Take a backup first (`scripts/backup/backup-db.sh --reason pre-upgrade`). To stay on 16, set `postgresql.majorVersion: "16"`; do the same if `postgresql.image` is a custom image of another major version (the upgrade dumps only a 16 database with a 16 image, and refuses otherwise). The PostgreSQL images must have `postgres` on their `PATH` (the official ones do): the chart's checks ask it for its version. `helm upgrade --reuse-values` keeps the previous chart's values and so stays on 16; use `--reset-then-reuse-values` to take the new default. Air-gapped installs: the offline kit and the Zarf package carry both images; a private mirror needs `postgresql.image18` (18.7) as well as `postgresql.image` (16).
- Terminals in the web UI and the `optio local` daemon's screen model move to xterm.js 6 (`@xterm/xterm` and `@xterm/headless` 6.0.0 with the matching fit, WebGL, web-links, Unicode 11 and serialize addons). Keys, links, copy and paste, the WebGL renderer with its fallback, and finger scrolling (of the history, and over programs that track the mouse) work as before. What you can notice: the terminal's scrollbar is xterm.js's own, drawn over the right edge while the pointer is over a terminal that has history; it reserves 14px instead of 15, so at some widths a screen fits one more column (a 390px-wide phone goes from 47 to 48) and the session is resized by that column when the screen takes it. The wheel and trackpad scroll as far as before, in the history and over full-screen programs (Optio keeps xterm.js 5's distances; xterm.js 6 on its own scrolls the history less than half as far per mouse-wheel notch and passes on about a third of a trackpad's small movements). A selection is cleared when the terminal's height changes. Once the daemon is updated, programs that ask whether the terminal supports synchronized output (DEC mode 2026) are told yes, and the web terminal draws such updates in one step.

- The Optio operations-assistant image (`Dockerfile.optio`) is built on Node 26.14.0 (OpenSSL 3.5.9) and the current Ubuntu 24.04 (#931).

### Fixed

- Docker-in-Docker repo pods start dockerd on clusters that restrict nested user namespaces: rootful dockerd in the pod's user namespace with vfs storage, a RootlessKit API stub for moby v29, and a CA bundle from the new Helm value `dockerInDocker.caCert` for TLS-inspecting networks. Agents there run as root inside the user namespace with `IS_SANDBOX=1` (so Claude Code accepts skipping its permission checks) and `HOME=/home/agent`. Needs `dockerInDocker.privileged` (above); such a pod fails when dockerd does not start. Without the gate the entrypoint does what it did before (fuse-overlayfs, and the pod goes on without Docker when dockerd does not start). Thanks ulbi (#900).

- A check run that concludes `neutral` counts as passing, as it does on GitHub, where a `neutral` required check does not block a merge. Code scanners report `neutral` for findings that should not block (the Wiz scanner does for every pull request with an open finding), and Optio counted it as failing: the PR's checks showed "failing", the task ended in `needs_attention` (`ci_failing_needs_attention`) with every check green, and a review set to start `on_ci_pass` never started. With this change such a PR counts as passing everywhere Optio reads the checks: a review set to `on_ci_pass` starts, and on a repo with auto-merge on (outside cautious mode) Optio merges the PR, where it used to stop in `needs_attention`. On a branch without required checks Optio's rule was the only gate. `failure`, `cancelled`, `timed_out`, `action_required`, `startup_failure` and `stale` still count as failing. A task already in `needs_attention` for this reason does not move on by itself after the upgrade; resume it, or merge or close its PR. The PR review page reads the checks through the same rule now instead of a copy of it.
- A repo task whose agent is still working on an open PR (a conflict or CI resume, for example) is no longer flagged for the problems it is fixing, and its repo pod is no longer reaped under it. Review, auto-merge, auto-resume and the needs_attention flag now wait until the agent exits or has been silent for `OPTIO_STALL_THRESHOLD_MS`; a merged or closed PR still settles the task at once. Runs on a local machine are unchanged (#833).
- iOS and Android: a chat message that fails to send stays in the composer. The shared composer cleared its text before the send and never learned how it went, so a network error, a 4xx/5xx or a closed socket lost what was typed in the Local, pod session, task (messages and comments), persistent agent and PR review chats. The text now stays in the field until the send succeeds (the POST resolved, or the frame was written to the socket) and the screen shows the error as before; anything typed while the send was in flight stays after a success, and edits to the sent words are never removed. On iOS a frame sent on a disconnected socket now fails instead of being taken as sent. On Android the persistent agent and PR review chats keep the draft in the screen's ViewModel, so rotating the phone mid-send no longer brings back a message that was delivered. The Optio Agent chat already kept its draft until the server confirmed it.
- Every place that reads a CI check's result now reads it the same way (`classifyCheckConclusion` in `@optio/shared`): `success`, `neutral` and `skipped` pass; `failure`, `cancelled`, `timed_out`, `action_required`, `startup_failure` and `stale` fail. The PR watcher and the reconciler already did. The status a work link's PR badge shows used to count only `failure` and `cancelled` as failing (a `timed_out`, `action_required`, `startup_failure` or `stale` check showed as passing); it now shows them as failing. The badge also now fails a completed check whose conclusion is missing or unknown (it showed as passing), and reads an in-progress check that already reports a failure conclusion as pending (it showed as failing). The pull-request panel's list of failing checks now names a `stale` check run, or one with an unknown conclusion, too; while GitHub's rollup is still pending, the panel shows a PR with such a check as failing (it showed as pending). GitHub workflow triggers (`workflow_failed`) still fire only on `failure`, `timed_out` and `startup_failure`.

- The live model list in the agent pickers uses the deployment's credential. It looked up the deployment's agent credential and `ANTHROPIC_BASE_URL` filtered by the caller's workspace, which a deployment-wide secret never has, so every signed-in user silently got the built-in model list instead of the provider's (#908).
- iOS: the Optio Agent composer clears after a send, and pod session chat no longer shows each message twice (the app sent request ids in upper case and the server echoes them in lower case). Local sessions can be resumed (**Resume chat**) and renamed, and pod sessions renamed, from the app as on the web; a live update of a Local session no longer drops some of its fields (#936).
- The CLI bundle built into the API image (`scripts/build-cli-tarball.sh`, and so `docker build -f Dockerfile.api`) builds again after the move to xterm.js 6: the serialize and Unicode 11 addons are imported by name (#947).

## [0.26.12] - 2026-12-06

### Security

- The CLI and `optio local up` send a login saved by `optio login` only to the server it was issued for (same scheme, host, port and path). A command pointed at another server with `--server` or `OPTIO_SERVER` used to carry the current server's token there; it now uses that server's own saved login, or an explicit `--api-key` / `OPTIO_TOKEN`. Saved logins keep working without signing in again, but another name for the same server (`localhost` for `127.0.0.1`, a port-forward on another port) now needs its own `optio login` (#924).
- The Helm chart's Ingress keeps `/api/internal/*` off the public edge with a path rule to the web, which answers 404, and the web's API proxy no longer forwards those paths. It used an ingress-nginx `server-snippet`, which stock ingress-nginx refuses by default, so the whole Ingress was rejected, and which other controllers ignore. In-cluster callers reach the API service directly and are unaffected. A controller that matches the raw, still-encoded path (possibly an AWS ALB) can still pass an encoded spelling to the API, whose internal endpoints check their own credentials (#926).
- Errors about a `REDIS_URL` that cannot be read name the entry by its position in the list, never by its text, so no part of its password reaches the boot error, the logs or `redis:smoke`. A URL whose credentials cannot be read unambiguously is now refused at boot with that message instead of being half-read and logged: an entry with no host (`redis://`, which used to mean localhost) or an unencoded `@` outside the credentials (for example in a query value). Percent-encode the character (`%40`, `%2C` for a comma) or write the host (#925).
- A restore, drill or `backup-db.sh --download` stops when a dump's `.sha256` exists but can't be read (access denied, network or server error, a failed exec, an empty file) instead of going on "not compared"; only a dump with no `.sha256` at all is still restored unverified. A backup credential that can list the bucket but not read the `.sha256` now gets a 403 refusal where it used to restore unchecked (#927).
- Agent image builds verify every download. The AWS CLI and bun stay on their latest releases, checked against the vendors' signing keys pinned by fingerprint, and must report the version that was looked up and be no older than a floor that only moves up; glab, OpenCode, uv and rustup-init are pinned with SHA-256s for amd64 and arm64, because their vendors publish nothing verifiable; the GitHub CLI and Dart apt keys must match the vendors' published fingerprints. Rebuild custom agent images to pick this up (#920).
- The API warns at startup when `OPTIO_ENCRYPTION_KEY` is not a 64-character hex key (a passphrase, or hex of the wrong length), which Optio stretches with SHA-256 instead of using directly. Nothing changes for existing data (#918).

### Added

- Post-quantum TLS for the bundled stores. The bundled Redis negotiates the hybrid post-quantum group X25519MLKEM768 (Redis 7.4.12 on Alpine 3.22, OpenSSL 3.5), with classical fallbacks (#919); the bundled PostgreSQL 16 does its key exchange on P-384 instead of P-256 (`postgresql.tls.ecdhCurve`, default `secp384r1`; PostgreSQL 16 offers no post-quantum group) (#915). An upgrade with `--reuse-values` keeps the old values: add `--set postgresql.tls.ecdhCurve=secp384r1 --set redis.image.tag=<the chart's tag>` (see `helm/optio/values.yaml`), or upgrade with `--reset-then-reuse-values`.
- `pnpm --filter @optio/api pq:smoke` reports the TLS protocol and key-exchange group each of the API's connections negotiates (Postgres, Redis, Kubernetes, the agent providers, GitHub), and a test guards the defaults. It shows what a connection from the machine you run it on negotiates, not necessarily what the API pod does (#914).
- The API counts the key-exchange group of its own Redis, Kubernetes and HTTPS connections in the Prometheus metric `optio_tls_handshakes_total{leg,protocol,group}` and logs each new combination once. No host, address or URL is recorded; Postgres and LDAP StartTLS connections are not counted (`pq:smoke` covers them) (#922).
- The bundled PostgreSQL can use your own certificate (for example from cert-manager): `postgresql.tls.autoGenerateCert: false` with `postgresql.tls.existingSecret`, mounted by the server, the API and the backup job, as `redis.tls` already could; with `autoGenerateCert: false` the secret is required. Newly generated Postgres and Redis CAs and server keys are RSA 4096 instead of RSA 2048 (Helm can make only RSA or ECDSA P-256 keys); existing installs keep their certificates until rotated. Generating them makes a first install, a rotation or a `helm template` / Argo CD render take several seconds longer. `docs/cryptography.md` gives the key type, lifetime, bring-your-own and rotation steps (#923).
- `docs/cryptography.md` and `docs/pq-readiness.md` give a corrected post-quantum inventory of every TLS leg, the agent pods' tools, the edge (ALB, ingress-nginx) and CNSA 2.0 (#916).

### Fixed

- `scripts/backup/backup-db.sh` and `restore-db.sh` work under macOS's built-in bash 3.2, where they exited 0 having done nothing. A shell error now ends them with status 1 and says where, and Ctrl-C, TERM, HUP or a closed pipe end `backup-db.sh` with 130, 143, 129 or 141 (#921).
- iOS: a long conversation could come to rest on a blank screen after a fast scroll, and only drew again when touched. The transcript now lays out the latest 120 blocks eagerly (earlier ones a tap away), stays at the end through new output, the keyboard, a rotation and a return from the background, and leaves a reader who scrolled up where they were.
- iOS: a request that was only cancelled (its screen went away, a newer refresh replaced it) showed as a red error reading "cancelled". Cancellations are no longer errors anywhere in the app. Error messages are reworded throughout to say what happened and what to do ("You're offline. Check Wi‑Fi or cellular, then try again.", "That session no longer exists", "The server is unavailable. It may be restarting.") instead of raw system text, a screen that could not load shows the failure centred with **Try again**, and the Overview no longer greets you with "Welcome to Optio" when the server can't be reached.
- iOS: the launch "Connecting…" screen was a small grey patch on a black window in dark mode. It is now a full screen with the Optio mark and the server's name, on the same background as the launch screen. Buttons on empty and welcome screens were unreadable in dark mode (white on white); tables in chat no longer alternate with pure black rows.

### Changed

- **iOS: the conversation gets the screen, and wide screens get a workspace.** A session no longer opens under a header block: its identity (runtime, state, title, status and place) is the navigation bar's title, tapping it opens the details (path, usage, linked PRs and tickets, the command), Chat / Terminal is one bar button, and on a phone the tab bar is hidden while a session is open. The composer has a **Hide keyboard** button while you type, dragging the conversation down puts the keyboard away, and drafts are kept per conversation. Replies render headings, lists, quotes, tables and code blocks (sideways-scrolling, with a copy button). On an open iPhone Duo or an iPad, Work is the list beside what is open, and a row's split button (**Open beside**) puts two sessions side by side: equal halves on a Duo, so the seam is the fold, and the list beside both on an iPad in landscape. Folding, unfolding and rotating keep what was open, where you were reading and what you were typing. Toolbar buttons across the app carry titles, every orientation is supported on iPhone, and the Overview's tiles take one row when there is room, so an app built with Xcode 27.1 or later gets the Duo's edge-to-edge layout and side bars with no further change; on iPad the tab bar is now at the bottom. See "Wide screens" in `apps/ios/README.md`. The list beside the panes uses slim two-line rows so a dozen sessions fit where four cards did, and the session title and those rows wrap or shorten instead of ending in an ellipsis. The same goes for labels across the app: names, places, hosts, webhook URLs and the lines under a row's title take a second line rather than being cut off. On a phone too, the Work list and the Overview's sessions use the slim rows, and the Overview's five counts sit in one bar instead of three rows of tiles. The usage limits panel is one card with a line per window (label, bar, percent, reset clock). A new **Usage limits** widget (small, medium and Lock Screen) shows the same numbers. On an iPhone Duo, whose Dynamic Island stands upright, the island drops icons and nouns rather than letting its counts overflow (past 99 they read "99+"). The Android app is unchanged (#911).
- The documentation site's task guides describe the Work form (When, Where, Who, What, Then), and its API reference lists only routes that exist (#928, #929).

## [0.26.11] - 2026-12-05

### Security

- `minimatch` 11.0.10 (pinned in the agent images' Pi and OpenClaw CLIs and for the workspace), for an advisory about its shared matcher cache in 11.0.6 to 11.0.9: an options object with a `__proto__` key could get around the cache's key weighting (GHSA-3924-r96c-gp9w, low). Rebuild custom agent images to pick it up.
- `tar` 7.5.24 (pinned under the experimental OpenClaw CLI in the agent images, which asks for 7.5.22), for an advisory about a non-finite PAX size getting past validation, losing entries on extraction and throwing on re-pack (GHSA-ph3c-p786-j4rp). Rebuild custom agent images to pick it up.
- Known and accepted, not fixed: that `tar` 7.5.24 still has 20 open node-tar advisories (symlink escapes on extraction, PAX header parsing, memory exhaustion; GHSA-25mm-r35j-6hgm, GHSA-mhqm-9wj8-w7r4, GHSA-jmj2-9c5q-vw73, GHSA-hqgx-p3r3-2cfg, GHSA-gvrf-jx37-rjv5, GHSA-6wwr-g865-f46r, GHSA-4pf9-5fpx-xmr6, GHSA-3wwj-8j6r-q339, GHSA-98v3-7xjr-fg83, GHSA-wpwg-r92p-fjjh, GHSA-rgjp-p5j7-w36x, GHSA-qv2w-fc3h-pm27, GHSA-p96f-8xj2-g85p, GHSA-mpg7-vg3p-wc3m, GHSA-ffhw-4r4q-5cwv, GHSA-7c32-79xj-j3jp, GHSA-72fp-85cc-g945, GHSA-xm6h-2993-3ch9, GHSA-9hmx-4f52-v64x, GHSA-9239-v992-p74f). 7.5.24 is the last 7.x release and fixes none of these; the first release that fixes all of them is `tar` 8.0.2, and `tar` 8 breaks `openclaw backup` under OpenClaw 2026.9.2. The dependency audit now accepts exactly these advisories for that one image (`scripts/audit-openclaw-image.mjs`) and fails on anything else; the exception goes when an OpenClaw release works on `tar` 8.0.2 or later. They matter when OpenClaw unpacks an archive from an untrusted source (a backup to restore, a plugin or bundle to install). Optio's API, web, CLI and the other agent CLIs do not install this copy.

### Fixed

- CLI: `optio login --server <url>` and `optio logout --server <url>` now use the server you name. Before, login refused with "No server specified" or signed in to the `OPTIO_SERVER` one, and logout signed out of the current server instead (#905).
- The Helm chart installs with `networkPolicy.enabled: true`, and repos with a restricted network policy get their pod policy: the agent NetworkPolicies no longer list the IPv4-mapped range `::ffff:0:0/96`, which Kubernetes refuses (#903).
- Backups to an S3-compatible store that is not AWS (Google Cloud Storage's XML API with HMAC keys, for one) no longer fail with `SignatureDoesNotMatch`: with `backup.s3.endpoint` set to an endpoint that is not AWS's own, the job's AWS CLI sends checksums only where the S3 API requires one. AWS endpoints keep the CLI's defaults (#904).
- `pnpm check:infra` and the push gate pass with shellcheck 0.12.0, and the Android dev-lab scripts (`emu.sh`, `test-api.sh`, `test-daemon.sh`) and `scripts/offline/make-kit.sh` no longer pipe into `grep -q` under pipefail, which could misreport a match as a failure (SC2337).

## [0.26.10] - 2026-12-02

### Security

- The agent images' Pi and OpenClaw CLIs install `ws` 8.23.0 (they locked 8.22.0 and 8.21.3), the fix for the remote memory-exhaustion denial of service 0.26.9 took for the API (GHSA-37g9-w4hg-h9qr, CVE-2026-140009). Rebuild custom agent images to pick it up.
- `@fastify/swagger-ui` 6.1.5, which fixes a way around the hooks that put `/docs` files behind a login (GHSA-j7qm-jhpc-mj26, CVE-2026-133273). Optio's `/docs` sets neither of the options involved (`uiHooks`, `baseDir`), so it was not affected.
- `glob` 14.0.6 (pinned; it reaches the API through `@fastify/static`), for two advisories about its `ignore` option: ignore patterns were parsed without the brace-expansion limit that patterns have (GHSA-qxr8-q827-836c, CVE-2026-137196), and an absolute ignore pattern was skipped when the root path contained braces (GHSA-c6wh-w8c3-cv3g). Optio never passes `ignore` patterns and does not take the code path that calls glob, so it was not affected.
- `cross-spawn` 7.1.2 (pinned for the API, where it comes with the MCP SDK, and in the agent images' Pi and OpenClaw CLIs), for three advisories about how it escapes commands and arguments for `cmd.exe` on Windows: command injection when spawning batch files (GHSA-ghv9-86vm-4v8m, CVE-2026-137199) or a command that is not a plain program name (GHSA-w3gc-668g-rf8f), and argument injection through backslashes before a double quote (GHSA-m6qr-m48x-3xhh). Only Windows is affected; the API, its pods and the published images run on Linux.
- `minimatch` 11.0.9 (pinned in the agent images' Pi and OpenClaw CLIs and for the workspace's development tooling), for three advisories: compiling a long wildcard pattern took quadratic time in 11.0.0 to 11.0.6 (GHSA-cf2h-pxjq-68xw), `minimatch.escape()` output could match more or less than the literal text (GHSA-c859-jr93-m5j4), and the global pattern cache kept large expansions in memory (GHSA-hqmv-qgp3-jx75). The API, web and CLI were not affected: their only copy, under `glob`, was already 11.0.9, and the other copy served the OpenAPI linter and typescript-eslint. Rebuild custom agent images to pick it up.

### Added

- `OPTIO_PRESERVED_WORKTREE_RETENTION_MS` lets an operator stop a cancelled or failed task's preserved worktree from keeping its repo pod (and the pod's volumes) up forever: once the task has not been updated for that long, the worktree sweep removes the worktree and the idle reaper may scale the pod down. Unset or 0 (the default) keeps today's behaviour; needs_attention, pr_opened and tasks that require recovery always keep theirs. The value is read strictly because it deletes work: a whole number of milliseconds from 60000 (a minute) to 315360000000 (ten years), and anything else (`24h`, `3600`, a larger number) leaves retention off with a warning in the API log. Releasing a worktree gives up whatever in it was never pushed, uncommitted changes and unpushed commits alike: a later retry, resume or restart starts from the repo branch, or from the task's pushed PR branch (#808).

### Fixed

- Sign-in behind an ingress that sends `/api` straight to the API (the Helm chart's ingress and HTTPRoute do): "Sign in with SSO" and every other provider button, the LDAP form, and the setup wizard's first sign-in stopped at `{"error":"Start sign-in from the web app"}`, because the request never passed the web server that creates the browser's verifier cookie. Sign-in now starts at the web's own `/auth/login/:provider`, which no `/api` route captures (#770).
- A task whose PR fails CI is resumed, or flagged for attention, when the PR watcher is the first to see the failure, once per failure and within the auto-resume cap; a review set to start when CI passes starts again for the same reason. Not covered: a reviewer's change request that the watcher sees first still does not resume the task (#812, #843).
- A repo pod whose StatefulSet was deleted outside Optio is created again under the same pod record on the repo's next run, reattaching its retained volume claims, instead of leaving every run waiting or refused with "Pod needs recovery". Only a 404 from the cluster counts as gone; a slow, restarting or failing pod, or a cluster that cannot be asked, is left as before (#835, #845).
- Ticket sync and ticket triggers file tasks in the ticket provider's own workspace instead of routing them through the default one: a provider now belongs to a workspace or is marked deployment-wide. Existing providers stay deployment-wide until an admin assigns a workspace, and Settings marks them as needing one. Adds a migration (#867, #870).
- Connections: the row menu is no longer clipped by the list panel, a click outside no longer discards a half-filled connection form, and testing a connection whose provider has no health check says it can't be tested instead of reporting a failure (#872).
- An error on the Prometheus `/metrics` listener after start-up (for example `EMFILE` on accept) is logged, at most once a minute per error code, instead of stopping the API (#891).
- A browser whose session has ended on the server is sent to sign-in on its next page load, instead of being shown an empty app that says "Invalid or expired session" (#896).

### Changed

- SAML sign-in reads identity-provider metadata with `@xmldom/xmldom` 0.9.12, which accepts only well-formed XML. Metadata that used to be read around its damage is now refused with "The metadata isn't valid XML": text or a CDATA section outside the root element, an end tag that doesn't match its start tag, a bare `&`, a `<` inside an attribute value, an undeclared namespace prefix. A file that starts with a byte-order mark or white space is still read. Stored metadata is read again at each sign-in, so metadata that is not well-formed XML stops SAML sign-in until it is corrected (Settings → Access → Sign-in, or `SAML_METADATA_XML`).
- cron-parser 5.10.6 refuses malformed schedule expressions that 5.10.4 read: a wildcard glued to a value (`0*`, `*/5-`) and `L` glued to a day-of-month number (`15L`). Saving one is refused with "Invalid schedule cron expression or timezone"; a schedule already saved with one stops firing until it is corrected (the API logs "Failed to advance schedule trigger" for it and carries on with the others). Daily schedules at midnight in time zones whose daylight-saving change skips midnight (America/Havana, Asia/Beirut) now fire on the changeover day instead of skipping it.
- OpenTelemetry moves to its SDK 3 line (`@opentelemetry/api` 1.10.0, SDK 3.1.1, `sdk-node` and the OTLP / Prometheus exporters 0.301.2, auto-instrumentations 0.83.1). With `OPTIO_OTEL_ENABLED=true`, the resource on every trace, metric and log gains `os.type`, `os.version` and `service.instance.id` (a new id for each API process; they also appear as labels on `target_info` when the Prometheus endpoint runs next to OTLP). Set `OTEL_NODE_RESOURCE_DETECTORS=env,process,host` to keep the previous set. `OTEL_PROPAGATORS=jaeger` is no longer recognised, and it does not fall back: with `jaeger` as the only value no trace context is propagated at all (no `traceparent` in or out), and in a list it is skipped. Set `OTEL_PROPAGATORS=tracecontext,baggage`, or unset the variable, which means the same. Optio's metric and span names, its `OPTIO_OTEL_*` settings, the `OTEL_EXPORTER_OTLP_*` and `OTEL_BSP_*` variables and the Prometheus endpoint (`OPTIO_METRICS_PORT`, every interface) work as before; nothing changes with telemetry off.
- Dependency updates: undici 8.13.1, jose 6.2.18, the AWS SDK clients 3.1176.0, `@fastify/cors` 11.4.3, `@fastify/swagger` 9.9.5, Recharts 3.11.1 and tailwind-merge 3.7.1.
- The Android app builds with Gradle 9.9.2 (which carries Gradle's four November security advisories), Android Gradle plugin 9.5.3, Compose BOM 2026.11.01 and Robolectric 4.18.1 (#885).

## [0.26.9] - 2026-11-30

### Security

- `ws` 8.23.0 (pinned for the API's WebSockets through `@fastify/websocket`, the Kubernetes client and the CLI's Optio Local daemon), fixing a remote memory-exhaustion denial of service: a peer could flood a socket with pings while not reading, so the automatic pong replies piled up in memory until the process was killed (GHSA-37g9-w4hg-h9qr, CVE-2026-140009). A connection with more than 60 unsent automatic pongs is now closed.

### Fixed

- Codex runs in pods show their messages, tool calls, errors and summary again: the parser reads the `thread.started` / `item.completed` / `turn.failed` events that current `codex exec --json` prints, and takes the run's session id from them (#871, #873).
- A task waiting in "needs you" completes when its PR is merged by hand and fails when the PR is closed, instead of waiting forever (#881).

### Changed

- The combined `optio` image moves to newer builds of its Node 26.13.1 and Ubuntu 24.04 bases (#876).

## [0.26.8] - 2026-11-29

### Added

- OpenCode can sign in with an OpenCode Zen / Go key (`OPENCODE_API_KEY`) for the native `opencode/*` and `opencode-go/*` models: the setup wizard has an option for it, "Signed in with" lists it, and it reaches Repo Tasks, PR reviews, Jobs, sessions and persistent agents. Thanks to kaioenzo (#797).

### Changed

- The default Codex model is now GPT-6.2-Sol (`gpt-6.2-sol`), the default of the Codex the agent images ship, and the picker's "(latest)" label moves to it. It applies where no model was chosen (new work in the form, a Codex review agent with no model saved); work with a saved model keeps it.
- OpenCode Repo Tasks and PR reviews need any one provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY` or `OPENCODE_API_KEY`) instead of both the Anthropic and the OpenAI key, and the run gets every one that is stored. With a custom OpenCode base URL the run is still given none of them, only the placeholder key. `OPENCODE_API_KEY` is an agent sign-in like the Anthropic and OpenAI keys: it is given to OpenCode runs only, is never in a repo pod's shared environment, and cannot be picked as a pod secret or set by a connection. A task with no key and no base URL fails at once with a message naming the keys (#797).

### Fixed

- GPT-5.6-Sol runs are costed at OpenAI's regular price ($5 input, $0.50 cached input, $30 output per million tokens) now that its promotional price ($4 / $0.40 / $20) ends with November 30, 2026. The price table has no effective dates, so GPT-5.6-Sol usage recorded after upgrading and before the promotion ends is over-counted by that difference (25% on input, 50% on output).
- Ticket sync gives a task the workspace and default agent of its repo when the repo is registered in a single workspace other than the default, so the task is no longer hidden from that workspace (#851).

## [0.26.7] - 2026-11-29

### Fixed

- Codex runs in pods that sign in with an OpenAI API key no longer fail with "401 Missing bearer or basic authentication": the stored `OPENAI_API_KEY` is now also handed to `codex exec` as `CODEX_API_KEY`, the variable current Codex reads (#862).
- The Codex model picker offers the GPT-6 models on installs with no paired machine, and an OpenAI API key's model list keeps GPT-6 and later generations. Every model the picker offers is priced, so its runs count in usage and budgets. The default Codex model is unchanged (#863).
- A repo pod that starts after Optio stopped waiting for it (for example once a namespace quota is raised) is put back in service by the next health check, instead of failing every task with "Pod needs recovery" until an admin restarts it. While the pod does not exist yet, a dispatch now waits for it (up to 120s) rather than failing at once (#856).
- With a fine-grained GitHub token, open PRs are reconciled again: when check-runs refuse the token, CI status is read from the commit's GitHub Actions runs. The token needs "Actions: Read", and checks from other CI apps are not visible to such a token (#850).
- Settings → Optio agent now offers Pi as the assistant harness; the API already accepted it (#860).

## [0.26.6] - 2026-11-28

### Fixed

- A pod that needs longer than 120s to reach Running (a node coming up, a large agent image to pull) no longer fails its run or persistent-agent turn: the container runtime now waits as long as `OPTIO_POD_READY_TIMEOUT_MS` says (default 300s), like the API's workload service already did, instead of a fixed 120s (#858).
- On the Docker runtime, pods that are not repo pods (Job pods, persistent-agent pods, Ask Optio sessions) no longer exit at startup: the pod's command now replaces the image entrypoint, as it does on Kubernetes, instead of being passed to `repo-init.sh` as arguments. A custom agent image with its own `ENTRYPOINT` has it replaced the same way (#848).
- Linear tickets: posting a comment, reading comments, reading state and closing an issue work again; the lookup by identifier no longer uses Linear's deprecated `issueSearch` endpoint (#847).
- A Claude token made with `claude setup-token` (no usage scope) no longer raises the "OAuth token has expired" banner; usage just reads as unavailable (#849).
- The model picker asks the gateway for Claude models when an `ANTHROPIC_BASE_URL` secret is set next to `ANTHROPIC_API_KEY` (through the outbound guard; a private gateway host must be allowed in `OPTIO_OUTBOUND_ALLOWED_HOSTS`) (#807).

### Changed

- The combined `optio` image moves to a newer Ubuntu 24.04 base build (#853).
- Android app dependency updates: the Android Gradle plugin 9.5.2, kotlinx-serialization 1.13.0, Robolectric 4.18 and Roborazzi 1.79.0 (#855).

## [0.26.5] - 2026-11-21

### Fixed

- A repo pod whose container restarted no longer lets a run, session terminal or session chat start on the previous boot's readiness marker while its init (packages, dockerd, the proxy CA) is still running: both init scripts now remove the marker as their first step. This ships in the agent images, so it takes effect once they are rebuilt or pulled and running repo pods are recycled (#846).
- Optio Agent's tab strip no longer shows a single tab for one frame when it opens or when you switch sessions (#844).

## [0.26.4] - 2026-11-21

### Fixed

- Starting a run no longer fails with "argument list too long" when its skills, MCP config or other setup files are large: the run's start script now reaches the pod over the exec's stdin instead of as one command-line argument, and the setup files are no longer passed through the pod environment. A single prompt over 128 KiB still fails (#800).
- Runs dispatched together no longer land on the same pod past `maxAgentsPerPod` while the repo (or Job) can still scale out: the pod slot is taken atomically when the pod is picked, and a run waits for a pod that is coming up before sharing a full one (#809).
- A task whose PR merged no longer keeps its repo pod (and the pod's volume) running forever: a completed task's preserved worktree is removed and stops blocking idle scale-down. Pods already stuck this way are released by the first cleanup pass after upgrading. Worktrees of cancelled, failed and needs-attention tasks are kept as before (#808).
- The repository checks out on Windows again: a source file named `nul.ts` (a reserved device name there) stopped `git clone` and `git pull` with "invalid path". It is now `nul-bytes.ts`, and a test keeps such names out of the tree.

### Changed

- Android app dependency updates: the Firebase BoM 35.2.0 (Firebase Messaging 26) and the google-services plugin 4.6.0.

## [0.26.3] - 2026-11-21

### Security

- Next.js 15.5.29 in the web app and the site, fixing three advisories that affect `next` up to 15.5.28: an SVG rejection bypass in image optimization (GHSA-7qx7-33qx-rqx2), HttpOnly cookie exposure through an internal response header on Edge runtime routes (GHSA-f3mh-rxg3-f5g2), and cross-client response injection and disclosure in self-hosted apps that forward fetched responses (GHSA-pc58-hwjq-p385).
- Not an Optio change: the November 2026 nginx advisories ("NGINX2Root", CVE-2026-123007 and others) don't affect Optio's images, which ship no nginx. Deployments behind ingress-nginx or another nginx proxy should upgrade it to nginx 1.30.7 / 1.31.9 or later, or turn off HTTP/2 on it until they can.

## [0.26.2] - 2026-11-19

### Changed

- Work list: queued work shows a yellow status dot instead of the faded purple that read as grey, so it stands apart from running work.

## [0.26.1] - 2026-11-18

### Changed

- Dependency updates: Vitest 5 (with `@vitest/coverage-v8`), Commander 14 in the CLI, `axios` 1.21.1 and knip 6.45.1.
- The CLI rejects arguments a command doesn't take: `optio version extra` is now an error ("too many arguments") instead of the extra being ignored.
- Infrastructure dependency updates: the Android Gradle wrapper (9.9.1) and `azure/setup-helm` (v5.1.0) in the release workflow. Dependabot no longer proposes moving the images off Ubuntu 24.04 LTS.

### Security

- Node.js 26.13.1 (the November 2026 security release: HTTP/2, TLS and HTTP parser fixes, several rated high) everywhere Node is pinned: `.node-version`, the API, web and agent images, and the offline kit. Rebuild or pull the new images and replace running pods to pick it up.
- The dependency audit's temporary exception for picomatch's GHSA-fc5q-39xc-vjpf is removed: GitHub withdrew the advisory on 2026-11-18, so the audit no longer reports it.

## [0.26.0] - 2026-11-18

### Added

- Add repository: with several GitLab servers set up (the saved GitLab host, `GITLAB_HOSTS`, the hosts of GitLab repos already added), the GitLab picker shows a button per server and lists the projects of the one you click. `GET /api/repos/browse` returns `hosts` and takes `host`.
- **Jenkins trigger.** A Jenkins build can start any work — a Repo Task, a Job, a Local automation or a persistent agent's turn. Each `jenkins` trigger has its own URL (`/api/hooks/jenkins/<id>`) and shared secret, takes the Notification plugin's JSON or a Jenkinsfile `post` step, filters on result (`started` / `succeeded` / `failed` / `unstable` / `aborted` / `not_built`), job (with `*` globs) and branch, and hands the build's job, number, URL, branch, commit, parameters and log tail to the prompt. One build result starts one run, however many phases Jenkins reports. See `docs/jenkins.md`. The iOS and Android forms don't offer it yet.

### Changed

- Dependency updates: Fastify and its plugins, `fastify-plugin` 6, `dotenv` 18, the AWS SDK, `jose`, `undici`, `ws`, `axios`, Tailwind CSS, Playwright, ESLint; the Android toolchain (AGP 9.5.1, Kotlin 2.4.21, Gradle 9.9.0); and the GitHub Actions the workflows use.

### Fixed

- A new user's first sign-in creates one `Default` workspace. Parallel first requests each used to create one (or fail with a 500 on the slug); the check and the create now run in one transaction under a per-user lock (#801). Duplicates that already exist are left as they are.
- A marketplace skill that fails to sync says why: the stage that failed, git's own message, and a hint for sign-in, missing-repository and timeout failures, as a visible summary with expandable details instead of a tooltip. Credentials in the source URL are redacted from the stored error and the log, and the list refreshes while a sync runs (#805).
- Repeat jobs keep only their latest finished ticks (10 completed, 50 failed). Eight schedulers kept every tick, which filled Redis until it ran out of memory on small installs; an existing backlog is trimmed as the schedulers tick (#814).
- A repo pod running a PR review is no longer removed by idle cleanup in the middle of the review: running and provisioning reviews count toward the pod's active work (#824).
- The run-home sweep skips directories whose names aren't run ids. One such name used to abort the sweep for that pod and every pod after it (#825).
- An agent session between turns, or before its first message, reads as ready instead of "Lost", and a repo session's turn uses the repo's coding turn limit (default 250) instead of the assistant's 20 steps (#826).

### Security

- The dependency audit accepts picomatch's GHSA-fc5q-39xc-vjpf (a ReDoS on crafted glob patterns) while no patched release exists and picomatch stays in development tooling only; the gate fails again once a fix ships or picomatch reaches a production dependency.

## [0.25.2] - 2026-11-12

### Security

- Pin `hono` 4.13.16 and `@hono/node-server` 2.1.6 (through the MCP SDK, and in the OpenClaw agent image) for GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-qv5m-9pm6-hqp3 and GHSA-jpvv-r467-5p4w.

## [0.25.1] - 2026-11-12

### Fixed

- The PR watcher uses far less of the GitHub API rate limit: GitHub reads revalidate with ETags (unchanged responses come back as 304s, which GitHub doesn't count), and failed tasks stop being polled once their PR is merged or closed.

## [0.24.2] - 2026-11-06

### Fixed

- Usage shows harness and trigger brand icons, with a terminal icon for shell sessions; token totals and input/output breakdowns use K/M/B/T, and cost estimates have one column explanation.

## [0.24.1] - 2026-11-05

### Fixed

- The API image builds again. v0.24.0 was tagged but its API image failed to build, so it has no API image or Helm chart: use 0.24.1, which also carries everything listed under 0.24.0.

## [0.24.0] - 2026-11-04

### Added

- A pin button in a session's header, so you can pin the session you're in without finding it in the rail.
- **Pull requests panel** (#737). `/reviews` becomes a list of every open PR / MR in the workspace's repositories, each with one next action for you and who owns it, grouped into Your move, Agents on it and Waiting. Row buttons send a PR to an agent, open its review, or merge it after confirmation, refusing if the head has moved. See `docs/pull-requests.md`.
- **LDAP and Active Directory sign-in** (#695): bind-and-search sign-in with STARTTLS and private CAs, configured in Settings or Helm, in the browser and the CLI.
- **Remote workspaces through Coder, Codespaces, Daytona and E2B** (#702), paired with Optio Local. Off by default behind a deployment-admin switch.
- **Optional getting-started checklist and in-app guide** (#727). Off by default; Settings → Access → Getting-started guide, `OPTIO_ONBOARDING`, or Helm `onboarding.enabled`.
- **Platform-specific default prompts and optional starter prompts** (#717). GitLab work gets GitLab instructions; starter prompts are seeded on demand by deployment admins or with `OPTIO_STARTER_PROMPTS`; commit trailers are opt-in.
- **GitLab merge requests resume from reviewer feedback** (#691), and **MR pipelines report as CI checks**, with failed-job context and rebase before merging (#698).

### Changed

- GitLab change-request threads must be resolvable and written by the token user, an assigned reviewer or a Developer-or-higher member. Review requests take precedence over auto-merge and unresolved review reads continue to block merging.
- GitLab approval conflicts (HTTP 409) now propagate from `submitReview` rather than silently reporting success.
- A PR's review status reads each reviewer's latest review, as the merge guard does: one reviewer's open change request outlives another's later approval, so the task resumes or asks for attention instead of retrying a merge the guard refuses.
- Review context includes the newest 30 GitHub comments, and issue prompts include the newest 30 comments in chronological order.

### Security

- Workspace scoping, sign-in identity and secret handling hardening (#735): per-workspace prompt defaults, removed-member, request-path and email-trust fixes in sign-in, per-client rate limits, encrypted ticket-provider credentials, and deployment secrets limited to the founding workspace.
- Patched the minimatch and glob advisories.

### Fixed

- The session rail's counts are right on a busy machine. "N need you" (and the tab badge, the favicon, the next-needs-you jump, and Overview's Needs you list) counted finished automation, Job and Task sessions, whose rows stay at `needs_you` after they exit, so it only ever grew; it now counts live sessions, and finished rows stop pulsing. The Sessions count was every session returned, capped at 200; it now counts live sessions. The session list drops old finished sessions at the cap, never a live one.
- The New work form no longer puts your last settings on top of an example you have already clicked. The form opens on "Open a PR" and, once your saved settings load, starts from them; clicking that same example right after the page appeared looked identical to not having touched it, so a slow load could switch Then and Where to your last session's (an interactive session on a machine) under the trigger, branch and prompt you went on to fill in, and save a Local automation instead of a scheduled Task. A clicked example now keeps its Then and Where, and your saved settings only fill its blank options.

## [0.23.0] - 2026-10-29

### Added

- **OpenID Connect sign-in configured in the app** (#694). Settings → Access → Sign-in and the first-run setup wizard take an OIDC provider next to Google: provider presets, issuer discovery, claim mapping (email, name, username, groups), a private CA, PKCE and nonce verification, the client secret encrypted on the row. Linking a first sign-in to an existing account by email is opt-in (`linkByEmail`) and requires the target account's email to be verified; issuer and endpoint URLs must be HTTPS (plain loopback HTTP only outside production), and discovery, JWKS, token and userinfo requests go through the outbound policy with DNS pinning and refuse redirects. The `OIDC_*` environment variables keep working (`docs/sign-in.md`).
- **SAML 2.0 sign-in** (#696): configuration in Settings → Sign-in or through `SAML_*` environment variables, signed-assertion consumer routes, SP metadata, and a 2 MB streaming limit with DNS-pinned, HTTPS-only metadata fetches. Configured stable IDs never fall back to another identity, an email address is required, wrapped assertions and entity declarations are refused, and an unconfigured SAML login is a 404.
- **Gitea / Forgejo and Bitbucket Cloud sign-in** (#697): Gitea through its OIDC endpoint (a verified provider email required, secure URLs only), Bitbucket through its OAuth consumer (the account's Bitbucket UUID is its identity). Both stay off until configured (`GITEA_OAUTH_*`, `BITBUCKET_OAUTH_*`, or Helm `auth.gitea` / `auth.bitbucket`).
- **Deployment feature lists and a workspace-creation policy** (#689). `OPTIO_RUNTIMES`, `OPTIO_GIT_PLATFORMS`, `OPTIO_TRIGGERS`, `OPTIO_TICKET_SOURCES` and `OPTIO_CONNECTION_PROVIDERS` (Helm `features.*`) narrow what a deployment offers; the API, the trigger receivers and the web pickers read the same lists, and `GET /api/features` reports the effective configuration. An unset list offers everything. `OPTIO_WORKSPACE_CREATION=admins` (Helm `workspaces.creation`) limits creating workspaces to deployment administrators, who can override it in Settings → Access → Workspaces; the server enforces it. See `docs/feature-lists.md`.
- **GitLab tokens per host and a signed git credential helper** (#699). `GITLAB_TOKEN_<HOST>` (e.g. `GITLAB_TOKEN_GIT_EXAMPLE_COM_8443`) precedes `GITLAB_TOKEN` at every lookup scope, so one deployment can talk to several GitLab servers; the plain `GITLAB_TOKEN` is now optional. The git credential helper asks the API for a token for the exact host and port named in `GITLAB_HOSTS` (or the wizard's `GITLAB_HOST`, plus `gitlab.com`) under the work owner's signed credential scope, and an unknown host or another port gets nothing. Project and group access-token bots commit under their GitLab identity; `GIT_BOT_NAME` / `GIT_BOT_EMAIL` (Helm `agent.git.botName` / `botEmail`) set one explicitly. See `docs/gitlab-tokens.md`.
- **GitLab repositories, group issues and branch search** (#700). Repositories → Add Repository browses the projects a GitLab token can reach or validates a pasted project URL; the chosen platform is saved with the repo, so a self-managed host no longer needs "gitlab" in its name. Settings → Tickets takes GitLab Issues for a project or a whole group (`group/subgroup`). The work form's branch field searches the repo's own platform. See `docs/gitlab-repositories.md`.
- **CLI `--platform`** (#704): `optio repo add --platform gitlab` picks the platform, and repo output names it.
- **Prometheus metrics** (#707): `OPTIO_METRICS_PORT=9464` (Helm `metrics.enabled`) serves the existing task, queue, pod, worker and webhook instruments at `/metrics` on a separate listener, with or without an OTLP collector. The chart adds a dedicated Service, an ingress NetworkPolicy limited to the monitoring namespaces you name, an optional ServiceMonitor, PrometheusRule alerts, a Grafana dashboard ConfigMap and a `helm test`. Off by default. See `docs/prometheus.md`.
- **Database backups and restores** (#706): `backup.enabled` schedules `pg_dump` custom-format dumps to a PVC or an S3-compatible store, each with a SHA-256 sidecar checked before it is kept, with separate retention for scheduled and pre-upgrade dumps. `scripts/backup/backup-db.sh` and `restore-db.sh` create, copy, list and restore dumps and run restore drills through the same CronJob. See `docs/backup.md`.
- **Offline image builds and dependency kits** (#684): `scripts/offline/make-kit.sh` bundles the images, toolchains and the pnpm store a disconnected build needs, `load-kit.sh` loads them into a private registry, and `build-images.sh --offline` builds from them. Opt-in build arguments (`AGENT_CLIS`, `PNPM_OFFLINE`, `OPTIO_OFFLINE_FONTS`, mirrored base images) and example GitHub Actions / GitLab CI pipelines under `docs/examples/ci/`. Normal builds are unchanged. See `docs/air-gapped.md`.
- **Zarf package and Rancher install form** (#705, `deploy/zarf/`): a Zarf package built from the local chart and files that keeps a deployed encryption key and database passwords across upgrades, plus Rancher questions for the chart (namespace creation included). Ingress TLS is omitted when its secret is empty.
- A session's PR badges wear the PR's state once GitHub / GitLab has answered: grey while a draft, green open, purple merged, red closed. An open PR carries one small mark after its number for how it is going — an amber dot while CI runs, green when it passes (a check once a reviewer has approved), red when CI fails or changes were requested — and the tooltip spells it out ("open · CI passing · approved"). Tickets get the same, quietly: a GitHub / GitLab issue's glyph closes when it is done, a Linear / Jira ticket shows a dot while in progress and a check when done (through the workspace's ticket provider). The web asks `GET /api/work-links/status` once a minute for every badge on the page, with the viewer's own access; the API caches answers in Redis so many viewers cost one host lookup per PR per minute.
- **Twenty more GitHub trigger kinds** (#687). Work can now start when an issue is commented on, edited, reopened or closed, when a label is removed, when a PR is commented on, gets a review, gets new commits, or is closed without merging, when a tag is pushed or a branch created or deleted, when a deployment succeeds or fails, on a `repository_dispatch`, on a Dependabot / code scanning / secret scanning alert, and when a discussion is started or commented on — on the web, iOS and Android, grouped in the form. New filters say who and what: **Written by** (people by default, so an agent's own comment, review or PR push as a GitHub App never wakes it again; bots; anyone), **Never from these users** (nothing those accounts do fires the trigger, whatever the kind — name an agent that works with a personal token here; the trigger's own username is always skipped for comments, reviews, edits and PR pushes), **Only when the author replies** (the reporter answering a triage question, not a bystander), **Comment starts with** (a slash command like `/optio retry`, or a `/regex/i` — one that can't backtrack catastrophically), the review states a submitted review must be in, and the severities a security alert must have. Prompts get `{{commentAuthor}}`, `{{actor}}`, `{{changes}}` (what an edit changed), `{{reviewState}}`, `{{environment}}`, `{{alertSeverity}}`, `{{dispatchType}}` and `{{dispatchPayload}}`. The triage flow — an agent asks for details and labels the issue `needs-info`, the reporter replies, the agent wakes and re-checks — is `events: issue_commented + issue_edited, labels: needs-info, authorOnly`.

### Changed

- "Kill" on a Local session is now "End session" and no longer asks first — ending a process is reversible (resume the chat). Deleting a session (the trash icon in the rail, the session header, and the session card) now asks instead, since that removes its record and transcript.
- A GitHub comment that @-mentions the trigger's username is skipped when that username wrote it (it used to be skipped when the issue's author matched instead, which also dropped other people's mentions on that person's own issues).
- A GitHub trigger saved with no event kinds meant "every kind". Existing such triggers are pinned to the eleven kinds that existed when they were saved (a migration), so the twenty new kinds don't start them on every comment, edit, push to a PR, close, branch and alert. New triggers always say their kinds.
- A GitHub review in state "commented" with no text no longer counts as a review: GitHub sends one around every single inline comment, which already arrives as a PR comment, so a trigger listening for both fired twice.
- A repo sweep removed what nothing used (#716, #714): the pre-Helm `k8s/` manifests, `scripts/agent-entrypoint.sh` and the adapters' `command` field (pods start with `repo-init.sh` and agents run via exec), `optio-tool-executor.ts`, dead web / CLI / site components, the `framer-motion`, `date-fns` and `@opentelemetry/exporter-prometheus` dependencies (the last restored by #707), the `hydratePrReviewPrUrls` shim and the `claudeModel` review metadata, and the Helm `agent.cache.enabled` / `defaultSizePerDirectoryGi` values the API never read. Fifteen docs were corrected against the code. `release/` (where `make-kit.sh` writes multi-GB kits) is ignored by git and Docker, backup dumps land 0600 on their PVC, and the offline kit tests run in CI.

### Fixed

- A Codex session sitting at its prompt read "working" for hours. Codex 0.164+ reports program status over OSC 7501 and keeps reporting `working` after a turn while a `/goal` is active or a background process it started is alive, so a Codex turn boundary now still ends a `working` status (needs-you) and starts a turn; `blocked`, `idle` and `done` stay the program's call.
- Resuming a Local session no longer turns it into a human-started one: the resume keeps the original's title, spawn source, trigger, blueprint and ticket, the two rows point at each other, and the rail, the Work list, and the iOS and Android Work feeds show a chain once, as the latest resume in the original's place. Exiting a resume still goes quiet rather than re-entering the needs-you queue.

### Upgrade notes

- Migrations: `deployment_settings`, `oidc_sign_in_settings`, `local_terminal_resume_lineage`, and `github_trigger_events_pinned` (existing GitHub triggers with no event kinds are pinned to the eleven kinds that existed when they were saved).
- The Helm values `agent.cache.enabled` and `agent.cache.defaultSizePerDirectoryGi` are gone (the API never read them); `features.*`, `workspaces.*`, `backup.*`, `metrics.*`, `auth.gitea` and `auth.bitbucket` are new and default to today's behaviour.
- `scripts/agent-entrypoint.sh` is removed; custom agent images that relied on it should start pods with `scripts/repo-init.sh`.

## [0.22.0] - 2026-10-27

### Added

- **The built-in Redis can keep its data.** `redis.persistence.enabled=true` gives the chart's Redis a ReadWriteOnce volume (`redis.persistence.size`, `redis.persistence.storageClass`) and runs it with an append-only file, so BullMQ's delayed and in-flight jobs and short-lived keys survive a pod restart or a node pool scaled to zero (runs are recovered from Postgres either way). An init container owns the volume for Redis on storage drivers that do not apply `fsGroup`. Off by default; turning it on or off replaces the dataset. See `docs/redis.md`. (#688, thanks @travis-burmaster)

### Changed

- Project instructions for coding agents live in `AGENTS.md`; `CLAUDE.md` imports it and holds only Claude-Code-specific notes.
- Security vulnerabilities are reported through GitHub's private vulnerability reporting for the repository (`SECURITY.md`), not by email.

### Fixed

- **Repo pods could never start under the resource quota.** With `resourceQuota.enabled` (as `values.production.yaml` sets it), Kubernetes rejected every container without its own cpu/memory requests and limits, and tasks sat in `provisioning`. The chart now also renders a LimitRange (`resourceQuota.limitRange`, on by default: 250m / 512Mi requested, 2 CPU / 4Gi limits) that fills them in for every container Optio creates without its own settings — repo, Job, agent and session pods, and the chart's own Postgres init and test pods. `default` is a hard cap per container and counts against the quota's `limits.*`; `docs/production-eks.md` says how to size it. (#685, thanks @travis-burmaster)

## [0.21.0] - 2026-10-27

### Added

- Optio Local reads the agent's own status. The daemon's terminal answers the OSC 7501 Program Status Protocol query (the protocol Ghostty 1.4 ships and Claude Code, Pi and Crush emit), so an agent reports `working`, `blocked` (waiting for permission, a question, or a sign-in), `done`, `error` and `idle` itself instead of Optio inferring them from hooks, bells and silence. The "needs you" queue and the terminal cards, on the web, iOS and Android, say what the agent is waiting for.

## [0.20.0] - 2026-10-25

### Added

- Pi agent support for pod-based tasks, Jobs, persistent agents, interactive sessions, and PR reviews, with isolated credentials and MCP configuration, model selection, streamed results, and session resume. Supports Anthropic, OpenAI, and Gemini API keys; Pi on Local machines is not yet supported.
- Pod sessions discover PR and ticket references in chat and terminal output, persist them, and display searchable badges in the header, sidebar, and Work list.
- Pod-session inline renaming, saved chat drafts, readable ended-session chat history, sending selected terminal text to the agent, and keyboard and mobile terminal scrolling improvements.

### Changed

- Standardize service images, agent images, development, and CI on Node.js 26.12.1, including the October security fixes for CVE-2026-111497 and other advisories. Node images are pinned by multi-platform digest; Ubuntu agent images copy the same runtime. Install pnpm explicitly because Node 26 no longer bundles Corepack.
- Refresh compatible dependency releases, including Fastify, AWS SDK, MCP SDK, React, Tailwind, Playwright, authentication libraries, tooling, and the latest Next.js 15 patch. Keep larger framework migrations and documented agent workaround pins separate.
- The GitHub Pages site prominently links to the repository in desktop and mobile headers, with View on GitHub as the primary home-page action.

### Fixed

- Repository setup and pod-naming helpers preserve dotted repository names (#676).
- Cleanup keeps PR-review worktrees while their reviews are running (#677).
- iOS chat tables render in horizontally scrolling columns.

## [0.19.2] - 2026-10-22

### Changed

- The Work list and a session page load behind skeletons shaped like what is coming — row placeholders with their attribute pills and status chips, and a session header over the dark screen — instead of a "Loading work…" line in the corner.

### Fixed

- A session's PR / ticket badges no longer repeat: the Linear or Jira ticket a session was started for showed as a generic badge next to the agent's own Linear badge for the same issue, and a bare `#1234` sat next to a `repo#1234` PR badge. Badges match by what they name (a Linear / Jira URL goes by its key whatever brand it was stored with), a bare ref gives way to any branded badge of its number, and the API folds the ticket into the session's links so the web, iOS and Android all show one badge per ticket.

## [0.19.1] - 2026-10-22

### Added

- **A queued session on a machine can jump the line.** A session waiting for a free agent slot (the machine's "Agents at once" limit) now opens on a Queued panel with its place in line instead of a terminal stuck on "Connecting", and offers **Move to front** (the next to start when an agent finishes) and **Start now** (starts at once, past the limit) — on the web, iOS and Android, and as `POST /api/local/terminals/:id/front` and `POST /api/local/terminals/:id/start` with `{ "now": true }`. Terminals carry `queuePosition` while queued.

### Changed

- **Agents on your machine skip permission checks by default**, the way agents in pods always have: Claude Code starts with `--dangerously-skip-permissions` and Codex with `--yolo`, whether a person, a trigger, or Ask Optio started the session. The work form's Permissions field (runs on a machine only) still opts into Auto (Claude's classifier; Codex's workspace-write sandbox, new) or Ask first / Codex's own settings. Daemons on the previous release keep their old `auto` default until updated.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Codex runs in pods passed `--full-auto`, which recent Codex releases (0.162+) reject; pods now run `codex exec --dangerously-bypass-approvals-and-sandbox` (the pod is the sandbox). They also no longer hang on "Reading additional input from stdin": the run's stdin stays open for messages, so Codex is started with none.

## [0.19.0] - 2026-10-21

### Added

- **Ask Optio runs in the API pod** by default: a turn is a child process of the API (the API image now carries Claude Code and Codex) instead of a pooled agent pod per conversation. `OPTIO_ASSISTANT_PLACEMENT=agent-pod` (Helm `optio.assistant.placement`) keeps the separate pod; a turn with a repo, another harness, or past `OPTIO_ASSISTANT_IN_POD_MAX` (default 3) running turns goes to an agent pod anyway.
- Machines have an **agent limit** (default 3, on the Machines page): agent sessions that automations, Jobs, Tasks and tickets start past it queue ("Queued") and start as agents finish, oldest first, the way a repo's concurrency limit queues pod tasks. A session you open by hand always starts but counts; shells and plain commands never count. The limit is set on the Machines page on the web, and on a machine's page in the iOS and Android apps (`PATCH /api/local/hosts/:id`).

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- iOS: swiping through a Codex session's terminal scrolls again. Wheel reports carried the bottom-right cell as the pointer, which Codex ignores (it only scrolls over its transcript); Claude Code scrolled regardless.

## [0.18.2] - 2026-10-20

### Changed

- Session sidebar: a running session's row shows a **Kill** button instead of the trash. One click stops the session; once it has exited the same slot becomes the **Delete** trash button. Stopped sessions show the trash straight away.
- Deleting the session you are viewing moves you to the next session in the sidebar (or the previous one when it was last) instead of the landing page.

## [0.17.4] - 2026-10-15

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Session trash buttons stop running sessions and delete them in one click, without a confirmation popup or a separate Stop step. Deletion waits for the session to exit before removing its record.
- Sidebar session actions appear in the order **Trash · Side by side · Pin**, with Pin at the right edge.
- Creating a task while another server queues or starts it no longer returns an error or resets the task to queued.

## [0.17.2] - 2026-10-13

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- PR and ticket badges in work sessions, cards, and the session sidebar can expand to show every link with **+N more**, then collapse again with **Show less**. The controls support keyboard navigation and do not trigger the surrounding card or session link.

## [0.17.1] - 2026-10-13

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Switching between Work sessions keeps the session sidebar and layout mounted while the next session loads, preserving search, scroll position, and sidebar width instead of flashing the normal navigation.
- Session sidebar rows keep their initial recency order while the sidebar is open, so typing and live updates do not move work out from under the pointer. Pinning, new sessions, and the Live / Finished sections continue to update.
- Live updates no longer repeatedly scroll the sidebar back to the selected session while browsing other work.

## [0.17.0] - 2026-10-12

### Added

- **Controller MCP**: agents and external clients can discover, create and edit work, manage schedules, inspect results and logs, and exchange messages with persistent agents and active task/Job agents. Per-run read/manage access, workspace boundaries and authenticated sender attribution apply across all six supported runtimes.

### Changed

- Tasks and Local sessions share **`/work/:id`**, with the full task context, PR/CI status, conversation and terminal in one workspace. Task links follow the current attempt, previous attempts remain selectable, and legacy links preserve split state when redirected.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Watch updates for one user are serialized across API instances so a delayed quiet update cannot overwrite a newer running state or recreate its end timer.
- Local tasks are excluded from the pod stall detector, preserving running work instead of showing a false execution failure.
- Auto-merge defers on CI API errors, rechecks CI before merging, and pins the merge to the checked commit. GitHub and GitLab PRs with no checks remain eligible after a one-minute registration grace period; CodeCommit keeps merging without that delay. No settings changes are required.
- iOS task, Job, and review logs recover missed history after reconnecting, including long outages, without dropping concurrent live rows or duplicating persisted lines. WebSocket connections report ready after the handshake succeeds, and log recovery also covers the first connection.
- iOS app and widget archives report `0.17.0` with the supplied build number. Both include required-reason privacy manifests and use the signing prefix for shared Keychain access. The app declares local-network access and push notifications, and both targets allow user-selected HTTP servers consistently.
- iOS Makefile commands propagate build/test failures and provide explicit archive, export, and TestFlight upload commands. See [the release guide](apps/ios/RELEASING.md) for account setup and device acceptance checks.

## [0.16.0] - 2026-10-11

This version was prepared but not tagged; its changes are included in v0.17.0.

### Added

- **Usage** (`/usage`): a combined people and organization-work leaderboard, token and cost trends, model and repository filters, private activity drilldowns, and monthly organization/person/work budgets. An atomic usage ledger preserves unknown prices, separates reported and estimated costs, and counts Local attempts once. See `docs/usage.md`.
- **Durable trigger delivery**: events are saved before acknowledgment, scheduled occurrences commit with schedule advancement, and retries recover the original run identity. Work → Trigger history shows dispatch outcomes and offers retry for failures. See `docs/trigger-delivery.md`.

- **Scale-out, phase D: Optio Local across API pods, and any number of API replicas** (`docs/plans/scale-out.md` §4, "Several API instances" in `docs/optio-local.md`). A daemon is one socket on one API instance, the host's **owner**, which holds the lease `local-host:<id>` (30 s, renewed every 10 s, held per daemon connection); viewers, REST calls and workers on any other instance reach it over the **Local bus** (`services/local-bus.ts`: one Redis subscriber per instance, started after `listen` and retried with backoff; binary envelopes, so terminal bytes cross without base64; sharded pub/sub in `REDIS_MODE=cluster`, so a channel keeps publish order). Everything for a daemon goes on `optio:local:host:<id>:in`, which only its owner subscribes to, naming the lease holder its sender read; what a terminal's viewers get goes on `optio:local:term:<id>:out`, subscribed only while an instance has a viewer of it, and published only while a viewer is on another instance; answers come back on `optio:local:reply:<instance>`. A viewer on any instance gets the attach snapshot and live output in order and its input, resize and view reports reach the daemon, with the grid arbiter kept by the owner; spawn and kill are acknowledged by the owner: nobody listening counts as offline (a spawn parks, a kill settles the row, as before), while an owner that heard a frame but didn't acknowledge it in 5 s counts as unknown — a spawn stays `launching` and is never sent again (`started` settles it from `launching` or `pending`; the stuck-launching sweep fails it otherwise) — so **a kill through another instance no longer marks the terminal exited while its PTY keeps running, and a spawn no longer parks as host-offline**; dirs, limits and transcript backfill get their daemon's answer relayed back to the instance that asked, in order per host; **a Claude token never crosses Redis**: a token refresh asked on another instance runs entirely on the daemon's instance and only the outcome comes back. "The newest daemon wins" across instances: a new connection seizes the lease and publishes `host-taken`, which only makes the others re-read the lease — a connection gives the host up (without marking it offline) only once its own claim has completed and the lease names another connection, so two daemons connecting at once leave exactly one; frames for a connection that arrive before its claim completes are handled right after it; a disconnect releases only its own connection's lease (one that closed mid-claim gives it back once the claim lands, before the offline mark), and a host is marked offline only while no connection holds one. Online is the lease everywhere: `isHostOnline`, and `getHost` / `listHosts` / `pickOnlineHost` derive `state` from it in the same query (the column stays the last-known state for alerts and the sweep); what a daemon can do is stored on the host row (`local_hosts.capabilities`, new migration) and read off the rows already loaded, so the host list makes no query per host. Every 10 s (one tick at a time, one lease query for every host) each instance reports its remote viewers whose attach has gone out to their owners and checks the owner still holds the host: viewers of a daemon that moved (or whose owner died) are closed with 4503 and reattach, as the clients already do. The liveness sweep is a BullMQ job scheduler (`local-sweep.sweep`) under the `poller:local-sweep` lease, and also marks offline hosts whose lease lapsed and starts terminals parked as host-offline whose host is back; the automatic Claude token refresh window is a lease shared by every instance. **The chart no longer requires `api.replicas: 1`** or forbids autoscaling (the HPA owns the count when enabled; the Deployment omits `replicas` then); rollouts stay `Recreate`. Coverage: `local-bus.test.ts` and `local-relay-cluster.test.ts` (routing, request/reply, handover, claim backlog, ordered relayed replies, owner tasks), `local-bus.int.test.ts` and `local-cluster.int.test.ts` (real Redis and Postgres: two bus instances, lease seized on `host-taken` or at renew, a late acknowledgement sends a spawn once, a close mid-claim leaves no lease, online from the lease), `redis-cluster.int.test.ts` (1000 frames in order through each bus on the three-master test cluster), and `apps/api/e2e/scale-out-local.e2e.test.ts` on three real API servers — a viewer on B streaming a daemon on A, spawn / kill / dirs / limits / input through B, the daemon reconnecting to B, A SIGKILLed while it owns the host, a local Job run started through B, every server agreeing on online state, and two hellos at once on A and B leaving exactly one connection, 20 times over. The e2e Local test clients are shared (`test-utils/e2e/local-fakes.ts`).

- **Scale-out, phase B: agent runs outlive the API process that started them** (`docs/plans/scale-out.md` §1–2, `docs/reconciliation.md` → Attachment). Repo Tasks, Job runs, persistent-agent turns and PR-review runs all start under the run protocol and are streamed through one attach loop (`services/run-attachment.ts`): the attached instance holds a lease on the run (60 s, renewed every 20 s, `attached_by` / `attach_lease_until`), reads the agent's output file from byte 0, replays what earlier attachments stored into its in-memory derivations (PR tool calls, session id, terminal event, the result and auth-failure digest, a command's exit receipt) and stores the rest as log rows **with the consumed offset in one transaction**, so a run that changes hands gets no duplicate line and no gap. No worker keeps a run's whole output in memory any more: each agent adapter reads its result line by line (`createResultParser`). A run's exit and its spend are recorded once (`settleRun`), whichever instance finishes it. When an instance goes away its runs' leases expire; an attach sweep (every 30 s) and the reconciler's new `reattach` action hand them to another instance, which claims each by CAS; a run whose starter went away before its agent started is put back by its kind's own retry (`requeueRun`), and a stall counts only while a run is attached. On SIGTERM an instance gives its runs up at once. Cancel (a task, a Job run, a review, an archived agent's turn) signals the agent's process group from whichever instance takes the request, and a mid-run message to a task is appended to its agent's stdin by the route; the Redis channel only notifies viewers. A boot no longer fails or flags runs in flight. A task or review run is `running` (an agent `running` a turn) only once its agent started. A job that started or claimed an agent and ends without finishing its run (an error while setting it up, a cancel or requeue under it) stops that agent, scoped to its supervisor's pid, while an error once the agent streams (a database or parser failure) only gives the lease up so another job attaches — after three failed attach jobs in a row the run fails and its agent is stopped; every path back to `queued` (a force-redo too) stops the last attempt's agent; a re-attach never claims a run already finished, nor one a job of the same instance holds (`attached_by` names the hold); a review cancelled while its run is set up cancels the run and writes nothing to the review; on SIGTERM a run past its stream finishes settling first (up to 20 s, `OPTIO_DETACH_SETTLE_WAIT_MS`); a fresh start stops a stale supervisor TERM → KILL and moves the old attempt's files aside; a message sent after the agent finished its turn is marked undelivered; a Claude `result` event decides a task's or review's success whatever the process's exit code (other agents keep their failure-signal rule, the exit code unused, as before); a re-attach reads a Job run or turn by what the attempt ran; and a failed, lost or silent run's error carries the tail of the agent's stderr. A pod row a server abandoned mid-creation (still `provisioning` past `OPTIO_STALE_PROVISIONING_MS`, 10 min) is taken over by whoever needs the pool — a persistent agent's pod too, which before waited on it forever — and a waiter waits only until then.
- **Scale-out, phase C2: sessions, glance and skills on every API pod** (`docs/plans/scale-out.md` §3). A pod session's chat turn still runs on the API instance that received the prompt, but its frames now reach a viewer connected to any instance: every instance subscribes once to the **session bus** (Redis channel `optio:session-bus`, `services/session-bus.ts`; after the server listens, retried with backoff, so REST serves while Redis is down) and delivers what arrives to its own sockets, while the instance that published acts on its own message first and skips it when it comes back, so a local viewer never waits on Redis. **Interrupt, end-session and share revocation work across instances**: an interrupt is recorded on the running turn's row (`finished_at` set while the turn is still `running` — no other write produces that), nudged over the bus naming that turn, and honored by the instance running the turn on its next two-second control poll even if the bus message was lost (`watchTurnControl`); a session ended or a share revoked through one instance closes the sockets held by every other one, and the 10 s recheck now also closes a socket whose session has ended. The instance running a turn holds the lease `chat-turn:<id>` (60 s, renewed every 20 s), and recovery — at boot and on every 30 s housekeeping sweep — settles only `running` turns whose lease has lapsed, so a replica booting never interrupts a live turn and a crashed instance's turn is settled within about a minute. The **glance / push bookkeeping** that lived in one process's memory — the last attention state pushed per terminal, the last needs-you and running counts per user, hosts already alerted offline, and the two timers (the Watch's quiet-period end, a snooze's expiry) — is rows in `glance_state` (`services/glance-state-service.ts`), shared by every instance; a terminal's previous attention state is read and replaced in one locked step, so a transition taken by several instances alerts once, an outage is claimed with one insert, and a change that changes nothing writes nothing; timers are due rows fired by whichever instance's sweep claims them (`workers/glance-sweep-worker.ts`, a BullMQ job scheduler with a stable id every 30 s, run under the `sweep:glance` lease, the rows claimed atomically so a timer fires once), up to one interval late; the APNs / FCM one-second Watch coalescer stays per instance (worst case one duplicate push, folded by the collapse id). **Marketplace skills live in the database**: the sync worker writes every file of a synced skill to `installed_skill_files` with the manifest in one transaction, a run spawned on any instance reads them there (`readInstalledSkillFiles`), a `.optio-synced` sentinel row marks a skill synced at its commit (a skill with no files included), a re-sync at the same commit is a no-op, a skill synced before the upgrade (a commit but no sentinel) is due again on the pass the worker enqueues at boot, syncs of one skill collapse into one queued job (`sync-one-<id>`) and overlapping writes upsert, and the clone is scratch under `/tmp` (`OPTIO_SKILLS_SCRATCH_DIR`). The chart's `installedSkillsCache` PVC, volume and mount are gone (the value is ignored; `helm upgrade` deletes the claim — `docs/production-eks.md`).

- **Scale-out, phase A: the foundation for API pods that share one database and runs that outlive them** (`docs/plans/scale-out.md`). Every API process has an id (`OPTIO_INSTANCE_ID`, the pod's name from the chart, plus a suffix new at every boot; `GET /api/health` says which instance answered, to a signed-in request only). One migration adds every table and column the plan's phases build on: the attachment columns on runs (`exec_state`, `exec_pid`, `consumed_bytes`, `attached_by`, `attach_lease_until`, on tasks, Job runs, PR-review runs and agent turns), `leases`, `ws_upgrade_tokens`, `inbound_webhook_deliveries`, `glance_state`, `installed_skill_files`, `ticket_sync_claims`, and one active PR review per PR URL. `services/lease-service.ts` is the one way an instance claims something for a while. The **run protocol** (`packages/container-runtime/src/run-protocol.ts`) is on every container runtime — `startRun`, `attachRun`, `deliverStdin`, `killRun`: a start script launches the agent under a supervisor in its own session in the run's home, with stdin fed from a file through a FIFO until the `__OPTIO_STDIN_EOF__` line, its output appended to `output.ndjson` and its exit code to `exit`; the supervisor writes its own pid file (`<pid> <starttime>`) once its TERM trap is in place, and attach, kill and the pooled start guard trust a pid only when the live process's start time matches it; stdin bytes travel over the exec's stdin (`head -c <n>`), never in a script or its environment; an attach is `tail --pid` from a byte offset; the exec that started a run can go away and any instance can attach later. `tini` is the pods' pid 1 (`images/base.Dockerfile`, every init script), so finished runs are reaped — **the agent images must be rebuilt for the protocol**. The repo-cleanup worker removes the run homes of finished runs from every pod (`run-home-sweep-service.ts`), the backstop for the attached worker that removes them once a run is terminal and consumed (phase B). `buildTaskStartScript` / `buildPooledStartScript` build the start scripts beside the exec scripts the workers still use (they switch in phase B). The fake runtime keeps its pods on disk (`OPTIO_FAKE_RUNTIME_DIR`) and plays a protocol run as a detached process (`fake-agent.mjs`, every event with a `seq`), and `test-utils/e2e/api-cluster.ts` boots N real API servers on one database for the e2e tier: two boot together, one is SIGKILLed, a third joins.

- **Scale-out, phase C1: coordination that holds across API instances** (`docs/plans/scale-out.md` §3). A run's concurrency claim — fewer than the limit running, so take this one — runs under a Postgres advisory lock on the global limit (`claim:tasks`, `claim:workflows`; a repo's or a Job's own limit is counted under it) in one READ COMMITTED transaction (`services/claim-lock.ts`), in place of a mutex one process kept to itself; the count and the compare-and-swap claim run on the lock's transaction (`claimTransitionIn`, `claimWorkflowRunIn`), and what follows the claim (events, webhooks, the reconciler) is registered with `afterCommit` and runs once it commits. A claimer waits for the lock at most 10 s (`lock_timeout`) and otherwise re-queues as when a limit is full. Every periodic sweep (ticket sync, the schedule checker, external PR review, pod cleanup, the PR watcher, the reconcile resync, skill sync, token validation, the config directory) runs on one instance at a time under a lease (`services/poller-lease.ts`), and each is safe to overlap anyway: ticket sync claims each (source, ticket, repo) in `ticket_sync_claims` before creating a task (a claim whose task was deleted, or whose sweep died before making one, is taken over); the schedule checker advances a trigger's `next_fire_at` by compare-and-swap before firing it, so a tick fires once; an external PR review sweep launches only while the review is still the one it saw (none, for a new PR) and treats a lost race or the one-active-review-per-PR conflict as someone else's launch. Repeat jobs are BullMQ job schedulers with stable ids (`services/repeat-jobs.ts`), so instances booting in any order leave exactly one schedule per tick; boot no longer wipes every repeat job, only the hash-keyed ones an older build registered. Inbound webhook deliveries (GitHub, GitLab, Slack, Linear, Jira, PagerDuty, Sentry) are claimed in `inbound_webhook_deliveries` (`services/inbound-delivery-service.ts`) instead of a per-process set and a Redis key; WebSocket upgrade tokens live in `ws_upgrade_tokens`, so a token minted on one instance is accepted by whichever one the browser's upgrade lands on, once; the Optio assistant's one-conversation-per-user rule (30 s lease renewed every 10 s), a user's GitHub token refresh and the config directory's apply are leases (`withLease` takes a `wait` option for the latter two). A GitHub user token is only ever refreshed under its lease — GitHub rotates the refresh token, so two instances refreshing at once would strand one: a waiter re-reads the token the holder stored, the call to GitHub times out after 15 s, a wait that times out uses the stored token while it works and otherwise the PAT, and a refused refresh deletes the stored tokens only while the refresh token is still the one it sent. A skill sync that finds the skill's lease held retries with backoff, and records its result only while the skill's ref and subpath are still the ones it resolved (a compare-and-swap in the same transaction): a sync of the old ref that finishes after a PATCH moved the ref writes nothing, and the skill stays due for the next pass. "Sync now" answers 409 while another instance is applying the directory. A webhook delivery's claim gets one second (`statement_timeout`) before the delivery is accepted unclaimed; an upgrade token's expiry is the database's clock. A housekeeping tick (`workers/sweep-worker.ts`, every 30 s under a lease, `registerSweep` for more) removes deliveries older than a day, expired upgrade tokens and long-expired leases. `docs/production-eks.md` says what stays per pod. Coverage: integration tests drive every claim with two racing callers; `apps/api/e2e/scale-out-coordination.e2e.test.ts` runs two real API servers with auth on — an upgrade token minted on A accepted by B once, one signed webhook delivery posted to both firing once, a due schedule fired once by two sweepers, and one scheduler per repeat job after both boot.
- **Android: every trigger type in the automations and agent trigger sheets.** A Local automation's Add trigger sheet and a persistent agent's New trigger sheet take all fourteen trigger types — GitLab, Jira, Pylon, PagerDuty, Sentry, Alertmanager and Datadog events included, with their event kinds, identity and filters — through the same rows as the New work form (one trigger editor in `core:ui`, `triggers/`). A Pylon / Alertmanager / Datadog trigger's own URL and shared secret are shown once, with copy buttons, right after it is created, in the sheets and in the New work form.
- **Every agent runtime gets the work's MCP servers.** Connections' tools and MCP servers reached only Claude Code (`.mcp.json`) and Codex (`config.toml`); a Job on Gemini, a persistent agent on Copilot, or a Task on OpenCode or Cursor had the connections' credentials and notes but no tools. Each runtime now gets the same servers in the file it reads, established from the versions the agent image installs: Gemini CLI in the user `settings.json` of a `GEMINI_CLI_HOME` of the run's own (the adapter's settings merged in, each server `trust: true`), OpenCode in an `OPENCODE_CONFIG` file merged before the project's own, GitHub Copilot CLI through `--additional-mcp-config @<file>` (`type: "local"`, every tool enabled), and Cursor in the project's `.cursor/mcp.json` with `--approve-mcps`. See `docs/connections.md` → "Which runtime reads which file".
- The per-run files live in one **run home**, `/home/agent/optio/runs/<run id>` (`OPTIO_RUN_HOME`), named after the task, Job run, or agent turn — so a retry lands in the same place — and removed when the run's script exits and again when the task's worktree is cleaned up. Codex's per-run `CODEX_HOME` moves there too; it used to be a random directory that was never removed from the repo pod's home volume.

### Changed

- **One sidebar for the dashboard and sessions.** Local and pod session pages share the dashboard's header, workspace switcher and account menu (`components/layout/sidebar-chrome.tsx`): the Optio mark opens a menu with the dashboard's destinations (keyboard navigable; Escape closes it and returns focus), Settings lives in the account menu instead of a separate footer row, and both session rails draw one header — back to All work, a session count, New session, and a search scoped to the sessions listed. On narrow screens every drawer keeps focus inside it and closes with Escape (`use-sidebar-drawer.ts`).
- **Android: work cards and session headers match iOS v0.15 and the web session sidebar.** Work, Overview and the Machines page draw one card (`core:workfeed`, `ui/WorkRowCard`): the harness logo with a status dot, the name and place, the host or pod and the recency, the status, the trigger and exit condition where they matter, and tappable ticket and PR badges (two at rest, up to eight expanded). The feed keeps a task's PR and the links its local terminal saw, shows each link once, and the Overview's Needs-you section no longer lists a local task twice. Local terminal and pod session headers show the harness, title, location, status, usage and cost together, with a full-width Chat / Terminal switch for local sessions and the link badges scrolling in a bounded area.
- Android trigger rows (automations, agents, the work form's summaries) read one dialect everywhere: `0 9 * * 1-5 · weekdays at 09:00 UTC`, `review requested, mentioned · @octocat · acme/web`, `firing · HighErrorRate · critical`.
- **iOS: real brand marks for PagerDuty, Pylon, Datadog, Alertmanager and AWS.** The four event sources left on SF Symbols (a bell, a life preserver, an ECG line, a dog) show the same marks as the web and Android apps everywhere a trigger is drawn — the New work form's Starts menu, scheduled Task, Job and agent trigger lists, Local automations — and `Brand(url:)` recognizes PagerDuty, Pylon, Datadog and Grafana / Alertmanager links. The Connections hub draws each catalog provider, the new-connection sheet and every connection row with the provider's brand (Notion, GitHub, Slack, Linear, Sentry, AWS, Pylon, PagerDuty) instead of a stand-in symbol; the generic providers (database, filesystem, terminal, HTTP API) keep theirs.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- A Helm release runs its agent pods in its own namespace: the chart sets `OPTIO_NAMESPACE` from the pod's namespace (downward API), and the Kubernetes runtime and the cluster and assistant routes read it (default `optio`), so a second release in another namespace no longer tries to create pods in the first one's. (#671)
- A task, Job run or PR review log view whose socket dropped (its API pod restarted or was replaced) fetches the rows it missed when it reconnects, instead of showing a gap until a reload. (#672)
- A persistent agent's turn is created and held before its pod is made, so an API server that dies mid pod creation no longer leaves the agent in provisioning for minutes: the turn's lease lapses, the turn is halted, and the agent wakes again with its messages still pending. (#673)
- **Session chat frames keep their order in `REDIS_MODE=cluster`.** A broadcast `PUBLISH` reaches subscribers through whichever node took it, so two frames on the session bus could arrive swapped; the session bus (and the new Local bus) publish and subscribe through one choice in `redis-config.ts` (`publishOrdered` / `createOrderedSubscriber`): sharded pub/sub (`SPUBLISH` / `SSUBSCRIBE`, Redis 7) in cluster mode, plain pub/sub in standalone mode (`docs/redis.md`).
- A Local daemon that reconnected while its old connection still looked open (a laptop waking up) left the terminals' viewers on the old connection, frozen: the new connection starts with no viewers, and nothing re-attached them. Their streams are now closed with 4503 so they reconnect to the new connection, as after any host blip.
- The setup-file writer merges a runtime's project config into the repo's own file instead of replacing it (`merge: "json"`), and marks a tracked file it wrote over `skip-worktree`, so an agent's `git add -A` can never commit Optio's MCP servers and their credentials over a repo's committed `.cursor/mcp.json` or `.mcp.json`. The image entrypoint writes `/opt/optio/…` setup files into the agent's home like the pod exec scripts do.
- Connections and providers can no longer set a runtime's config env (`GEMINI_CLI_HOME`, `OPENCODE_CONFIG*`, `COPILOT_HOME`, `CURSOR_CONFIG_DIR`) in a pod, as they already could not set `CODEX_HOME`.
- iOS builds again from a fresh checkout: SwiftTerm is pinned to 1.20.0 in `project.yml`, since 1.99.0 (released 2026-10-08) removed `TerminalView.getTerminal()`, which the terminal theme and the local terminal stream call.

## [0.15.0] - 2026-10-09

### Added

- Search fields now offer a clear button when they contain text. Clearing keeps keyboard focus in the field across the Work list, session rails, Connections, and the connection gallery. (#658)
- The iOS app offers Blade as an alternate app icon. (#661)

### Changed

- iOS Work and Overview attention cards share the web sidebar's harness logos, status dots, location details, and tappable ticket and PR badges. The feed preserves and deduplicates linked tickets and PRs, and Overview avoids listing a local task twice. (#660, #661)
- iOS session headers show the harness, title, location, status, usage, and cost together, with a full-width Chat/Terminal switch for local sessions. Link badges show two links initially and expand to at most eight; expanded header links scroll within a bounded area. (#661)

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Standalone Jobs and persistent agents now honor the existing `agent.nodeSelector` and `agent.tolerations` Helm settings, matching repository workloads. Invalid placement JSON fails provisioning with the variable name. (#659)
- The expired Claude OAuth token banner links to Settings → Integrations, identifies Deployment secrets as the place to replace `CLAUDE_CODE_OAUTH_TOKEN`, and recommends `claude setup-token` for a long-lived replacement. (#662)
- The Settings page gave two elements the `model-providers` id (the Access section wrapped the Model providers card, which already carries it, in a second one), which failed the Playwright model-providers spec.
- The session browser test locates a session row by id so a pin button with the same title cannot make its selector ambiguous. (#655)

## [0.14.0] - 2026-10-07

### Added

- **Pin a session.** A thumbtack appears at the top right of a session card in the sessions rail when you hover (the side-by-side button moves over to make room); click it and the session goes solid-pinned to the top of the list, where it stays until you unpin it. Pins are kept on the server (`POST` / `DELETE /api/local/terminals/:id/pin`, `pinnedAt` on the terminal), so every session list — the rail, the Work list's terminal rows, the iOS and Android apps — puts pinned sessions first.

- **Pick the sign-in an agent runs with.** The Who section's new "Signed in with" row lists every credential the work may use — the organization's stored sign-in secrets of the agent's known names (Anthropic API key, Claude OAuth token, OpenAI key, Codex app-server, Gemini key, GitHub token for Copilot, Cursor, Groq, OpenClaw), your own, and the Amazon Bedrock providers that serve the agent — with the one a run uses by default marked, and a `+` that stores a new one (checked with the service first where it can be) for the organization (admins) or just for you. The web, iOS and Android forms keep the pick as `agentOptions.credential`; Repo Tasks, Jobs and persistent agents then run with that value and the auth mode it implies, over the deployment's default. Work on a machine keeps the machine's own sign-in. `GET /api/agents/credentials`, `POST /api/agents/credentials`, `POST /api/agents/credentials/verify`.

### Changed

- **iOS: the New work form is at parity with the web's.** It creates through `POST /api/work` like the web, so the row and its trigger are written together and a rejected trigger leaves nothing behind; it checks an event trigger before submit (a kind must be picked; review requests, mentions and assignments need your username; a Slack channel id) and points at the gap in its sentence; recurring work can name each run with the trigger's `{{param}}`s; an automatic name ("Job 12") is bumped and retried on a clash; the Terminal example (a plain shell on your machine) and command runs (a terminal that runs and exits, in a pod or on a machine) are offered; a persistent agent can have a repo and a pod session needs Claude Code, as on the web; a Pylon / Alertmanager / Datadog trigger's URL and secret are shown once, with copy buttons, when it is created; and Cancel asks before discarding a filled-in form.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Clicking a session no longer moves it in the sessions list.** Lists order sessions by when you last typed into them, but the server counted every byte the browser's terminal sent as typing — including the focus report a click produces when a program such as Claude Code has focus reporting on, mouse reports, and the emulator's own answers to the program's queries — so opening or clicking a session jumped it to the top. Only keystrokes count now (`isTerminalTyping` in `@optio/shared`).
- **OpenCode runs again (#585).** `opencode run` waits for stdin to close before it starts, and the pod exec that launches an agent hands it a pipe that never closes, so every OpenCode Task hung before its first model call; every launch path (the Repo Task worker, the pooled Job / agent command, the image entrypoint) now closes stdin. OpenCode 1.x writes one JSON line per part (`text`, `tool_use`, `step_finish`, each with a `sessionID`), none of which the log parser knew, so a finished run had no session, no text or tool entries and no cost, and was recorded as having produced no output; the parser and the adapter read those shapes (captured from 1.14.20). A Job or persistent agent on OpenCode could not start at all: the pooled pod looked up the literal secret name "ANTHROPIC_API_KEY or OPENAI_API_KEY" and ignored `opencodeBaseUrl`; it now takes any one provider key, or none with a custom base URL, and forwards the base URL to the run.
- OAuth callback URLs on split-origin deployments: the API builds them from `PUBLIC_API_URL` (the browser-reachable API origin, which the chart's `web.publicApiUrl` sets and `values.yaml` now documents) before `PUBLIC_URL`, so a NodePort install or an API on its own host no longer registers a localhost or web-origin callback. The value is origin only; a trailing `/api` is tolerated. The chart passes it to the API only when set explicitly, keeping the web's NodePort fallback (`http://localhost:<nodePort>`) out of the API's callbacks, and no longer emits the unread `OPTIO_AGENT_PVC_STORAGE_CLASS` and `OPTIO_AGENT_PVC_SIZE` (the API reads `OPTIO_HOME_PVC_*`). Supersedes #539 and #581.
- Viewers no longer see "New work" on the web and iOS (Overview, the Work list and its empty state, the session rails, the dashboard panels, the Machines page); `/work/new` tells them the role is read-only instead of showing a form the server rejects on submit. Android already hid it. An unknown role, as on auth-disabled installs, still sees everything.
- Optio Local: a regression test pins that a terminal's "Last output" preview keeps the spaces of a TUI that places words with cursor moves (Claude Code). Previews stored before the daemon read them off the screen model (September 2026) can still read as "yetcoverapersistentagent"; a daemon from before then needs a restart.

### Security

- **Outbound URL guard.** Every URL a person typed that the API itself fetches — outbound webhooks, Slack notifications, ticket providers, and now connection health checks and the setup wizard's GitLab check — is vetted the same way (`@optio/shared/ssrf`, `apps/api/src/utils/outbound-url.ts`): http(s) only; the host name and every DNS answer classified; loopback, link-local (cloud metadata), multicast and reserved addresses and the metadata host names always blocked; private ranges and internal-looking names blocked by default. The API now connects to the vetted addresses only, so a DNS answer cannot change between the check and the connect, follows at most five redirects and vets each hop (credentials dropped when the origin changes), and reports a readable, secret-free reason: `blocked: host resolves to a private address (10.0.0.5); set OPTIO_OUTBOUND_ALLOW_PRIVATE=true or list it in OPTIO_OUTBOUND_ALLOWED_HOSTS`. `OPTIO_OUTBOUND_ALLOW_PRIVATE=true` (Helm `outbound.allowPrivate`) allows private ranges for in-cluster APIs; `OPTIO_OUTBOUND_ALLOWED_HOSTS` (Helm `outbound.allowedHosts`) lists host names, `*.suffix` names, IPs or CIDRs that are always allowed. `OPTIO_ALLOW_PRIVATE_URLS=1` still turns the guard off entirely (local dev only).

## [0.13.0] - 2026-10-07

### Added

- **Five new event triggers — GitLab, Jira, Sentry, Alertmanager (Prometheus / Grafana) and Datadog** — on every kind of work (a Job, a scheduled Task, a Local automation, a persistent agent), in the New work form, the Local automations editor, and the iOS and Android apps. GitLab (`/api/webhooks/gitlab`, `GITLAB_WEBHOOK_SECRET` as the webhook's secret token) mirrors GitHub: review requests, @-mentions, assignments, MRs opened and merged, issues opened, labels, pushes, releases, and pipelines passing or failing, filtered by project, branch and label. Jira Cloud (`/api/webhooks/jira`, `JIRA_WEBHOOK_SECRET`, `X-Hub-Signature`) fires on assignment, mentions (wiki markup and ADF), new issues, comments, transitions and labels, filtered by project, label, issue type and status, with the same `ticket*` params as a ticket trigger. Sentry (`/api/webhooks/sentry`, `SENTRY_WEBHOOK_SECRET` = the internal integration's client secret) fires on issues created, regressed, resolved, assigned or archived, on issue alert rules, and on metric alerts, filtered by project, environment and level. Alertmanager and Datadog can't sign, so — like Pylon — each such trigger gets its own URL (`/api/hooks/alertmanager/<id>`, `/api/hooks/datadog/<id>`) and shared secret, shown once on create and taken as `X-Optio-Secret`, a Bearer token, or a basic-auth password; an Alertmanager trigger fires once per alert group (firing / resolved, filtered by alert name, severity and receiver, every alert's labels and annotations as params), and a Datadog trigger on monitor transitions (triggered / warning / no data / recovered, filtered by priority, tag and monitor), with a payload template to paste into the Datadog webhook.
- **GitHub triggers now cover the repo, not only PRs and issues:** pushes (branches only, with `branches` globs like `release/*`), published releases, workflow runs passing or failing (and external check suites, counted once), PRs merged, and labels landing — plus `branches`, `workflows` and `labels` filters and the matching `{{params}}` (`commits`, `compareUrl`, `sha`, `tag`, `workflow`, `conclusion`, `labels`, …). "CI failed on main" and "a release was cut" can start work.
- Ticket triggers offer GitLab as a source in every picker (the sync itself already supported it, as it did Jira). Config-as-code manifests take every event trigger type under `when`.

### Changed

- Trigger validation, secret minting and the create response are shared by every self-secret type (Pylon, Alertmanager, Datadog): `WorkCreated.trigger.secret` is returned once for any of them, and the Pylon secret dialog is now the one secret dialog with per-provider instructions.
- Helm: `webhook.gitlabSecret`, `webhook.jiraSecret` and `webhook.sentrySecret` set the new receivers' secrets.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- The Redis Cluster pub/sub integration test and `pnpm --filter @optio/api redis:smoke` judge pub/sub by the message arriving. Both looped until `PUBLISH` counted a subscriber, but in a cluster that reply counts only the subscribers on the node that took the command, so it is 0 for a delivered message more often than not, and the test timed out in CI.

## [0.12.1] - 2026-10-06

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Tasks and scheduled Tasks created without an explicit branch start from the repo's configured default branch instead of `main`, so a repo whose default branch is `master` no longer crash-loops its pod on a missing `origin/main`. The New work form sends a blank branch as "the repo's default". A failed exec into a pod now reports why (for example `exec into pod "…" failed: Unexpected server response: 500`) instead of `[object Object]`, and every worker records a readable message for failures that are not Error objects. (#643)
- Settings → Code review lists the same live models as the agent and repo pickers, keeps a saved model the list does not offer selectable, and the API accepts a review model the live list offers, such as the newest Claude id, for the workspace default and for a repo. (#644)

## [0.12.0] - 2026-10-06

### Added

- **Redis Cluster and Amazon ElastiCache Serverless support.** `REDIS_MODE=cluster` (Helm `externalRedis.mode: cluster`) connects every queue, worker, pub/sub channel and the rate limiter through one `ioredis.Cluster` client with TLS and authentication, and places every BullMQ queue under a hash-tagged key prefix (`OPTIO_QUEUE_PREFIX`, default `{optio}`) so multi-key queue operations never fail with CROSSSLOT. Standalone mode and its `bull` prefix are unchanged, so existing installs keep their queued work. The chart rejects cluster mode with the bundled Redis or without a hash-tagged prefix.
- `pnpm --filter @optio/api redis:smoke` exercises a target Redis before a deployment is pointed at it: connectivity, eviction policy, queue processing, delayed and retried jobs, schedulers, pub/sub, and cross-slot scans. A new [Redis guide](docs/redis.md) covers ElastiCache Serverless setup, its command and eviction behavior, capacity alarms, and troubleshooting.
- Integration and pipeline e2e coverage against a real three-master Redis Cluster: enqueue, retries, delayed and scheduled work, cancellation, pub/sub, and recovery after every connection is killed.

### Changed

- The API logs the Redis mode, nodes and each node's eviction policy at boot, warns when queue keys could be evicted, and continues when no policy is reported (ElastiCache Serverless is fixed at `volatile-lru`, which never evicts queue keys). Shutdown closes the shared Redis clients.
- Task message publishing reuses the shared Redis connection instead of opening one per message, and agent-options cache invalidation deletes keys one at a time so it works on a cluster as well as a standalone server.

## [0.11.2] - 2026-10-06

### Changed

- README and product site now lead with a visual tour of Work, session panes, workflow triggers, native iOS and Android apps, and Apple glance surfaces. Production installation docs use existing Secrets and the supported single API/web replica.
- iOS Work widgets use a clearer count-and-session layout, real runtime logos, adaptive rows and quieter saved-work counts. The Start widget makes its confirmation and started states explicit. Lock Screen accessories distinguish waiting, running, offline and all-clear states.
- Live Activities use status symbols, readable action contrast and runtime marks, while retaining Reply, Later, Resume, Retry and PR links. Stale activities show their last update time.
- The web session’s “Terminal here” action is icon-only, with a descriptive tooltip.
- Session sidebar cards have equal left and right spacing, with a thin overlay scrollbar near the edge and a separate resize target on the divider.
- Web, iOS and Android status colors use purple for working, green for needs-you, grey for finished or dead sessions, and yellow for problems. Widgets, Live Activities and the Apple Watch Smart Stack share this palette. Web session harness logos are larger and sit directly in the sidebar without a surrounding tile.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- iOS session usage pills match the agent runtime. Codex sessions use their machine’s Codex limits, and shells and other agents no longer show Claude usage.
- The session sidebar's resize target stays inside the sidebar, so it no longer intercepts mouse input or text selection at the terminal's first character.

### Added

- An idempotent local example catalog with paused workflows for all nine trigger types, sample history, recorded sessions, and reproducible web/native screenshot tooling. Public captures use a separate fake-runtime demo instance.
- A dedicated Apple Watch Smart Stack layout for mirrored Live Activities (iOS 18 / watchOS 11 and later), with the priority session and one contextual action. iOS 17 retains its existing Live Activity support.

## [0.11.1] - 2026-10-06

### Changed

- **Local Sessions now follows the web redesign.** A clearer session list separates names, directories and machines; a slim session header brings controls beside the title while retaining usage and account limits. Headers and sidebar rows identify the agent harness or trigger with its own icon. Chat gains distinct message styling, an aligned composer and a jump-to-latest control that reaches the actual bottom. Resizing, thin native scrollbars, terminal shortcuts and view-local pane groups remain available.
- Session logos retain their brand colors, sidebar rows show the trigger separately, and Local sessions use one reconnect notice for host and browser connection issues.

### Added

- Codex Local sessions report tokens and estimated API-equivalent cost, including cached input, cache writes, model changes and known long-context/Fast rates. Repeated usage snapshots are counted once; unknown model prices stay unavailable. The updated Local daemon supplies live totals and usage when backfilling recorded conversations.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Local and pod terminals fill their panes without an extra black inset around the screen; shared-screen scaling uses the full available width.
- Equal-sized terminal viewers recognize the same grid when header and status-strip heights fall on fractional pixels, avoiding a false “Sized for another device” banner.

## [0.11.0] - 2026-10-06

### Added

- Open a terminal beside a session in the same local directory or pod workspace. Multiplexed sessions appear as nested sidebar rows; grouping belongs to the current view and leaves other devices independent.
- Expiring, revocable session collaboration links for signed-in organization members, including shared terminal/chat control.
- Session recovery status and durable chat request receipts; terminal reconnection through tmux.
- Existing Kubernetes Secret references for managed database, Redis, encryption and OAuth configuration, with an EKS deployment guide.

### Changed

- **A consistent web experience.** Refined headers, cards, forms and empty states extend the Overview and Work design language to detail screens, Reviews, Inbox, Library and Settings. Prompts and repositories gain search; long lists and filters fit narrow screens.
- **A more usable pod Sessions workspace.** Chat and terminal share a compact header and calmer controls. Narrow windows switch between the two without restarting connections; desktop splits support dragging, keyboard resizing and a saved width. Chat drafts survive a reconnect and the model selector now updates the actual chat model.
- **Settings with a place for everything.** Section navigation for deployment and workspace settings keeps unsaved forms mounted. Prompt, run and dependency dialogs use native modal focus handling, Escape dismissal and consistent surfaces.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Release service images report their release version instead of `dev`, so version checks work after deployment.

### Upgrade notes

- Deploy matching API, web and agent images; pod terminals now require `tmux`. Back up PostgreSQL, the existing encryption key and needed workspace volumes before upgrading.
- Legacy shared pods are not reused as isolated pools. Recreate old interactive sessions before sharing, and save any uncommitted work first. Legacy deployment-wide Git helper credentials are rejected by default.
- Production uses one combined API/web replica with Recreate upgrades. See [the EKS guide](docs/production-eks.md) and [security review](docs/security-review-2026-10.md) for recovery behavior, credential boundaries and retained storage.

### Security

- Partition agent pods, persistent homes and caches by workspace, owner and execution purpose/access profile; give interactive sessions dedicated pods.
- Replace deployment-wide Git credential helper keys with scoped keys and separate agent service accounts from API permissions.
- Preserve interrupted work and require inspection before replaying uncertain executions; enforce one combined API/web replica with Recreate upgrades.

## [0.10.2] - 2026-10-06

### Added

- **Resize the session sidebar.** Drag its edge between 200 and 440 pixels, with a smaller maximum on narrow windows. The width is remembered, double-click resets it, and arrow keys resize it when the handle is focused. The mobile drawer keeps its original width.

### Changed

- **Clearer iOS widgets and Live Activities.** Prominent needs-you and running counts, more breathing room, clearer status rows, and a refreshed Start widget retain the existing session links, reply, snooze, retry, resume, and PR actions.
- **A slimmer session scrollbar.** A thin native thumb keeps a generous grab area, separated from the sidebar resize handle. The session list scrolls independently with its search and header fixed.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **The terminal no longer adds an unnecessary scrollbar.** Session pages stay within the available screen, and the terminal shows its scrollbar only when there is history to scroll. Chat and terminal history keep their own scrolling.
- **iOS chat reaches the actual bottom.** The down arrow scrolls through the trailing space and dismisses when the view reaches the end, including after expanding a turn's work steps.
- **iOS Overview counts have room to breathe.** Summary cards use consistent padding and continuous corners, with fewer columns for larger accessibility text.

## [0.10.1] - 2026-10-06

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **New work starts with the trigger again.** The web, iOS, and Android forms return to When → Where → Who → What → Then → Name, so the prompt follows the trigger, location, and runtime. The web review summary follows the same order. The refreshed styling and optional examples are retained.

## [0.10.0] - 2026-10-06

### Changed

- **A refreshed iOS and Android experience.** Warmer light surfaces, clearer dark surfaces, refined status colors, and more readable work rows carry through dashboards, lists, detail screens, and account settings. Section tabs scroll instead of squeezing their labels, summary tiles adapt to the available space, and iOS work metadata accommodates larger accessibility text.
- **Work summaries become filters.** Select Needs you, Running, or Ready on mobile to narrow the Work list, and clear the selection to return to everything. The web has the same actionable summaries, with filters reflected in the URL, clearer empty and error states, and separate links for work, pull requests, and edits.
- **New work starts with the prompt.** Creation on web, iOS, and Android puts What first, followed by When, Where, Who, and Then. Examples stay behind an optional disclosure. The web adds a review summary that links back to each section, with a compact review on phones.
- **A calmer web sidebar.** Clearer workspace and account controls, softer selection states, an expanded Library by default, and keyboard focus handling in the mobile drawer make navigation easier. Saved navigation preferences and Overview usage-limit indicators are retained.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Apple Watch: a session appears once across paired servers.** When two servers report the same session on a machine, the Watch list now combines it into one entry (#642).

## [0.9.1] - 2026-10-05

### Changed

- **The New work form opens where you worked last.** It remembered the runtime and its model, but not Where: every new piece of work started in a pod, so machine work meant picking My machine, the machine and the directory again each time. The form now remembers all of it, and opens on your machine and directory when that is where the last work ran (and the machine is still paired). On an install with auth disabled the settings are kept too — before, they were silently dropped there, so nothing was ever remembered.
- The When pills divide into even rows: eight make two rows of four, not six and two, and the rows stay even as trigger types are added.
- The New work and Edit work forms fill the same centred column as every other page instead of a narrower, left-aligned measure.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **iOS: a reply from Chat reaches Codex.** A message sent from the Chat view of a Codex session on your machine landed in Codex's composer with a newline instead of being sent, so you had to switch to Terminal and press Enter. The app now sends the text and its Enter a beat apart, as the server already does for the web.
- **iOS: the keyboard's Send key sends.** Return in the Chat reply box inserted a newline; the key now reads Send and sends the message.
- **iOS: the conversation opens at the end.** The Chat view opened at the top of the conversation and had to be scrolled down each time. It now opens at the latest message, and when you scroll up a floating arrow takes you back to the end. Task logs, job runs and agent turns get the same.

## [0.9.0] - 2026-10-05

### Added

- **Connections: one logo-picked list of everything work can be connected to.** A Connection is a named account at a service — "Jon's AWS", "Acme Linear" — made of parts: **credentials** (encrypted on the row, never returned; a boot-time heal seals any stored in plain text), **tools** (an MCP server in the pod), **shell env** (vars exported into the agent's own shell, so `aws s3 ls` and SDKs are signed in), and a **note** (a skill telling the agent how to use it). Bare secrets ("credentials only") and hand-written MCP servers ("tools only") are listed with them. New providers **AWS** (keys or the pod's IAM role; optional `awslabs` tools), **Pylon**, **PagerDuty**, and **HTTP API** (any REST API, through a small REST bridge baked into the agent images at `/opt/optio/mcp-bridge.js`); custom MCP servers and HTTP connections now reach pods, and **Test** runs a real health check. Library → **Connections** is the new page (search, kind and owner filters, Test, edit sheet, "Connect" gallery); `/secrets` redirects there, and deployment secrets moved to Settings → **Deployment secrets**. The work form's Environment section becomes one **Connected to** picker with logos and "whose · parts · provider" subtext; the repo page gets **Connected by default**; the agent page shows what it is connected to. `GET /api/connections/catalog` and `catalog` in `GET /api/work/environment` list all three kinds. See `docs/connections.md`.
- **Pylon and PagerDuty as triggers.** Any Job, scheduled Task, Local automation, or persistent agent can start on a Pylon event (per-trigger URL `/api/hooks/pylon/:triggerId` with a shared secret minted on creation and shown once; events matched by name) or a PagerDuty incident event (`/api/webhooks/pagerduty`, signed with `PAGERDUTY_WEBHOOK_SECRET`, filtered by event kind, service, and urgency; the run is ticket-linked to the incident). Trigger payload fields reach the prompt as `{{params}}` like the GitHub, Slack, and Linear events.

### Changed

- **An expired Claude login on a paired machine renews itself.** When the cluster's Claude OAuth token expires, Optio takes a fresh one from a machine running `optio local up`; but a machine where nobody had run `claude` for a while held the same expired token, and the banner asked you to open a terminal. The daemon now runs `claude` once itself, in a scratch directory, when its login is expired or about to be, and hands over the renewed token. Restart `optio local up`. Codex needs no such step: pods sign in with an OpenAI API key or the managed app-server, never a copy of a machine's login.
- **Kill asks right under the button.** Killing a session's process confirms in a small card under the Kill button, like the usage pills, instead of a browser dialog in the middle of the screen. Escape or a click elsewhere cancels; Enter confirms.
- Workspaces can no longer auto-join people by `private.icloud.com`, Apple's new Sign in with Apple relay domain, alongside `privaterelay.appleid.com` (#638).

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- A trigger's secret (webhook, Pylon) is never returned after creation: every trigger list and detail redacts `config.secret` and reports `hasSecret` instead. The Jobs page no longer prints raw trigger config.
- A connection's repo assignments picked in the form are saved (they were silently dropped).

### Changed

- **An expired Claude login on a paired machine renews itself.** When the cluster's Claude OAuth token expires, Optio takes a fresh one from a machine running `optio local up`; but a machine where nobody had run `claude` for a while held the same expired token, and the banner asked you to open a terminal. The daemon now runs `claude` once itself, in a scratch directory, when its login is expired or about to be, and hands over the renewed token. Restart `optio local up`. Codex needs no such step: pods sign in with an OpenAI API key or the managed app-server, never a copy of a machine's login.
- **Kill asks right under the button.** Killing a session's process confirms in a small card under the Kill button, like the usage pills, instead of a browser dialog in the middle of the screen. Escape or a click elsewhere cancels; Enter confirms.
- Workspaces can no longer auto-join people by `private.icloud.com`, Apple's new Sign in with Apple relay domain, alongside `privaterelay.appleid.com` (#638).

## [0.8.0] - 2026-10-04

### Added

- **Config as code.** Every Job, scheduled Task, persistent agent, prompt, repo, MCP server, skill and connection can be a YAML manifest (`apiVersion: optio/v1`, six kinds, names as references, secrets by name and never by value, `*File` fields for long prompts and skill directories). Mount a directory of them (`OPTIO_CONFIG_DIR`; Helm `configAsCode.*`) and the API keeps the workspace matching the files: create, adopt, update, replace, prune. A managed row edited in the UI is put back at the next sync and reported as reverted. **Settings → Config as code** shows the directory, the last sync with every error, **Sync now**, **Preview** and **Export YAML**; managed rows carry a **Managed** chip and a **Download YAML**; `GET /api/config/schema.json` is the JSON Schema for editors and CI. The CLI gains `optio export`, `optio apply -f`, `optio diff -f` and `optio schema` (a CLI apply is a plain upsert that manages nothing). See `docs/config-as-code.md`.
- **New look.** Optio has a mark, Peek, and app icons to match, across the web app, the site, iOS and Android.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Codex sessions on your machine have their conversation again.** Codex 0.160 moved its TUI behind a machine-wide app-server daemon that holds every session file open, and changed what it writes in them, so the daemon never found a Codex session: no thread id, an empty Chat view, nothing to resume or backfill. The daemon now matches a Codex to its session by where and when it started, and reads the new session format. Restart `optio local up`.
- **A finished Codex session no longer says "The agent is working".** Codex's TUI keeps repainting after it answers, so the quiet-terminal heuristic never fired and a done session stayed "working", with the Chat reply box warning that your message would queue. The session file marks every turn, and the daemon now takes those as the signal, the way it takes Claude Code's hooks: "needs you" within seconds of a reply, "working" when you send the next message.
- **Replies from Chat reach Codex.** A message sent from the Chat view was typed into Codex with a newline added instead of being sent: the text and its Enter arrived together and Codex read them as a paste. The server now sends the Enter a beat after the text. Web, iOS and Android.
- **Chat keeps a reply's line breaks.** A reply's lines were run together as one paragraph (a haiku on one line). They now break where the agent broke them.
- Helm renders an empty `OPTIO_CONFIG_DIR` when config as code is off.

## [0.7.0] - 2026-10-01

### Added

- **Work until merged.** The New work form's **Then** has a fourth answer for work that opens a PR: **Work until merged**. The agent opens the PR, then Optio brings it back to fix failing CI, merge conflicts, and review feedback, and squash-merges once it's green, whatever the repo's own auto-resume and auto-merge settings say. Untick **Merge it for me** to have the agent keep the PR green and leave the merge to you. Under Then, **What happens to the PR** lists each step (review, CI fixes, requested changes, merge) for any work that opens a PR, so **Exit when done** now shows what the repo's settings will do too. A repo in cautious mode (draft PRs) still never merges. Scheduled Tasks pass the setting to every run, the Work list shows "until merged", and a new **Assign to Optio** preset turns issues labeled `optio` into PRs worked until they merge.
- **Reply from Chat in the web app.** A running session's conversation now has a reply box at the bottom: type and press Enter (Shift+Enter for a new line) and your message goes to the agent as if you had typed it in the terminal. While the agent is mid-turn it says so, and your message waits for it. Until now the web's conversation view was read-only, and replying meant switching back to the terminal.
- **Model providers: run Claude Code and Codex on Amazon Bedrock.** **Settings → Model providers** saves a way for an agent to reach its models other than its usual sign-in. Today that's Amazon Bedrock, for Claude Code (Anthropic models) and Codex (OpenAI models on Bedrock). A provider has a region, the models it offers each agent (suggested Bedrock ids to start from), and how it signs in:
  - **On your machines:** the machine's own AWS credentials, optionally a named AWS profile. No credential ever leaves the server; the daemon reports which AWS profiles the machine has, by name.
  - **In pods:** an AWS access key, a Bedrock API key (both stored encrypted, never shown again), or the pod's own IAM role.

  Once a provider exists, the New work form's Who section gets a **Provider** switch (Default, or the provider) and the model list becomes the provider's. Picking nothing keeps everything as before. It's in the web, iOS and Android apps, for Tasks, scheduled Tasks, Jobs, persistent agents, automations and sessions on your machine. Restart `optio local up` to run providers on a machine; an older daemon refuses such a run rather than quietly using its usual sign-in.

- **Organization or Just me.** Model providers, secrets, connections and work now have an owner: the organization, or one person. Personal work runs with its owner's secrets, providers and connections; everyone still sees it ("Runs as Alice"), but only its owner can change it, run it by hand, message it or change its triggers (an admin can still delete it). Organization work can only use the organization's. Admins add the organization's providers and connections; anyone can add their own. Work on your machine is always yours.
- **Pick the secrets work gets.** Pod work has a **Secrets** row: the agent gets only the secrets you pick (the organization's, or your own for personal work), and you can add one on the spot. A new workspace setting, **Pods get only the secrets work picks**, also stops repo pods from receiving every organization secret for work that picks none.
- **Join a workspace by signing in.** Workspace settings take email domains (`acme.com`): anyone who signs in with a verified email at one of them joins with the role you choose. Public mail domains are refused. Works with Google, GitHub, GitLab and generic OIDC sign-in.
- **Logos.** Work rows, PR and issue links, Reviews and Inbox, trigger lists and the New work form's When section show the GitHub, Slack, Linear, Jira, GitLab and other marks, and pull requests show GitHub's glyph in their state's colour. Web, iOS and Android.

- **The New work form remembers your agent settings.** The runtime you picked last, and for each runtime its model, effort and other parameters (model provider included), are filled in next time you start new work, on any device. Saved when you create work; **Reset** goes back to the defaults.
- **Agent logos** for Claude Code, Codex, Copilot, Gemini, Cursor and OpenCode in the New work form's Who picker and on Work rows.
- **A task can open several PRs.** Every PR a task opens is tracked: the ones its agent's `gh pr create` / `glab mr create` / MCP `create_pull_request` calls created, and any open PR on a branch under the task's (`optio/task-<id>-<slug>`; the prompt now asks for that naming when the work needs more than one PR). The task page lists them once there's more than one, with **Stop tracking** and **Add PR** for one Optio missed. The first stays the PR Optio follows for CI, reviews and merge. `GET /api/tasks/:id` returns them as `prs`.

- **Text size and column width in Chat.** A session's Chat view has A− / A+ and Narrower / Wider controls (and ⌘/Ctrl + = / − / 0), remembered per browser for every chat.
- **Refresh Codex's usage.** The Codex usage pill has a refresh button like Claude's: the machine's daemon asks Codex for its current limits instead of waiting for the next Codex turn. Restart `optio local up` to get it.
- **Environment per piece of work.** The New work form's **Where** has an **Environment** section: pod work can switch the repo's connections, MCP servers and skills on or off, pick its secrets, run its own setup commands before the agent, and make its PR follow-through more careful than the repo's (ask for a review, open draft PRs, resume fewer times), never less. Jobs and persistent agents now get connections, MCP servers and skills like Tasks do.
- **Commands as work.** A Job can run a shell command instead of an agent, in a pod or on a machine, on any trigger: its `{{params}}` arrive as shell variables (never spliced into the command) and its exit status settles the run. A trigger on a machine can open a plain shell.
- **Persistent agents with a repo.** A persistent agent can work in one checkout of one of the workspace's repos, fetched each turn.

### Changed

- **Repo settings on iOS and Android use the live agent picker** (same models and per-model effort levels as New work); New work on mobile starts from the picked repo's defaults.
- **Repo settings pick the agent the way New work does.** The repo page's default agent and its model, effort and other parameters use the same picker as the New work form, with the same live model and effort options; the new-repo wizard offers every agent. Picking a repo in New work starts from the repo's defaults ("Repo defaults · Reset"); a repo's own defaults win over your remembered settings for pod work on it. The repo settings and new-repo pages are refreshed to the newer layout.
- **Every effort level Claude supports.** The Claude Code effort picker now offers Low, Medium, High, Extra high and Max, narrowed to what the chosen model takes, and it's hidden for models without an effort setting (Haiku 4.5, Sonnet 4.5). Optio reads each model's levels from Anthropic's Models API (`capabilities.effort`) along with the model list; on a machine, an effort the installed `claude` doesn't list is left out instead of stopping it from starting.
- **Logos are one colour.** Slack, Claude and Gemini follow the text colour like every other mark; only pull request and issue glyphs keep their state colours.
- **Transcript ⇄ Screen is now Chat ⇄ Terminal**, on the web, iOS and Android, matching the Chat · Terminal tabs of pod sessions. The toggle now shows up as soon as a Claude Code or Codex session starts, before the agent has said anything, with "Nothing yet" until the first message lands. On a phone-width browser, a session with a conversation opens on Chat, as it does in the iOS and Android apps.
- **One pod for the API and the web UI.** The Helm chart runs the web UI as a second container in the API's pod instead of its own Deployment, so there is one rollout and one pod to schedule, and the web server reaches the API over localhost. The web UI follows the API's replicas, autoscaling, disruption budget, anti-affinity and node selector; `web.replicas`, `web.autoscaling`, `web.pdb`, `web.antiAffinity` and `web.nodeSelector` are gone. The `optio-web` Service still exists. To restart both, restart `deployment/optio-api`.
- **The operations assistant pod is off by default** (`optio.enabled: false`). Nothing in Optio needs it; set it to `true` to keep running it. The local setup and update scripts no longer build its image.
- **Sessions stay put in the Machines list.** Sessions used to be grouped by Needs you / Working / Idle, so with many of them flipping between states the list kept moving under your cursor. It is now ordered by when you last typed into a session, then by when it started, with finished sessions below; a session that needs you is marked on its row, and the count in the header jumps to the next one. Same on iOS and Android.
- **Personal secrets follow the work's owner, not its creator.** A run used to look up the creator's own secrets first. It now does that only for work that belongs to someone ("Just me"), and organization work never sees anyone's personal secrets, agent sign-in included. Set work you rely on personal secrets for to **Just me**.
- Members can now add their own (personal) secrets and connections; the organization's still need an admin.
- **One backend for Work.** Scheduled Tasks, Jobs and Local automations are now one `work_definitions` table, and Job runs are rows in `tasks` (`kind = 'standalone'`), with one log table and one pod table under them. `/api/work` lists, creates, saves and deletes every kind (create and save write the trigger in the same transaction). Every legacy endpoint keeps its response shape. Five migrations move the data on first boot; back up the database before upgrading.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Max effort now reaches pod runs.** Optio passed effort to pods through Claude Code's `effortLevel` setting, which only persists up to Extra high, so Max was silently dropped. Pods now also get `CLAUDE_CODE_EFFORT_LEVEL`, which takes every level.
- **No more "Extended thinking" toggle.** Claude Code always thinks (its default; adaptive thinking on current models, steered by effort), and turning it off made any run with an effort level fail. The toggle is gone from the New work form, repo settings, and the iOS and Android apps; a saved value is ignored.
- **PRs an agent only mentions are no longer adopted.** A task used to take the last PR link in its agent's output for its own repo, so `gh pr view 812` or "like #812" could make an unrelated PR the task's, and on your machine the first PR link the session printed won. Optio now adopts a PR only from the result of the agent's own PR-creating call (or a PR on the task's branch), checks it with GitHub / GitLab / CodeCommit (right repo, open or merged, new or on the task's branch), and still shows other links as links.

## [0.6.5] - 2026-09-28

### Added

- **Codex sessions have a Transcript too.** Opening a Codex session now offers the same **Transcript ⇄ Screen** toggle as Claude Code: your prompts, Codex's replies, its reasoning summaries, and every command or patch with its output, readable at any width. It works for Codex started by Optio and for `codex` typed into a shell on your machine. The daemon reads Codex's own session file (the one the running `codex` process holds open), so nothing needs configuring. Codex runs now report their session id too, so **Resume chat** works for them, a headless Codex task that gets review feedback resumes one-shot (`codex exec resume`), and a finished Codex session's conversation can be read back off the machine like a Claude Code one's. Restart `optio local up` to pick this up.
- **Linear triggers can skip your own tickets.** A Linear trigger's new **Only tickets from someone else** option ignores issues you created and changes you made yourself, like filing a ticket assigned to you or assigning one to yourself. A ticket someone else creates for you, or assigns to you, still starts the work. It's in the New work form, the Machines automations editor, and the iOS and Android forms, and needs your Linear name, handle or user id.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Scrolling back in a session.** Opening a long-running Claude Code session (after a reload, switching sessions, another device, or a reconnect) could leave the wheel, a trackpad or a finger drag scrolling nothing. A viewer got only the last 512 KB of the session's output, and Claude Code turns on its fullscreen mode and mouse reporting once, at startup. A viewer now gets the terminal as it stands, rebuilt from the daemon's model of the screen, with the program's modes. Restart `optio local up` to pick this up. Also:
  - On a phone or tablet in the web app, a finger drag now scrolls Claude Code.
  - The iOS Transcript no longer jumps back to the bottom every few seconds while you read back through a running session.
  - The iOS Screen view no longer comes back blank and unscrollable after you switch to the Transcript and back.
  - Android's Transcript no longer pulls you down while you read up through a long last message.
- **Codex's lines around the prompt.** The tinted band Codex draws around where you type, and the `────` rules between turns, could look broken in the web terminal: part of the band was left untinted after you opened a session in the middle of a turn, rows landed at the wrong width when the session had been sized for another screen, and xterm's HTML renderer left seams between the band's rows and ticks along the rules at some zoom levels. Sessions now open exactly as they were drawn, and the web terminal draws with WebGL where the browser supports it, falling back to the HTML renderer otherwise.
- **Messages you didn't send no longer show as yours** in a session's Transcript. Claude Code files some messages as your turns: a background task or agent reporting back, a message from another agent session, the summary that replaces a compacted conversation, an interruption. These now show as notes saying what they are, and a session's launch prompt (from the New work form or an automation) shows as **Prompt**. Conversations recorded before this read correctly too.

## [0.6.4] - 2026-09-26

### Added

- **Slack bots can start work.** A Slack trigger's new **Posted by** setting takes bots (apps, integrations, incoming webhooks: an alerting tool, say) or anyone, not just people, and **Bot** narrows it to one bot by the name on its posts or its id. So "when the alert bot posts in #alerts, start a Codex session to debug it" is a Slack trigger with the channel, **Posted by: Bots** and the bot's name. A bot's `{{text}}` includes what its attachments and blocks say, where alerting tools put the details, and `{{botName}}` names the bot. Posts by Optio's own Slack app never start anything. Triggers keep firing only for people unless you change the setting.
- **Codex can skip every check on your machine.** For a Codex run on a machine, the New work form's **Permissions** has **Skip all checks**, which starts Codex with `--yolo` (`--dangerously-bypass-approvals-and-sandbox`: no approval prompts, no sandbox), for new, one-shot and resumed sessions alike. Left at **Default**, Codex keeps the machine's own settings. Claude Code's **Skip all checks** (`--dangerously-skip-permissions`) was already there. The iOS and Android forms now show **Permissions** and **Reasoning effort** for runs on a machine too, where they showed only the model. Restart `optio local up` to pick this up.

### Changed

- **A session fits the screen you open it on.** Opening a session, bringing its tab to the front, or coming back to it after a minute away resizes the terminal to that screen, with no need to click **Use this screen**. A screen that is showing the session and was used in the last minute keeps its size, so glancing from your phone at a laptop you're working at doesn't squeeze the laptop down to phone width. The newcomer then shows the laptop's layout scaled down, with **Use this screen**, and typing or clicking there still takes it. The server decides which screen that is (it knows every screen viewing a session), and a laptop that went to sleep with the session open stops counting within seconds. Same in the iOS and Android apps, on the Screen face.
- **The iOS Live Activity looks like the Work widget.** Its top row is the widget's counts: Need you and Running, plus Waiting, Recurring, and Agents. When more than one session needs you, it lists them instead of showing only the oldest: each row has its status (**Allow?**, **Reply**, **Conflict**…), how long it has waited, and a **Later** button, and tapping a row opens that session. Up to three are listed, else the oldest two and "+N more". A single waiting session is still shown in full with **Reply…** and **Later**. When nothing needs you, it lists what's running the same way, newest first. The Dynamic Island shows how many need you and how many are running, and lists the same sessions when expanded.
- **iOS Live Activity and widgets** read cleanly at any width and text size. Status words, timers, counts, and chip values always show in full; only titles and reasons shorten. A widget lists as many sessions as fit.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Copying from a session in the web UI.** With Claude Code in fullscreen mode, a drag selects in Claude Code rather than in the terminal, and Claude Code copies the selection with an escape sequence (OSC 52) that the web terminal ignored. Now a drag followed by ⌘C copies it (in Chrome it's on the clipboard as soon as you let go), and ⌥-drag selects in the terminal itself. The same goes for `/copy` and for tmux and vim copying. Pod sessions get the same fix.
- The iOS app no longer puts text back on the clipboard when you open a session that copied something earlier, and a program in a session can no longer read your phone's clipboard.
- On Android, editing a Local automation shows its model and permission settings, and saving applies changes to them; the edit form used to leave them out.
- A screen whose size already matched the session's no longer showed **Sized for another device**, and **Use this screen** no longer resized the session twice.
- A web terminal no longer answered queries replayed from a session's history (a cursor-position or terminal-identity request from when the program started). The stray answers reached the program as input, and opening a second window could take the session's size.
- **Later** on the iOS Live Activity takes effect at once: the activity moves on to the next session waiting, or shows the session as running when it was the only one. It used to look like nothing happened until the app refreshed, and a lone waiting session stayed put even then. **Resume** and **Retry** update it right away too, and **Later** from a notification does the same. On Android, **Later** on the only waiting session now moves the Watch on as well.

## [0.6.3] - 2026-09-24

### Changed

- Links in a session open on **⌘-click** (Ctrl-click off a Mac), straight into a new tab. Clicking a link no longer asks "Do you want to navigate to…?" every time, and a plain click stays a click in the terminal. On a touch screen a tap still opens it.

## [0.6.2] - 2026-09-24

### Added

- **Codex's own models and effort levels** — each machine's daemon asks its Codex which models it offers (`codex debug models`) and reports them with their reasoning efforts, so the New work form lists the latest Codex models (GPT-5.6-Sol, -Terra, -Luna, …) as Codex does, and a **Reasoning effort** picker shows only the levels the chosen model takes. A run on a machine uses that machine's list. Codex runs in pods now get the model and effort too; they used to run Codex's default model. Restart `optio local up` to pick this up.
- **Codex limits in sessions** — a Codex session's header shows Codex's 5-hour and weekly limits (from its session log, updated after each turn). A plain terminal on a machine where Codex ran recently shows them next to Claude's.
- Runs on a machine can set the **effort** (Claude Code and Codex) and, for Claude Code, the **permission mode**.
- A **Sessions** button on the Work list opens the session screen at the session that has waited on you longest, else the most recently active one.

### Changed

- Claude Code agents on your machine start in **auto** permission mode (`--permission-mode auto`): Claude's classifier approves routine edits and commands and blocks risky ones, so an agent no longer stalls on permission prompts. A headless run could previously do nothing that needed approval. Choose **Skip all checks** (`--dangerously-skip-permissions`) or **Ask first** per run in the New work form. A Claude Code too old for auto mode starts in its own default. Restart `optio local up` to pick this up.
- A session started by a trigger names its source on its badge (GitHub, Slack, Linear, schedule, webhook) instead of "trigger".
- PR and ticket badges are a size larger.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- **Killing a session** leaves it in Finished. Its last hook or shutdown output used to put it back under Working, and an automation's session landed in Needs you on exit. The run behind a killed session now ends cleanly: an interactive run completes (closing it is how it ends), and a headless run stops without a retry. Before, the kill's non-zero exit failed the run, which could retry.
- The same PR no longer shows as two badges (a bare `#607` and its URL, or the PR a review-request automation started for), and a PR URL ending a line no longer picks up digits from the next one (`#612` showing up again as `#61219`).
- Codex runs no longer pick up the repo's Copilot model and effort, which share its settings columns.
- **⌥↑ / ⌥↓ in the web terminal on a Mac** reached the program as Ctrl+↑ / Ctrl+↓, so Codex's "answer the question" key (⌥↑) did nothing. xterm.js mistook the web bundle for Node and dropped all its Mac key handling, which also sent Option-typed characters as Esc+letter.

## [0.6.1] - 2026-09-24

### Added

- **Add machine** on the Machines page walks through pairing a computer with Optio Local: the commands come with this server's URL filled in (sign-in is skipped when auth is off), and the page says when the machine connects. `@optio/cli` isn't on npm yet, so the steps — and the READMEs — build it from a checkout.
- **Directories from the UI** — add and remove a machine's directories from its card on the Machines page, or with **+ Add a directory…** in the New work form. The machine's daemon makes the change, as `optio local add` would there (it expands `~`, checks the directory exists, and detects its git remote); `optio local up --no-remote-dirs` keeps a machine's list local-only. Restart `optio local up` on each machine to pick this up.
- **"Always the latest" models** — the Optio agent's model picker reads the live model list and offers each family's alias ("Opus · now Opus 5.5") above the specific versions.

### Changed

- The Optio agent defaults to **Opus** — the newest one — instead of Sonnet. Settings you've already saved keep their model.
- Model aliases follow the live model list: "opus", "sonnet", and "fable" mean the newest model of that family the configured key can see, and each family lists newest first, so "(latest)" is right in every model picker.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- "My machine" in the New work form dead-ended in an empty Machine list and a "Pick a directory…" placeholder when no machine was paired (the Interactive chat and Terminal examples picked it anyway); it now shows how to pair one and picks the machine up when it connects.
- The Optio agent's model could only be saved as opus, sonnet, or haiku — picking Fable failed to save; any Claude model id is accepted now.
- A provider's list-models probe times out instead of holding a request open when the provider doesn't answer.

## [0.6.0] - 2026-09-23

### Added

- **Optio for iOS** — a native SwiftUI app (`apps/ios`): the Overview board, the Work feed and a native New work form with every option the web form has, Optio Local terminals with Transcript and Screen faces, Insights, persistent agents, and pod sessions. Sign-in pairs the device with a personal access token. Widgets, Controls, App Intents, a Live Activity and Dynamic Island, notifications over APNs, alternate app icons, and two windows on iPad. Its models are generated from the shared TypeScript types (`pnpm gen:swift`, checked in CI) (#597, #598, #600, #603, #606, #613).
- **Optio for Android** — a native Kotlin + Jetpack Compose app at parity with iOS (`apps/android`), with notifications you can reply to, widgets, Quick Settings tiles, multiple servers, and `optio://` links. The API sends push over **FCM** alongside APNs (optional; see `docs/android-push.md`), and `pnpm gen:kotlin` generates the app's models (#618).
- **Run Tasks and Jobs on your own machine** — every Task, Job, and scheduled Task has a run location (`cluster`, or `local` with a host, directory, and session mode). Local runs go to the Optio Local daemon as agent terminals, and the terminal drives the run's state (#590).
- **Local automations on events** — GitHub, Slack, and Linear event triggers with signed ingress, interactive or headless session modes, saved prompts as the command, and resume of an exited agent session.
- **Personal access tokens** are created and revoked in Settings.
- **Full agent parameters for every pod run** — Jobs and persistent agents keep `agent_options` (effort, thinking, context window, approval mode, …) the way Tasks do (#599).
- **Run names from trigger params** — recurring work can name each run from its trigger's `{{params}}`, e.g. `Triage: {{ticketTitle}}` (#617).
- **Optio Local** (restart `optio local up` on each machine to pick these up):
  - A finished agent session reads back as its full conversation. Sessions recorded before transcripts existed are backfilled from Claude Code's own log by the machine's daemon (#591, #619).
  - An exited terminal replays its final screen at its recorded size (#587).
  - The terminal follows whoever is typing; other viewers see it scaled to fit.
  - A machine keeps its identity when its hostname changes, and Machines can merge an offline duplicate into the machine it became (#619).
  - The Claude OAuth token can be refreshed from a paired machine's daemon (#593).
- **Per-model 7-day usage limits** (Claude Fable) in the usage widgets (#592).
- The pod session chat is one Claude conversation across turns and reconnects (#602).

### Changed

- **One noun: Work.** Tasks, Jobs, scheduled Tasks, Local automations, terminals, and persistent agents are all presented as **work** with five attributes: **When** (now, a schedule, a webhook, a ticket, a GitHub / Slack / Linear event, or messages), **Where** (an Optio pod, with or without a repo, or a directory on your own machine), **Who** (a terminal or an agent runtime and its parameters), **What** (the prompt), and **Then** (exits when done, waits for me, or a persistent agent). `/work` is the one feed (Active · Recurring · Agents · History) and `/work/new` the one form; recurring work is edited in the same form at `/work/:id/edit`. The sidebar is **Overview · Work · Reviews · Inbox**, then **Library** (Prompts · Repos · Machines · Connections). The per-kind list and creation pages, and the interim `/sessions` pages, redirect; detail pages stay (#594, #599, #601, #615).
- **One trigger layer.** Every trigger type attaches to every kind of work — a GitHub event can start a Job or a scheduled Task in a pod as well as an automation on your machine — through one CRUD and one dispatcher, and a definition can carry several triggers of one type (#615, #616).
- **Overview** opens with a board built from the Work feed (needs you, live, recurring, agents), then usage limits, recent runs, and activity (#594).
- **Machines** is a Library page for paired computers and their automations (#594).
- A denser sidebar with collapsible groups; admin pages moved to the user menu.
- The README, docs, examples, and marketing site are rewritten around the work model (#604, #610, #614).

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Opening a Local session from Work (or any other list page) stuck on "connecting…" until a reload: those pages carried the build-time API URL (#612).
- **Issues** names the repos and ticket providers it couldn't read, such as a stale `GITHUB_TOKEN`, instead of showing an empty list (#611).
- GitHub, Slack, and Linear webhooks were rejected with 401 when auth was enabled (#618).
- WebSocket messages sent before authentication finished were dropped, which kept `optio local up` from connecting to an auth-enabled API (#618).
- Pod session chat dropped a message sent right after connecting, replayed events out of order, and reset its cost on reconnect (#618).
- `GET /api/activity`, cost filtering by repo, and deleting a trigger that had started runs returned 500; raw database timestamps reached JSON, which kept iOS from loading an agent with a pending message (#618).
- **Resume chat** on a finished Local session opens the resume already in progress instead of starting another, and says when the machine is offline (#619).
- The New work form's answers reach the API intact: pod kinds were rejected, a pod session lost its name, a new branch on a machine was dropped, ticket triggers on Jobs and agents never fired, and unnamed work was always "Session 2" (#599, #601).
- A revoked Claude token is detected, so the automatic refresh from a paired machine fires (#617).
- Local terminals: a stale echo of our own resize no longer hides the bottom rows (#588); previews and PR links are read off a screen model, so full-screen agents no longer produce bogus PR badges (#608); the session title no longer runs into the status dot (#589); the usage pill stays visible when the usage read fails (#605).
- Local session and Job run spend count in Insights costs (#595).
- The per-IP API rate limit is configurable (`OPTIO_RATE_LIMIT_MAX`, default 600/min), so the mobile apps' polling no longer trips 429s (#596).

### Security

- `/api/webhooks/slack/actions` now verifies Slack's signature. **Deployments that use the Slack action buttons must set `SLACK_SIGNING_SECRET`** (#618).

## [0.5.0] - 2026-09-18

### Added

- **Optio Local** — terminals on your own machine, managed from the web UI at `/local`. The CLI daemon (`optio local up`) makes one outbound WebSocket to the server, advertises a directory allowlist, and runs PTYs; the browser attaches over a relay. Attention detection is layered (Claude Code hooks → bell → silence) and drives a "needs you" queue. Local Blueprints spawn terminals from webhook/schedule/ticket triggers with shell-quoted params. See [docs/optio-local.md](docs/optio-local.md).
- **Local cockpit UX** — split view (up to three terminals side by side or stacked), a session rail with PR/ticket badges and link-aware search, Shift+Enter for newlines in agent REPLs, a collapsible rail (`⌃⇧B`), inline session rename, a single status dot per header that folds lifecycle and attention into one color, and headers that collapse by pane width so the title always keeps its text.
- **Attention from another tab** — the favicon shows the focused session's status (yellow needs you / green working / grey quiet), the tab title carries a `(N)` needs-you count, and a per-session bell arms a browser notification for when that session needs input.
- **Usage in the terminal header** — Claude's 5-hour / 7-day account limits as a gauge pill with a hover card and a manual refresh (`GET /api/auth/usage?fresh=1` bypasses the 5-minute cache), and a per-session tokens/cost chip summed by the daemon from the Claude Code transcript. A `claude` shim on every spawned terminal's PATH gives a hand-launched Claude Code the same hooks as an agent spawn.
- **Overview redesign** — the dashboard now opens with a cross-concept **Needs you** strip, then a **Usage limits** panel showing Claude next to **Codex** (the daemon reads Codex's newest rate-limit snapshot from its session logs, no token leaves the laptop), a **Live** panel of every open terminal, session, and awake agent, per-concept stats strips with **Local** as a peer, quiet concepts folded into one line, and a **Recent** feed mixing repo tasks, job runs, and persistent-agent turns via `GET /api/runs/recent`.
- **Cursor (`cursor-agent`)** as a supported agent type.
- **Workspace RBAC** enforced across the API and WebSockets: viewers are read-only on all mutating routes, member/admin gates on the rest, and workspace scoping on activity, log streams, persistent agents, jobs, connections, and webhooks (#574, #575, #576).
- **Deterministic test tiers** — integration tests against real Postgres + Redis, a full-pipeline e2e tier with a fake agent runtime, Playwright web e2e, and a live smoke harness.
- **Opt-in rootless mode** for agent StatefulSet pods; a storage class setting for the built-in Postgres PVC (#577); `--check` mode for `update-claude-auth.sh`.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Agent prompt arguments are shell-quoted everywhere they reach a shell; PR-open task state is cleaned safely (#555, #558).
- Scraped PR URLs are verified against the git platform before a task enters `pr_opened` (#561); in-pod agents are terminated on cancel and post-cancel PR adoption is guarded (#564).
- Runs fail on terminal Claude API errors instead of being marked Done (#563); cost accumulates across resumes and survives bare retries (#573).
- Tasks created by webhooks, tickets, and subtasks get a `workspace_id` (#560); missing secrets fail provisioning permanently instead of retrying forever (#569).
- Schedule triggers compute `nextFireAt` again (#568); cancelled standalone runs are no longer auto-retried (#567).
- Setup re-runs no longer rotate the encryption key, and decrypt failures are actionable (#562); built-in connection providers stop duplicating on restart.
- GitHub rate limiting is respected (#546); the enterprise security posture is hardened (#545); Gemini/Vertex credentials count as setup-complete signals.
- Agent images pin CLIs to work around a Bun exec crash (#566) and install the Codex CLI (#559); the web production build excludes e2e files (#578); log catch-up replay frames are ignored in the web log view (#535).

## [0.4.1] - 2026-06-11

### Added

- **AWS CodeCommit** as a third supported git platform alongside GitHub and GitLab. Auths via AWS access keys or IRSA/instance profile on EKS; PR ops go through `@aws-sdk/client-codecommit`. CI checks return `[]` (auto-merge fires on `checksStatus="none"`); `reviewTrigger="on_pr"` is recommended over the default `on_ci_pass` (#529).
- **Ruby and Dart agent image presets** — new language-specific base images available in the agent image picker (#470).
- **Live model discovery** — agent model lists are now fetched directly from provider APIs at runtime rather than being hard-coded, so newly released models appear automatically (#543).
- **Claude Fable 5 and GitHub Copilot** added as supported agent vendors (#542).

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Git token resolution in repo pods is now more resilient against transient credential lookup failures (#525).
- `scope='global'` secrets now correctly enforce `workspace_id IS NULL` in the database, preventing a constraint mismatch that could cause secret lookups to fail (#509).
- Missing `auth.oidc` block validation added to the Helm chart, preventing silent misconfiguration when using generic OIDC login (#528).

## [0.4.0] - 2026-04-27

### Added

- **Persistent Agents** — a third Task tier alongside Repo Tasks and Standalone Tasks. Long-lived, named, message-driven agents that wake on user messages, agent messages, webhooks, cron ticks, or ticket events. Each agent has a stable slug, addressable by other agents in the same workspace via an inter-agent HTTP API. Three configurable pod lifecycle modes: `always-on`, `sticky` (default, with idle warm window), and `on-demand`. Cyclic state machine reconciled by the existing K8s-style control plane (now a fourth `RunKind`: `persistent-agent`). New `/agents` UI with chat, turn history, live activity stream, and pause/resume/restart/archive controls (#510). See [docs/persistent-agents.md](docs/persistent-agents.md) and the four-agent demo in [demos/the-forge](demos/the-forge/README.md).
- **Issues** as a top-level nav item — the GitHub Issues queue is now its own page at `/issues`, fanning out across multiple configured ticket providers.
- **Reviews** as a top-level nav item — code-review subtasks plus external PR reviews now live at `/reviews` (and `/reviews/:id`), with their own reconciler `RunKind` (`pr-review`).
- **Workspace member management UI** — invite, list, and remove workspace members by email with a server-side duplicate-member 409 guard (#496, #499).
- **Agent-aware review configuration** — pick the review agent type per repo so reviews can run on a different vendor than the authoring agent (#504).
- **Skills marketplace** — install skills from any git URL, with agent-typed scoping and a multi-file skill-directory layout so a single skill can target one or many agent types.
- **Persistent Agents and Sessions stats bars** on the overview page (#521).
- **Persisted session chat history** — re-opening a session now shows the prior conversation (#517).
- **Rich rendering in the agent log viewer** — markdown tables and rich blocks render in agent text output (#520).
- **Examples directory** — runnable, self-contained agent configurations under [`examples/`](examples/README.md), starting with two Persistent Agent setups (Forge and Mars Mission Control). Each example is idempotent — re-running `setup.sh` is safe.

### Changed

- **Sidebar nav reorganized.** The hub-and-tabs `/tasks` page is gone. Each tier has its own dedicated route, grouped into **Run** (Tasks · Jobs · Reviews · Issues · Scheduled) and **Live** (Agents · Sessions). The Library group renamed "Templates" to **Prompts** to free that label. Legacy `/tasks?tab=…` URLs redirect to the dedicated pages.
- **User-facing names finalised.** Repo Tasks → **Tasks**; Standalone Tasks → **Jobs** (matching the existing `/api/jobs` URL); PR Reviews → **Reviews**; Persistent Agents → **Agents**; Templates (in the Library) → **Prompts**. Backend table names (`tasks`, `task_configs`, `workflows`, `prompt_templates`) are unchanged.
- **Setup wizard defaults agent secrets to global scope** with an explicit scope toggle, reducing per-user secret sprawl for the common case (#503).
- **README leads with differentiation** — self-hosted, BYO-K8s, multi-vendor — to better orient first-time readers (#519).

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Sessions: stop echoing the agent's final line in the chat view (#516).
- Auth: `/me` now returns the enriched user object with the caller's workspace role attached (#508).

### Migration notes

> Upgrading from 0.3.x — there are no required user actions. URL/nav changes:
>
> - `/tasks?tab=standalone` → `/jobs` (auto-redirected)
> - `/tasks?tab=issues` → `/issues` (auto-redirected)
> - `/tasks?tab=prs` → `/reviews` (auto-redirected)
> - The "Templates" sidebar item is now labeled **Prompts** but still points to `/templates`.
> - The new `/agents` route requires the v0.4 schema migration (`1777200001_persistent_agents.sql`) — applied automatically on API startup.
>
> No data migration is needed. Existing tasks, workflows, triggers, and templates continue to work unchanged.

## [0.3.2] - 2026-04-24

### Added

- **External PR auto-review** — review agent for PRs on external repos with chat + one-click merge, lifted into its own primitive alongside task-generated reviews.
- **Google Vertex AI authentication mode for Claude Code** — route Claude through GCP Vertex AI using `CLAUDE_VERTEX_PROJECT_ID` / `CLAUDE_VERTEX_REGION` and an optional (encrypted, global-scope) service account key, with workload-identity fallback (#478).
- **Workload identity support** for agent pods, plus fixes to repo pod lifecycle (#486).
- **User-scoped secrets** — keep identity tokens out of the pod env and scope them per user (#474).
- **Secrets injected into pod env for setup commands** (#471), and an OAuth refresh widget on `/secrets` that hides the banner when visible.
- **Resume stopped agents on chat message** — sending a chat message to a stopped task resumes the agent (#488).
- **Multi-repo + multi-tracker ticket integration** — redesigned setup flow (#489).
- **Dynamic per-provider model & options picker** with a refresh button for agent settings (#493).
- **Gemini model options** updated with new preview models (#490).
- **GKE & Gateway deployment enhancements** in the Helm chart (#461).
- **Diagnostic logging for raw error detection** in agent adapters (#467).

### Changed

- **PR reviews folded into the Tasks page** — removed the sidebar duplicate; task and PR-review detail views now share primitives (#494, #485, f1a6da4).
- **Repo settings page** — split external PR review out and tabified agent settings (#487).
- **Standalone Tasks pipeline stats bar** restored on the overview page.
- **Opus model option bumped from 4.6 to 4.7** (#491).

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Reconciler: guard PR-reactive actions (auto-merge, complete-on-merge, review launch) to coding tasks only so external PR reviews don't trip them (#480).
- Reviews: stop writing external PR URLs to `pr_review` task rows (#481).
- Secrets: downgrade `scope='user'` to `'global'` when auth is disabled.
- API: derive Claude/Codex/Gemini mode from secret names on public `/setup/status` (#477).
- Auth: add OIDC routes to public auth routes so login works before a session exists (#479).
- Helm: restore `chown` capabilities in postgres init containers (#482); fix postgres volume permissions and decouple `isSetUp` from runtime health (#472).
- Images: change agent user UID from 1000 to 1001 to avoid conflicts on managed node images (#466).
- Gemini agent: settings validation, parser crash, and exit-code inference (#463).
- Correct sub-hour timezone drift in `getETDate` (#462).

## [0.3.1] - 2026-04-20

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Ticket sync: fall back to the configured GitHub App (or `GITHUB_TOKEN` PAT) when a GitHub ticket provider has no inline token or provider-specific secret. Previously sync hard-failed with `"GitHub provider requires token, owner, and repo in config"` even when a GitHub App was fully configured (#458).

## [0.3.0] - 2026-04-20

### Added

- **Pooled standalone-task pods** — runs within a workflow now share pods, scaling out to `workflows.maxPodInstances` replicas each hosting up to `workflows.maxAgentsPerPod` concurrent runs (mirrors repo pod scaling). Runs track assigned pods via `workflow_runs.pod_id` with `last_pod_id` for retry affinity, and pool selection follows preferred → least-loaded → scale-up → overflow. Fixes a leak where a burst of triggers would spawn one pod per run even though only a few ran at once.

### Changed

- **Reconciliation control plane is now authoritative** — the K8s-style reconciler (shadow mode in 0.2.0) now owns PR-driven transitions, auto-merge, complete-on-merge, fail-on-close, auto-resume, review launch, stall detection, pod-death detection, and control intent (cancel/retry/resume/restart) for both Repo Tasks and Standalone Tasks.
- **Shared auth banner, state badge, and metadata card** across task pages for a consistent UX.

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Reconciler: clear stale `finishedAt` when retrying a standalone run.
- Reconciler: use unique jobIds for executor enqueues to prevent BullMQ dedup collisions.
- Agent adapters: include `cache_read` and `cache_creation` tokens in input totals (#457).
- API: trigger auth banner when the usage endpoint detects an expired OAuth token (#455).
- API: detect Claude auth failures mid-run in standalone task runs and override nominally-successful exit codes.

### Docs

- Document the unified reconciler and the Repo vs Standalone Task model.

## [0.2.0] - 2026-04-17

### Added

- **Unified Task model** — single polymorphic `/api/tasks` HTTP resource covering Repo Tasks, Repo Task blueprints, and Standalone Tasks; unified resolver across `tasks`, `task_configs`, and `workflows`
- **Standalone Tasks (Agent Workflows)** — agent runs with no repo checkout, `{{PARAM}}` prompt templates, four trigger types (manual / schedule / webhook / ticket), isolated pod execution, WebSocket log streaming, auto-retry with exponential backoff, clone, visual editors, search and filters
- **Connections** — external service integrations via MCP with built-in providers (Notion, GitHub, Slack, Linear, PostgreSQL, Sentry, Filesystem) plus custom MCP servers and HTTP APIs; three-layer model of providers → connections → per-repo/agent-type assignments
- **Reconciliation control plane (shadow mode)** — K8s-style reconciler for task and pod state, running in observe-only mode
- **StatefulSets for repo pods, Jobs for workflow pods** — native K8s controllers replace ad-hoc pod management
- **Generic OIDC OAuth provider** — self-hosted SSO via `OIDC_ISSUER_URL` + `OIDC_CLIENT_ID` + `OIDC_CLIENT_SECRET`
- **OpenTelemetry instrumentation** — Fastify HTTP metrics plugin and wired-up callsites
- **OpenAPI + Swagger UI at `/docs`** — Zod type-provider migration across all routes (10-phase rollout covering tasks, workflows, repos, sessions, PR reviews, issues, workspaces, notifications, analytics, setup, secrets, optio, cluster, auth, GitHub)
- **Workspace-level audit log and activity feed**
- **Outbound webhooks** — fire on workflow run events with UI management
- **Expanded dashboard analytics** — performance, agents, and failure insights
- **Planning mode** and message bar improvements for agent interaction
- **OpenClaw agent runtime** adapter
- **OpenCode custom OpenAI-compatible endpoints**
- **Multi-arch image publishing** — amd64 + arm64 for all service and agent images
- **Ticket trigger UI** in TriggerSelector and task forms
- **Ticket-provider auth failure handling** — surfaced in UI with auto-disable
- **Stale Claude OAuth token detection** — surface before 401s
- **nodeSelector and tolerations** for api, web, optio, postgres, redis, and agent pods
- **`OPTIO_ALLOW_PRIVATE_URLS`** — SSRF-check bypass for private network integrations

### Changed

- **Overview panel redesign** — reordered sections, side-by-side recent tasks and pods, responsive multi-column / masonry grid with auto-fit minmax
- **Replaced connections modal with inline form**
- **Renamed "Workflows" to "Agent Workflows"** in UI; docs consolidate Schedules + Workflows into a unified Tasks section
- **Removed redundant templates and schedules** — superseded by agent workflows
- **Workflow tables replaced** with new Workflows data model

### Removed

- Top Failures and Performance dashboard panels
- "N tasks failed today" dashboard banner

### Fixed

- Ask Optio's `list_repos` controller tool returned nothing on a deployment with auth disabled: the assistant's session carries no workspace while every repo row does. A principal without a workspace now sees every repo, as `GET /api/repos` does.
- Ask Optio turns in the API pod had no controller MCP tools: the `.mcp.json` named `/opt/optio/controller-mcp.js`, which only the agent images carried. The API image now bakes in the same MCP bridge bundle.

- Classify agent auth failures as run failures rather than global failures
- Escalate repo tasks to `needs_attention` when the agent completes without opening a PR
- Prevent false task failures when agent creates a PR but exits non-zero
- Detect and clean up zombie `workflow_runs` with terminated pods
- Six K8s infra bugs blocking standalone/scheduled runs and repo pods
- Pod `securityContext` and explicit UID for PVC permissions on GKE
- Re-read task state before orphan reconciliation transitions
- Use `KubernetesObjectApi` for merge-patch annotations; fix scale API
- Persist workflow run logs and publish to per-run channel
- Allow access to workflows with null `workspaceId`
- Treat empty-string env vars as missing in `parseInt` parsing
- JSON.parse error handling for agent scheduling env vars
- Health check passes when ClusterRole is not deployed
- Record GitHub 401s to `auth_events` for banner detection
- Dismiss GitHub/Claude token banners immediately after save
- Clear stale auth-failure banner when token is updated
- Scope auth failure detection to distinguish provider vs global token failures
- Replace Drizzle `migrate()` with hash-based runner; add missing 0046 migration entry to Drizzle journal
- Merge new chart defaults on `update-local` upgrade
- Rename `/docs/guides/workflows` route to `/docs/guides/standalone-tasks`

## [0.1.0] - 2026-03-24

### Added

- **Pod-per-repo architecture** — long-lived Kubernetes pods with git worktrees for concurrent task execution per repository
- **Task orchestration** — full task lifecycle with state machine (pending, queued, provisioning, running, pr_opened, completed, failed, cancelled, needs_attention)
- **Priority queue with concurrency limits** — global and per-repo concurrency controls, priority-based scheduling, and task reordering
- **Subtask system** — child, step, and review subtask types with parent blocking and completion tracking
- **Code review agent** — automatic PR review as a blocking subtask, configurable triggers (on CI pass or PR open), and dedicated review prompts
- **PR watcher** — polls GitHub PRs for CI status, review status, merge/close events; auto-completes on merge, auto-fails on close
- **Auto-resume on review** — re-queues tasks with reviewer comments when changes are requested
- **Auto-resume on CI failure and merge conflicts** — detects failures and re-queues the agent to fix them
- **Auto-merge** — merges PRs automatically when CI passes and reviews are approved
- **Auto-close linked GitHub issues** — closes the originating GitHub issue when a task completes
- **GitHub Issues integration** — browse issues across repos, one-click assign to create tasks, bulk assign all
- **Linear ticket provider** — sync tasks from Linear projects
- **Structured log streaming** — real-time NDJSON parsing of Claude Code output with typed log entries (text, tool_use, tool_result, thinking, system, error, info)
- **WebSocket event streaming** — live task state and log updates pushed to the web UI via Redis pub/sub
- **Web UI** — Next.js 15 app with task list, task detail with log viewer, repo management, cluster health, secrets management, and setup wizard
- **Cluster health dashboard** — expandable resource usage graphs, pod health monitoring, and stale task detection
- **Pod health monitoring** — automatic detection of crashed/OOM-killed pods, auto-restart, orphan worktree cleanup, and idle pod cleanup
- **Secrets management** — AES-256-GCM encrypted secrets with global and repo-scoped support
- **Prompt templates** — configurable system prompts with template variables and conditional blocks; per-repo overrides
- **Per-repo agent settings** — configurable Claude model, context window, thinking mode, effort level, and max turns
- **Auto-detect image preset** — detects project language (Node, Python, Go, Rust) from repo files and selects the appropriate container image
- **Agent adapters** — pluggable adapter interface with Claude Code and OpenAI Codex implementations
- **Container runtimes** — Docker and Kubernetes runtime backends
- **Authentication** — API key and Max Subscription (OAuth) modes for Claude Code
- **Error classification** — pattern-matching error classifier with human-readable titles, descriptions, and remediation suggestions
- **Helm chart** — full Kubernetes deployment with configurable Postgres, Redis, ingress, RBAC, and secrets
- **Pre-commit hooks** — Husky with lint-staged, Prettier formatting, ESLint, typecheck, and conventional commit enforcement
- **CI pipeline** — GitHub Actions for format checking, typechecking, testing, web build, and Docker image build
