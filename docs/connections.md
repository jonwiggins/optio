# Connections

A **Connection** is a named account at a service — "Jon's AWS", "Acme Linear", "Support Pylon" — that a piece of work can be connected to. A connection is made of **parts**, and a user picks the logo, not the parts:

| Part            | What the agent gets                                                       | Where it comes from                                                                                        |
| --------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **credentials** | The service's token or keys, encrypted at rest, never returned by the API | The provider's `configSchema` properties with `format: "secret"`                                           |
| **tools**       | An MCP server, in the file the agent runtime reads (below)                | The provider's `mcpConfig` (`command`, `args`, `envMapping`, templated `env`, optional `enabledBy` switch) |
| **env**         | Vars exported into the agent's own shell, so CLIs and SDKs are signed in  | The provider's `shellEnv` (`{{key}}` templates); a connection can switch it off (`exportShellEnv`)         |
| **note**        | A skill file telling the agent how to use the service                     | The provider's `note` → `.claude/skills/connection-<slug>/SKILL.md`                                        |

Bare **secrets** (rows of `secrets`) and hand-written **MCP servers** (`mcp_servers`) are connections too — "credentials only" and "tools only" — and appear in the same list. Storage stays three tables; the **catalog** (`GET /api/connections/catalog`, and `catalog` in `GET /api/work/environment`) projects them onto one shape, `WorkEnvironmentEntry`, whose `kind` says which setting a toggle changes: `connection` → `settings.connections`, `mcpServer` → `settings.mcpServers`, `secret` → `podSecrets`. Deployment secrets (identity tokens, Optio's own settings, git and cloud sign-in: `isDeploymentSecret` in `secret-service.ts`) are not things work connects to and are left out of the catalog; `GET /api/secrets?deployment=1` lists them for Settings.

## Providers

`BUILT_IN_PROVIDERS` in `services/connection-service.ts` is the catalog (seeded at boot, re-seeded on every start so manifest changes land). Besides the long-standing Notion, GitHub, Slack, Linear, PostgreSQL, Sentry, and Filesystem:

- **AWS** — keys (or none, for the pod's own IAM role) exported as shell env; `AWS_TOOLS` also runs `awslabs.aws-api-mcp-server` through `uvx` (python / full images only); health check = STS `GetCallerIdentity`.
- **Pylon** — a REST API token on the **REST bridge** (below), US or EU host; health check `GET /me`.
- **PagerDuty** — a REST API key on the bridge with PagerDuty's `Accept` header; health check `GET /abilities`.
- **HTTP API** (`custom-http`) — any REST API on the bridge, with bearer / API-key / no auth.
- **Custom MCP Server** (`custom-mcp`) — command, args (one per line), `KEY=VALUE` env lines (`${{NAME}}` refers to a stored secret), install command.

A provider's templates (`mcpConfig.env`, `shellEnv`, `healthCheck`) use `{{key}}` placeholders over the connection's values; `{{name}}` is the connection's name. A var whose template is only placeholders that rendered empty is left out (blank AWS keys → the pod's role). Env names must be valid shell identifiers and never reserved (`OPTIO_*`, `PATH`, `HOME`, `CODEX_HOME`, `LD_*`, the identity tokens: `isReservedPodEnvName` in `utils/pod-env.ts`), checked at provider creation and by a unit test over the built-ins.

## Credentials

Secret fields are split out of the plain `config` jsonb at write time (`splitConfig`) and sealed on the row with AES-256-GCM (`secret_config`, AAD `connection|<id>`), the way model-provider credentials are. The API returns `config` **without** them and names them in `secretFields`; nothing can round-trip a masked sentinel. `PATCH /api/connections/:id` **merges**: a secret field omitted or empty keeps its value, `null` clears it, a `${{NAME}}` reference replaces a stored value with a pointer into `secrets`. Connections created before v2 keep plaintext values in `config` until the boot heal `sealPlaintextConnectionSecrets` moves them (idempotent); the row mapper never returns a plaintext secret field in the meantime.

Resolution order for a template key or `envMapping` entry (`connectionValue` in `agent-environment-service.ts`): the sealed value → a `${{NAME}}` reference resolved through the secret store (repo scope, then global, through the owner / workspace fallback) → the plain config value → the form's default → (for `envMapping` only) a stored secret named like the key. A PR-review pod (`connectionSecrets: false`) resolves nothing secret and gets no shell env. The deployment's own secrets (the rows with no workspace: `global` ones a deployment admin saves) answer a connection's or MCP server's name only in the founding workspace (`mayUseDeploymentSecrets` in `secret-service.ts`, the rule `requireDeploymentAdmin` uses): anyone signed in can create a workspace, so another workspace's work never reads them by name.

## What reaches the pod

`buildAgentEnvironment` writes `.mcp.json` (marked sensitive, mode 600, when any entry carries env), the file the work's agent runtime reads (below), and the note skill files, and sets the install commands. `connectionShellEnv` is a separate call the workers spread **last** into the pod env, so a connection's `AWS_*` beats the deployment's CodeCommit keys for that work. The exec scripts export every env var as a single-quoted `export` line (`buildEnvExports`). A base-URL connection of this kind (a custom provider whose `shellEnv` exports `ANTHROPIC_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`, `OPENCODE_BASE_URL`, …) is how a proxy such as LiteLLM reaches every coding agent from one endpoint — see [LiteLLM proxy](litellm-proxy.md).

### Duplicate MCP names

Each active MCP server needs a distinct, case-sensitive name for a given run. For example, a **Custom MCP Server** connection called `demo` and a hand-written MCP server called `demo` cannot both supply tools to that run. Rename one in **Library → Connections** or turn one off under **Connected to** for the work. When the built-in controller is active it uses `optio-controller`.

Optio checks after applying assignments and the work's choices. A repo server still takes precedence over a global server of the same name by default. A connection with its tools switched off can still provide a note or shell variables. If names still conflict, setup stops before writing any MCP configuration or issuing a controller credential. The error identifies both sources and omits private names and IDs. A Job stops without using any automatic retries. After correcting the conflict, retry the run manually.

### Which runtime reads which file

Only Claude Code reads `.mcp.json`. Every other runtime gets the same servers in its own file and shape (`utils/harness-config.ts`, established from the versions the agent image installs), so a Job on Gemini or a persistent agent on Copilot has its connections' tools like a Claude Code task does:

| Runtime            | File                                                                                                  | How the run is pointed at it                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Claude Code        | `.mcp.json` in the working directory                                                                  | —                                                                                             |
| Codex              | `<run home>/codex/config.toml` (`[mcp_servers.<name>]` tables)                                        | `CODEX_HOME` (`OPTIO_CODEX_HOME`)                                                             |
| Gemini CLI         | `<run home>/gemini/.gemini/settings.json` (the adapter's settings + `mcpServers`, each `trust: true`) | `GEMINI_CLI_HOME` (`OPTIO_GEMINI_HOME`)                                                       |
| OpenCode           | `<run home>/opencode/opencode.json` (`mcp: { <name>: { type: "local", command: [...] } }`)            | `OPENCODE_CONFIG` (`OPTIO_OPENCODE_CONFIG`); OpenCode merges it before the project's own file |
| Cursor             | `.cursor/mcp.json` in the working directory, merged into the repo's own if it has one                 | `cursor-agent --approve-mcps`                                                                 |
| GitHub Copilot CLI | `<run home>/copilot/mcp-config.json` (`type: "local"`, `tools: ["*"]`)                                | `copilot --additional-mcp-config @<file>` (`OPTIO_COPILOT_MCP_CONFIG`)                        |

The **run home** is `/home/agent/optio/runs/<run id>` (`OPTIO_RUN_HOME`), named after the task, Job run, or agent turn so a retry lands in the same place, and removed when the run's script exits and again with the task's worktree — concurrent runs on a repo pod can have different connections, and Codex and Gemini write session files next to their settings, which must never land in a checkout. A file written into the working directory is added to the checkout's `info/exclude`; a tracked file Optio merged into (a repo's own `.cursor/mcp.json`) is marked `skip-worktree`, so the agent's `git add -A` never commits Optio's values. Gemini expands `$NAME` in settings values that name a variable of its environment (upstream behavior; a credential containing such a reference would be rewritten). OpenClaw manages MCP servers through its own `openclaw mcp` config and is not written to. Work on a machine takes none of this (the machine's own CLI config).

## The REST bridge

`packages/mcp-bridge` is a small stdio MCP server bundled to one file and baked into the agent images at `/opt/optio/mcp-bridge.js`. It proxies one token-authenticated REST API: tools `describe` and `request { method, path, query?, headers?, body? }`, with the path pinned to the base URL's origin and prefix, bodies ≤ 1 MiB, responses ≤ 2 MiB (truncated flag), a 30 s timeout, no redirects, and the auth header never overridable nor echoed. Env contract: `OPTIO_HTTP_NAME`, `OPTIO_HTTP_DESCRIPTION`, `OPTIO_HTTP_BASE_URL`, `OPTIO_HTTP_AUTH_HEADER` (default `Authorization`), `OPTIO_HTTP_AUTH_VALUE` (the full value) or `OPTIO_HTTP_AUTH_SCHEME` + `OPTIO_HTTP_AUTH_TOKEN` (`bearer` / `api-key` / `none`), `OPTIO_HTTP_EXTRA_HEADERS` (JSON).

## Testing

A connection's health check runs server-side (`POST /api/connections/:id/test`: admins for the organization's, owners for their own) with a 10 s timeout and records `status`, `statusMessage`, `lastCheckedAt`; a provider without one leaves the status `unknown`. Messages never include response bodies or header values.

**Outbound URL guard.** The URL a health check probes is something an admin typed (a custom HTTP API's base URL, a Pylon host), so the API vets it the way it vets outbound webhooks, Slack notifications and ticket providers before fetching (`@optio/shared/ssrf`, `apps/api/src/utils/outbound-url.ts`): http(s) only; the host name and every DNS answer classified; loopback, unspecified, link-local (where cloud metadata lives), multicast and reserved addresses and the metadata host names (`metadata.google.internal`, `instance-data`, …) blocked; private ranges (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) and internal-looking names (`*.internal`, `*.local`, `*.svc.cluster.local`) blocked by default. The connection is then pinned to the vetted addresses, so a DNS answer that changes between the check and the connect goes nowhere; redirects are followed at most five hops, each vetted, credentials dropped when the origin changes; every request has a 10 s timeout. A blocked check reads `GET https://… blocked: host resolves to a private address (10.0.0.5); set OPTIO_OUTBOUND_ALLOW_PRIVATE=true or list it in OPTIO_OUTBOUND_ALLOWED_HOSTS`. In-cluster APIs are a legitimate target: `OPTIO_OUTBOUND_ALLOW_PRIVATE=true` (Helm `outbound.allowPrivate`) allows the private ranges and internal names; `OPTIO_OUTBOUND_ALLOWED_HOSTS` (Helm `outbound.allowedHosts`: host names, `*.suffix` names, IPs or CIDRs) lists hosts that are always allowed, loopback and metadata included — a listed host is allowed whatever it resolves to. `OPTIO_ALLOW_PRIVATE_URLS=1`, the older switch, turns the guard off entirely (local dev only). Connection routes are admin-only already; this is defence in depth against an admin account, a pasted manifest, or a provider template that points somewhere it should not.

Tiers: unit (`connection-service.test.ts` manifests, `connection-template.test.ts`, `connection-health.test.ts`, the bridge's own tests), integration (`connection-secrets.int.test.ts`, `connection-catalog.int.test.ts`, `agent-environment-service.int.test.ts`), pipeline e2e (`apps/api/e2e/connections.e2e.test.ts`: the fake runtime's `[[mock:file:PATH]]` and `[[mock:env:NAME]]` directives show what a pod would get).

### Linear and Streamable HTTP

The built-in Linear connection uses [Linear’s hosted MCP server](https://linear.app/docs/mcp)
at `https://mcp.linear.app/mcp` through the adapter bundled with Optio's agent image.
Existing connections keep their Linear API key. A read-only key limits the tools to
read operations. Upgrade agent images with the API before starting new runs.

For other servers, use `transport: http` and an HTTP(S) `url` in an McpServer manifest
or in `POST /api/mcp-servers`. Use secret references in authentication headers, such
as `Authorization: Bearer ${{WIKI_TOKEN}}`. Keep credentials out of URLs. The endpoint
must be reachable from the agent pod. Existing command-based servers keep using stdio.
