# Organization and private scope

Every resource a workspace holds — secrets, connections, model providers, MCP
servers, skills, prompts, and work of every kind (Tasks, scheduled Tasks,
Jobs, persistent agents) — belongs either to the **organization** or to one
**person**:

| Scope            | Column                   | Who sees it                                                | Who changes it                                       |
| ---------------- | ------------------------ | ---------------------------------------------------------- | ---------------------------------------------------- |
| **Organization** | `owner_user_id IS NULL`  | Everyone in the workspace                                  | Each resource's own role rule (admin or member)      |
| **Private**      | `owner_user_id = <user>` | Its owner; workspace **admins** read-only, named with them | Its owner alone; admins may **delete** (offboarding) |

One rule, one place: `apps/api/src/services/ownership.ts`.

- `visibleOwner(column, actor)` — the `WHERE` term lists use: everything for
  an admin, otherwise `owner IS NULL OR owner = me`.
- `canSee(owner, actor)` — the row form; a member fetching someone else's
  private row gets a **404** (its existence is theirs), an admin a read-only row.
- `canChange(owner, actor, orgRule, action)` — a private row is its owner's;
  `delete` is also open to admins. Changing, running or using someone else's
  private resource is a **403** for everyone but the owner, admins included.
- `usableBy(column, workOwner)` / `canUse` — what a piece of work may be given:
  the organization's rows, plus its owner's own private rows. Organization
  work never uses anything private.
- `ownerForNew(owner, actor)` — the body's `owner: "workspace" | "me"` decides
  a new row's scope.
- `withOwnerNames(rows)` — private rows carry `ownerName` so an admin's list
  can say whose they are.

`work-ownership.ts` keeps the work-specific rules (an owner's work runs with
their secrets / providers / connections; `owner: "me"`; making work personal).

## What follows from it

- **Private work** (`tasks`, `work_definitions`, `persistent_agents`) is
  visible only to its owner — in the Work list, the per-kind lists and detail
  endpoints, recent runs, and the events socket (`/ws/events` drops private
  events for other viewers) — and read-only to admins. Cancel / retry / run
  now / review are the owner's alone. Cost analytics count it in the
  workspace's totals.
- **A private persistent agent** accepts messages from its owner and from the
  owner's other private agents; the organization's agents reach only the
  organization's (`/api/internal/persistent-agents/send|broadcast`).
- **Private secrets** (`scope = "user"`) are stored without a workspace, so
  every reader's lookup (by user alone) decrypts them. `GET /api/secrets`
  returns the organization's (this workspace's own `workspace` and
  repo-scoped rows, and the deployment's `global` rows it reads — below), the
  caller's own, and — for an admin — members' private secrets by name. An
  admin deletes someone's with `DELETE /api/secrets/:name?scope=user&userId=<owner>`.
- **A workspace's own organization secret** is scope `workspace` (a workspace
  admin's): its agent key, its `GITLAB_TOKEN` / `GITLAB_TOKEN_<HOST>`, any key
  its work picks. Every lookup reads it before the deployment's of the same
  name (`retrieveSecretWithFallback`: the person's → the workspace's → the
  deployment's), it goes with the organization's secrets into setup
  (`resolveSecretsForSetup`), and an organization credential added from the
  Who section is stored here. A `global` secret never carries a workspace (#509).
- **A ticket provider belongs to one workspace** (`ticket_providers.workspace_id`):
  the one its deployment admin is in when adding it, or the one they name
  (`workspaceId` on `POST /api/tickets/providers`); `PATCH
/api/tickets/providers/:id` gives it another. Only a deployment admin
  creates, lists, moves or removes providers (the list never returns
  credentials), so a workspace admin can't point a provider at their own
  workspace. Everything such a provider's tickets start stays in its
  workspace: the ticket sweep creates the task there with that workspace's
  repo row (the defaults when it has none for the repo), resolves a short
  `owner/repo` against that workspace's repos, and fires `ticket` triggers
  only on that workspace's work (and on work with no workspace at all: rows
  from before workspaces, or a deployment with sign-in off). Which other
  workspaces registered the same repo URL plays no part. The Issues page
  shows its tickets in its workspace only, and a ticket link's status is
  looked up with a provider the asking workspace may use. Two other states
  (`ticketRouteOf` in `ticket-sync-service.ts`):
  - **Deployment-wide** (`deployment_wide`, no workspace): every provider
    that existed before providers had workspaces — the upgrade changes no
    provider's routing — and one added with sign-in off, where there is one
    tenant and no workspace to file it under. Each ticket follows its repo
    as before: the `default` workspace's repo row, a row with no workspace,
    else the one workspace that registered the URL; the Issues page shows
    its tickets to the founding workspace and deployment admins. With
    sign-in on, Settings → Tickets marks it **Needs a workspace** until a
    deployment admin picks one.
  - **Workspace deleted** (no workspace, not deployment-wide): the row
    stays, syncs nothing and shows nothing, and is never handed to another
    workspace or back to deployment-wide routing; Settings marks it **Needs
    a workspace**.

## The deployment's own

A configuration row with **no workspace** — a `global` secret, a repo-scoped
secret saved before secrets had a workspace, a legacy connection, MCP server,
skill or installed skill, the agent-settings row — is the **deployment's**.
It is read by the founding workspace (the oldest; `foundingWorkspaceId`, the
rule `requireDeploymentAdmin` uses) and by callers with no workspace. Any
other workspace reads it only when a deployment admin shares it as a
**deployment default** (`deployment_default = true`); otherwise it resolves
inside the workspace and never silently falls through to whatever has no
workspace. One rule, one place: `apps/api/src/services/deployment-defaults.ts`
(`readsAllDeploymentRows`, `workspaceOrDeploymentDefault`, `mayReadRow`).

| Deployment row                                | Founding workspace | Any other workspace         |
| --------------------------------------------- | ------------------ | --------------------------- |
| Unshared (`deployment_default = false`)       | reads it           | doesn't see or get it (404) |
| Shared as a deployment default                | reads it           | reads it, after its own     |
| Picked by name by work (pod secret, `${{X}}`) | reads it           | never (shared or not)       |

- **Changing** a deployment row (PATCH / DELETE / test a connection, MCP
  server, skill or installed skill) takes deployment authority
  (`hasDeploymentAuthority`; `routes/deployment-rows.ts`): a workspace admin
  gets a 403, so nobody in workspace A changes what workspace B runs with.
- **Sharing**: `deploymentDefault: true | false` in the PATCH of a deployment
  connection, MCP server, skill or installed skill, and
  `PUT /api/secrets/:name/deployment-default` for a secret. Deployment admins
  only; a workspace's own row can't be shared (400).
- **Upgrading** changes nothing: migration `1796000200_workspace_scoped_config`
  shares every deployment row that exists when it runs (private and legacy
  `user:<id>` tokens excepted) and gives existing ticket providers the founding
  workspace. Rows a deployment admin saves afterwards start unshared.
- **A new configuration table** with a nullable `workspace_id` goes through
  these helpers from day one (a future plugins table included).
- **In the app**, every deployment row in Settings (Deployment secrets, MCP
  servers, Custom and Marketplace skills) and on the Connections page carries
  a tag — "Deployment · every workspace" or "Deployment · founding workspace"
  — that a deployment admin clicks to share or stop sharing it.
- **GitLab** follows the same rule: a workspace's own servers and tokens
  (Workspace Settings → GitLab, [GitLab per workspace](workspace-gitlab.md))
  come first; the deployment's `GITLAB_TOKEN` / `GITLAB_TOKEN_<HOST>` /
  `GITLAB_HOST` only where it may read them. The API's environment tokens
  serve the founding workspace alone.
- **Events stay in their workspace.** A notification webhook gets the events
  of its own workspace's work; a webhook with no workspace (the
  deployment's) only the founding workspace's and those with no workspace.
  The organization Slack webhook (`SLACK_WEBHOOK_URL`) resolves like any
  secret: the workspace's own, then the deployment's where it may read it.
- Work elsewhere can't pick a `global` secret as a pod secret or name one in a
  connection's or MCP server's `${{NAME}}` (`mayUseDeploymentSecrets`), shared
  or not. A connection is assigned only to its own workspace's repos.
- **MCP servers, skills and prompts** have an `owner_user_id` too. Members may
  add private ones; the organization's MCP servers still need an admin. A
  prompt's name is unique per scope (`prompt_templates_scope_name_key`), not
  across the instance. Prompts with no workspace (the starter prompts, the
  deployment's defaults) are everyone's to read and only a deployment admin's
  to change. Work linked to a saved prompt (`promptTemplateId`) may use its
  own workspace's or the deployment's, the organization's or its owner's own
  (`promptUsableBy`), checked when it is saved and when it renders.
- `buildAgentEnvironment` gives a pod the organization's connections, MCP
  servers and skills plus its owner's private ones; `GET /api/work/environment`
  marks the private items (`private: true`).

## The UI

One vocabulary everywhere: pickers say **Organization / Private**; lists are
**sectioned** Organization / Private / Other people's (the last for admins);
a chip says **Private** (or **Private · Name** for someone else's).

- `apps/web/src/lib/owner.ts` — `ownerScope(row, viewerId)`, counts, filters.
- `hooks/use-current-user.ts` — one `useCurrentUser()` (`userId`, `isAdmin`,
  `isDeploymentAdmin`) in place of per-component `/api/auth/me` calls.
- `components/ui/owner-segments.tsx` (`OwnerSegments`, `useOwnerFilter` →
  `?owner=`), `scoped-list.tsx` (`ScopedList`), `owner-picker.tsx`
  (`OwnerPicker`), `owner-chip.tsx` (`OwnerChip`). The Secrets page is the
  exemplar; Connections, Model providers, MCP servers, Skills, Prompts, the
  Work list and the New work form use the same pieces. "+ New" opens on the
  scope being viewed.
- iOS and Android group their Secrets, Connections and Model providers screens
  the same way and tag private Work rows.

## Testing

`apps/api/src/services/ownership.int.test.ts` — two members and an admin in
one workspace, every resource kind, the secret round trip through the route,
and the boot-time heal of private secrets saved before the fix.
`apps/api/src/services/workspace-scoped-config.int.test.ts` — two workspaces
and the founding one: lists and pods for every configuration kind, secrets,
assignments, and changing / sharing a deployment row over HTTP;
`apps/api/src/db/workspace-scoped-config-migration.int.test.ts` — the upgrade.
