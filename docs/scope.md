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
- **Private Job and connection activity** is visible only to its owner, even
  when an admin performs the action. This includes actions on runs, triggers
  and connection assignments. The action log, activity feed, counts and
  live activity stream check both the owner recorded at the time and the
  current owner. Sharing or deleting the resource keeps private entries
  private. For older entries, Optio looks up the surviving resource at
  upgrade time. Entries with no verifiable owner or workspace stay hidden
  from signed-in users. Local development with authentication disabled
  retains an unfiltered action log.
- **A private persistent agent** accepts messages from its owner and from the
  owner's other private agents; the organization's agents reach only the
  organization's (`/api/internal/persistent-agents/send|broadcast`).
- **Private secrets** (`scope = "user"`) are stored without a workspace, so
  every reader's lookup (by user alone) decrypts them. `GET /api/secrets`
  returns the organization's (instance-wide `global` rows and this
  workspace's repo-scoped rows), the caller's own, and — for an admin —
  members' private secrets by name. An admin deletes someone's with
  `DELETE /api/secrets/:name?scope=user&userId=<owner>` — only a member's
  (`getMembershipRole`): a deployment admin who is admin of every workspace
  (`OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES`, `docs/sign-in.md`) without
  belonging to it keeps their own private secrets out of its admins' reach.
- **The deployment's own** — global secrets (no workspace, written by a
  deployment admin) — belong to the founding workspace (the oldest;
  `foundingWorkspaceId`, the rule `requireDeploymentAdmin` uses). Work
  elsewhere can't pick a global secret as a pod secret or name one in a
  connection's or MCP server's `${{NAME}}` (`mayUseDeploymentSecrets`). The
  deployment's fixed uses (agent sign-in, git and cloud credentials) still
  serve every workspace.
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

Private Job and connection activity, and the workspace scope of the action
log and activity feed, against real Postgres (paths under `apps/api/src/`):

- `routes/private-actions.int.test.ts` — the owner, another member and an
  admin through both lists, their counts and the live stream: entries the
  owner's own requests record, an admin acting on a private resource, a
  resource that is shared, handed over or deleted, and the auth-disabled
  operator.
- `routes/optio-actions.int.test.ts`, `routes/activity.int.test.ts` — one
  workspace never reads another's entries, task events, pod events or alerts,
  whatever the filters; what has no workspace takes a deployment admin.
- `db/activity-workspace-scope.int.test.ts`, `db/action-audience.int.test.ts`
  — both upgrades on a deployment that already has history.

The unit tier checks the same conditions without a database:
`services/optio-action-service.test.ts`, `services/event-visibility.test.ts`,
`routes/activity.test.ts`, `routes/optio-actions.test.ts`.
