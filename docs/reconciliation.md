# Reconciliation Control Plane

Optio drives task and pod state through a Kubernetes-style reconciliation loop. A worker observes the world, runs a pure decision function, and applies a single typed action — gated by compare-and-swap so concurrent observers cannot trample each other.

This guide covers what the loop does, the configuration surface, and how to debug a decision.

## Why a reconciler

Before v0.2.0, state transitions lived inside the workers that produced them: `task-worker` advanced provisioning and running, `pr-watcher-worker` advanced PR state, `workflow-worker` advanced standalone runs, `repo-cleanup-worker` failed crashed pods. Each was correct in isolation but together they had three structural problems:

1. **Lost events left rows stuck.** A dropped websocket message or a crashed subscriber could strand a task in `provisioning` forever.
2. **No single decision point.** Two workers could attempt overlapping transitions on the same row.
3. **Hard to test.** Decisions were tangled with I/O, so most logic was exercised only through integration tests.

The reconciler centralizes the decision step. Workers still produce events and execute side effects (spawning pods, running agents, polling GitHub), but PR-driven transitions, auto-merge, auto-resume, review launch, stall and pod-death detection, and control-intent handling all flow through the reconciler.

## How a reconcile pass runs

```
Event source (state change, webhook, periodic resync)
   │
   ▼
reconcile-queue  (BullMQ, dedup by `${kind}__${id}`)
   │
   ▼
reconcile-worker pops { kind: "repo" | "standalone", id }
   │
   ▼
buildWorldSnapshot(ref)
  - read run row, pod state, PR status, deps, capacity, heartbeat
  - run reads in parallel, record per-source errors
   │
   ▼
reconcileRepo(snapshot)        ← pure function, no I/O
reconcileStandalone(snapshot)  ← pure function, no I/O
   │
   ▼  (Action union)
executeAction(action, snapshot)
  - state mutations: CAS-update row, then delegate to
                     taskService.transitionTask() for fan-out
  - side effects: enqueue agent jobs, call platform.merge,
                  launch review subtask, etc.
   │
   ▼
Telemetry: reconcile.decision { kind, id, action, reason, outcome }
```

A snapshot is frozen — once read, the decision function only sees that point-in-time view, and the executor's CAS check refuses to write if the row moved underneath it. A failed CAS re-enqueues the job for a fresh pass rather than retrying with stale data.

## What it reconciles

Four run kinds, four state machines. The `RunKind` discriminator is `"repo" | "standalone" | "pr-review" | "persistent-agent"` (see `packages/shared/src/reconcile/types.ts`).

### Repo runs (`tasks` table)

States: `pending`, `waiting_on_deps`, `queued`, `provisioning`, `running`, `needs_attention`, `pr_opened`, `completed`, `failed`, `cancelled`.

The repo decision function evaluates capacity, dependency state, pod health, PR status (CI, review, merge), heartbeat staleness, and the per-task auto-merge / auto-review settings. Actions it can return:

| Action             | When                                                               |
| ------------------ | ------------------------------------------------------------------ |
| `transition`       | A state change is justified by the snapshot                        |
| `launchReview`     | PR is open, CI passed, review agent is enabled and not yet running |
| `autoMergePr`      | PR is approved, CI green, auto-merge enabled                       |
| `resumeAgent`      | Reviewer requested changes, auto-resume enabled                    |
| `requeueForAgent`  | Task is queued but capacity is now available                       |
| `patchStatus`      | Non-state metadata needs to be written (e.g., heartbeat, attempts) |
| `deferWithBackoff` | A required read failed; defer and retry with exponential backoff   |
| `noop`             | The world matches the desired state                                |

A run in `pr_opened` can still have its agent working (a run moves there as soon as its PR url is known). While the run is attached and not stalled ([stall detection](#stall-detection-silence-and-quiet-work): its last output is within the threshold, or its processes are working through a silent command), the decision is `noop` (`agent_still_running`): review, auto-merge, auto-resume and the `needs_attention` flag wait. A merged or closed PR is settled without waiting.

### Standalone runs (`workflow_runs` table)

States: `queued`, `running`, `completed`, `failed`. Simpler — the decision function reads pod state and decides whether to enqueue the agent, transition, or back off.

### PR-review runs (`pr_reviews` table)

External PR reviews — code-review subtasks for PRs that aren't tied to a Repo Task. The decision function tracks pod state, review-agent completion, and re-runs on push events when configured. Lifted out of the Repo Task pipeline so external PRs can be reviewed without going through the worktree flow.

### Persistent Agent runs (`persistent_agents` table)

The state machine is **cyclic** rather than terminal — agents return to `idle` after each successful turn rather than transitioning to a terminal state.

States: `idle`, `queued`, `provisioning`, `running`, `paused`, `failed`, `archived`.

```
idle ── pending msg / intent ──▶ queued ──▶ provisioning ──▶ running
  ▲                                                              │
  └────────────────── turn halted (success) ─────────────────────┘
```

The Persistent Agent decision function (`reconcile-persistent-agent.ts`) considers: pending inbox messages, control intent (`pause`, `resume`, `restart`, `archive`), pod lifecycle mode (`always-on` / `sticky` / `on-demand`), pod warm-window (`keep_warm_until`), `consecutive_failures` against `consecutive_failure_limit`, and reconcile backoff. Actions it can return include `enqueueTurn`, `provisionPod`, `markIdle`, `pausePod`, `archive`, `failPermanently`, plus the standard `patchStatus` / `deferWithBackoff` / `noop`.

`paused` and `failed` require a manual `resume` control intent before the agent will act again. `archived` is terminal — the row is kept for history but no further turns are possible.

## Attachment: runs that outlive an API process

Every agent run — a Repo Task, a Job run, a persistent-agent turn, a PR-review run — lives in its pod under the **run protocol** (`packages/container-runtime/src/run-protocol.ts`, `docs/plans/scale-out.md` §1): a start exec launches the agent under a supervisor and returns; the agent's output goes to `output.ndjson` in its run directory; any API instance can attach to that file, append to the agent's stdin, or signal it. One instance at a time **streams** a run: the one holding its attachment.

The run's row carries the attachment (`exec_state`, `exec_pid`, `consumed_bytes`, `attached_by`, `attach_lease_until`; on `tasks` for Repo Tasks and Job runs, on `persistent_agent_turns`, on `pr_review_runs`). `apps/api/src/services/run-attachment.ts` owns them:

- **Hold.** The job that claims a run (its state-machine claim) takes the lease and renews it every 20 s; a lease lasts 60 s. `attached_by` names the **hold**, not just the instance (`<instance>/<nonce>`), and every write of the columns is a CAS on it — so an old attempt's job and a new attempt's job on the same instance are never mistaken for each other. A renewal that matches nothing means the run was taken or queued again: the stream is severed at once and the worker returns.
- **Start.** Once the supervisor runs, one update sets `exec_state = started`, `exec_pid`, `consumed_bytes = 0` and renews the lease. A task or review run stays `provisioning` (an agent turn's agent stays `provisioning`) until then, so `running` always means an agent some instance can attach to. A fresh start in a run directory stops a previous attempt's supervisor still alive there (TERM, up to 5 s, KILL, up to 5 s; one that survives fails the start with nothing touched), then moves that attempt's files aside — never truncated in place, so a straggler writing through an open descriptor never lands in the new output.
- **Claim** (a re-attach). One CAS: the agent was started (or its exit is half recorded), the run is still active (`provisioning`/`running`; a turn not finished) — a run already terminal is never claimed — and the lease expired or the attachment was closed, whoever held it. An attach job exits at once when a job of this process still holds the run.
- **Stream** (`streamRun`, the one loop every kind uses). The attach reads the output from byte 0. Lines that end at or before `consumed_bytes` were stored by an earlier attachment: they only feed the in-memory derivations (the PR tool-call tracker, the session id, the terminal event, the result digest — cost, tokens, auth failures — and a command's exit receipt). The rest become log rows, each chunk's batch stored **with the new offset in one transaction** (`appendRunLogsBatch`: the offset write is a CAS on the hold and the old offset), so a run that changes hands gets no duplicate and no gap. Offsets count bytes and move only at line ends. A re-attach reads the output by what the attempt ran (a Job run's recorded `agent_type`, a turn's recorded runtime), never a definition edited since.
- **Settle.** When the agent exited and its output is consumed, `settleRun` records `exec_state = exited` with the run's spend in the same statement, iff this hold has the run and nobody recorded the exit before — so cost is added once, whoever finishes the run. An instance that attaches to a run whose exit was recorded but whose state never moved finishes it without adding the spend again. A settle (or a stream) that lost the run tells `taken` (another hold has the same agent) from `reset` (the run was queued again, or a new attempt started): a reset job gives its pod slot back. The attached instance then removes the run directory, reading the tail of the agent's stderr in the same exec (a warning in the log; a failed, lost or silent run's error message carries it).
- **Letting go** (`endRunJob`, the one rule for every kind and every way a job ends). A job that started or claimed an agent and ends without finishing the run or leaving it for another instance — an error while setting the run up, a cancel or requeue under it — stops that agent first (TERM, scoped to its supervisor's pid, so a newer attempt in the same directory is never hit), unless its exit is recorded or another hold streams it; then it gives the lease and the slot back.
- **Errors past the start** (`onStreamError`). An error once the agent streams or settles — a database error writing the logs, a publish, a parser — is the instance's trouble, not the run's: the job gives the lease up (`attach_lease_until = now()`) without signalling the agent or failing the run, and the reconciler re-attaches. Attach jobs that fail one attempt are counted (`attachFailures` in the run row's jsonb — a task's or Job run's `metadata`, a review run's `metadata`, a turn's `wake_payload`; cleared when the attempt starts and when an attach job makes progress; the starting job's failure does not count): the third in a row fails the run with the last error, the way the kind fails a run, and its agent is stopped by the rule above.
- **Requeue.** Every path that sends a run back to `queued` (a task's transition, its force-redo, a Job run's retry or requeue, a review run's requeue) goes through `resetRunAttempt`: in the same transaction the attachment columns are cleared, and once it commits the last attempt's agent, if it was started, gets TERM (pid-scoped).
- **Detach.** On SIGTERM, before the workers close, every run still being set up or streamed is severed and its lease set to `now()`, so other instances pick the runs up in seconds. A run past its stream keeps its lease and finishes settling there (waited for up to 20 s, `OPTIO_DETACH_SETTLE_WAIT_MS`), so its result, transitions and callbacks happen once.

The reconciler decides from `snapshot.execution` (the row's attachment; the open turn's for an agent, the active run's for a review). A lease in the future is **attached**; a row with no lease yet is attached while it was written in the last two lease periods (claiming a run and taking its lease are two statements).

| Run is…                                      | Attachment                                        | Decision                                                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running` / `provisioning`                   | `exec_state` started or exited, lease expired     | **`reattach`**: enqueue the kind's attach job `attach__<run>__<expired lease ms>`; its handler claims by CAS (`claimAttachment`) and finishes the run from `consumed_bytes`, or exits when it loses           |
| `provisioning` (a Job run: `running`)        | never started, lease expired, held by an instance | **`requeueRun`**: the kind's own retry — a task, Job run or review run back to `queued` (a task's or Job run's counted as a failed start, see [Schema](#schema)), a turn halted and its agent back to `idle`  |
| `running`                                    | never started, never held                         | A run from before the protocol: a task needs attention, a Job run or agent fails as uncertain (what boot used to do)                                                                                          |
| `running`                                    | attached                                          | [Stall detection](#stall-detection-silence-and-quiet-work) — **only while attached**; an unattached run is re-attached first                                                                                  |
| `pr_opened`                                  | attached, not stalled                             | PR follow-through waits (`agent_still_running`), and the run still counts towards its repo pod's `active_count`. The lease renews on a timer, so a silent agent whose processes are idle stops holding either |
| any active state, pod `error` / `terminated` | any                                               | The existing pod-death transition                                                                                                                                                                             |

The executor applies `reattach` under the version CAS without writing anything (`updated_at = updated_at`), so a worker finishing the run at the same moment never loses its own CAS. The attach job's id dedupes every pass that saw the same expiry; jobs are removed when done, so the next expiry gets a new one.

A worker's job lasts as long as its stream, so the run queues use `lockDuration` 60 s and `stalledInterval` 30 s; a stale BullMQ re-delivery is a no-op (the run is no longer queued, or its claim CAS loses). Cancelling a run (any kind) signals its process group from whichever instance took the request (`signalRun`: the pod and run directory from the database); a mid-run message to a task is appended to its agent's stdin by the route (`task-message-delivery.ts`); the reconciler's stall and pod-death failures stop a still-running agent the same way. A boot fails nothing: it re-enqueues `queued` work, repairs pod slot counts, sweeps expired attachments and kicks a resync.

### Stall detection: silence and quiet work

A running repo task or Job run is failed as stalled (`stall_detected`) when nothing shows it is getting anywhere. Two things count as progress, and neither a running pod nor an open stream is one of them:

1. **Output.** Every agent event the worker parses moves `last_activity_at`. A run silent for less than its **stall threshold** is healthy.
2. **Quiet work.** A harness prints nothing while it waits on a command: a commit hook that formats and typechecks the repository, a test suite, a build. So while the output is silent, the worker streaming the run reads the CPU time its process tree has used (`probeRun`: a short exec that sums `/proc/<pid>/stat` over the run's supervisor and every descendant, walked by parent pid because an agent runs its tool calls in sessions of their own). Two readings that show the tree used at least `OPTIO_STALL_PROBE_MIN_CPU_PERCENT` of one core in between move `last_progress_at`. A run silent past its threshold stays healthy while its processes were seen working within the last threshold.

The second allowance is bounded: once a run has printed nothing for the **quiet-work limit** (`OPTIO_STALL_QUIET_WORK_LIMIT_MS`, 30 minutes), it is failed however busy its processes are, with an error that says so (`quiet_work_limit_reached`). A command that neither prints nor uses CPU (a `sleep`, a hung network call, a prompt waiting for input) is stuck as far as Optio can tell, and is failed at the threshold as before. If your repository's commands legitimately wait on something else for longer than that, raise its threshold.

| Run state                                                      | Decision                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------- |
| Printed within the threshold                                   | healthy                                                             |
| Silent past the threshold, processes working, within the limit | healthy (quiet work)                                                |
| Silent past the threshold, processes idle for a threshold      | `stall_detected`: `Agent stalled: no activity for Ns`               |
| Silent past the quiet-work limit, processes still working      | `stall_detected`: `Agent stalled: no output for Ns. Its processes…` |

The threshold is the run's own: its repo's `repos.stall_threshold_ms` when set (the registration in the task's workspace), else `OPTIO_STALL_THRESHOLD_MS`. Job runs have no repo and use the deployment's. The quiet-work limit never shortens a threshold: with a threshold at or above the limit, only output counts, and nothing is probed. `OPTIO_STALL_QUIET_WORK_LIMIT_MS=0` turns quiet work off everywhere.

What keeps this from hiding a dead run:

- **One attempt.** A reading names its supervisor (pid and start time); readings of different supervisors are never compared, and the worker writes `last_progress_at` only while its hold still has the run. A retry starts with it cleared, and work recorded at or before the last output is ignored, so a previous attempt's processes never vouch for the next one.
- **Process loss.** A run whose supervisor is gone has no reading. The attach stream reports it lost, or the pod-death transition fires, exactly as without quiet work.
- **Cancellation.** A cancel signals the run's process group whatever it is doing; the watch stops with the stream and records nothing afterwards.
- **Readings are data.** A process name is cut out of its `stat` line, never interpreted, and a reading that does not parse as numbers is no reading.

A run that prints steadily is never probed. The first reading after the output goes silent is a baseline, so work shows within three probe intervals (at most 30 s each, a fifth of the threshold when that is shorter).

The same rule (`assessStall` in `@optio/shared`) drives the task's `stalled` flag in the UI (`activity_substate`, the cleanup worker) and whether a `pr_opened` task still holds its pod, by its own repo's threshold. A **command Job** (no agent) is the exception it always was: its output is the command's own, so it stays alive while its stream is open.

The cleanup worker's older stale sweep (`OPTIO_STALE_TASK_MS`, 10 minutes without a row write, then `needs_attention`) is for runs nobody streams. It leaves a running task alone while a worker holds its attachment lease, and for as long again after a started run's lease ends (an API restart, until the attach sweep has it streamed again), so a repo threshold longer than ten minutes is honored. In return the reconciler decides an attached task's stall before anything about its PR: a PR that cannot be read, or that is not the task's, defers every other decision but never keeps a hung agent running.

### When Claude Code returns a result but stays open

A background command can keep the CLI running after a successful turn. On Docker and Kubernetes, Optio closes stdin when Claude Code returns a result. If a running repo task or PR review stays quiet and open for another minute, Optio adds a warning to the run log. Check the background work and cancel manually if appropriate. This warning leaves the process running by default. Ordinary stall detection and manual cancellation continue to apply.

To request one TERM after sustained silence, set `OPTIO_CLAUDE_RESULT_STOP_MS` on the API to a whole number from `120000` through `86400000` milliseconds. For example, `180000` gives the agent about three minutes after its result and at least two minutes after the warning. Choose a delay below the deployment’s ordinary stall threshold. Missing or invalid values leave the new stop disabled.

Any subsequent output byte cancels the pending stop. The stop also skips runs that received additional input. The API rechecks the current attempt, lease and state, and the pod checks output, stderr activity, closed stdin, supervisor identity and the exit file. Optio continues reading the actual exit and uses the existing result logic. This applies only to completed Claude Code turns in headless repo tasks and PR reviews. Planning and approval waits, review chat, terminals, Local agents, Jobs, persistent agents and other harnesses are excluded.

## Producers

Several things enqueue a reconcile job:

1. **State-change events.** `taskService.transitionTask`, `workflow-worker`'s `transitionRun` helper, and the persistent-agent worker's per-turn finalizer all fire `enqueueReconcile` after every successful transition. Anywhere the codebase changes a run's state, the reconciler is woken within milliseconds.
2. **PR poll updates.** The `pr-watcher-worker` polls open PRs every 30s, writes refreshed `prState` / `prReviewStatus` / `prReviewComments` to the row, then enqueues a reconcile, which reads the PR itself. `prChecksStatus` is the reconciler's to write: it is the value the decision function compares the PR's checks with to see that CI just failed or passed, so a watcher that wrote it first would hide every change from it. A pass that acts on the checks (a CI-fix resume, a review launch, an auto-merge attempt) records the status it acted on with its version check, so one failing head is resumed once; a pass that does something else first leaves the row's checks status one tick behind. The row holds no head SHA: a new head whose CI is already failing the first time a pass sees it (CI that fails within one watcher interval of the push) is not told apart from the failure already acted on.
3. **Pod-health events.** When `repo-cleanup-worker` detects a crashed or OOM-killed pod, it marks worktrees dirty and enqueues a reconcile for each affected task — the reconciler observes `pod.phase=error` from the snapshot and fires the FAILED transition.
4. **Persistent Agent wakes.** `wakeAgent()` (called from the inbox API, the inter-agent HTTP API, the workflow-trigger worker on `target_type='persistent_agent'`, and the cleanup worker on warm-window expiry) enqueues a reconcile so the decision function picks up new messages or intents.
5. **Control intents.** UI/API actions that set `control_intent` (`cancel`, `retry`, `resume`, `restart`, `pause`, `archive`) enqueue a reconcile so the decision function applies the intent.
6. **Periodic resync.** Every 5 minutes (configurable) the resync worker scans non-terminal runs across all four tables and enqueues each one. Safety net for any signal that's lost. Every boot asks for one pass at once.
7. **The attach sweep.** Every 30 s (`attach-sweep`, one BullMQ job scheduler every instance upserts) every active run whose attachment expired — on `tasks`, `pr_review_runs`, `persistent_agent_turns` — gets a reconcile pass, which re-attaches it. A killed instance's runs move on within a lease period plus a sweep.

The queue dedups by `${kind}__${id}`, so multiple producers do not amplify load.

## Configuration

| Env var                             | Default            | Purpose                                                                               |
| ----------------------------------- | ------------------ | ------------------------------------------------------------------------------------- |
| `OPTIO_RECONCILE_CONCURRENCY`       | `4`                | Parallel reconcile jobs                                                               |
| `OPTIO_RECONCILE_LOCK_MS`           | `30000`            | BullMQ job lock — hard kill for runaway jobs                                          |
| `OPTIO_RECONCILE_RESYNC_INTERVAL`   | `300000` (5 min)   | Full sweep cadence for non-terminal runs                                              |
| `OPTIO_STALL_THRESHOLD_MS`          | `300000` (5 min)   | How long a run may be silent with nothing working; a repo's `stall_threshold_ms` wins |
| `OPTIO_STALL_QUIET_WORK_LIMIT_MS`   | `1800000` (30 min) | How long working processes may keep a silent run alive; `0` counts output only        |
| `OPTIO_STALL_PROBE_INTERVAL_MS`     | `30000`            | The longest gap between two readings of a silent run's processes                      |
| `OPTIO_STALL_PROBE_MIN_CPU_PERCENT` | `5`                | The share of one core, between two readings, that counts as work                      |
| `OPTIO_MAX_AUTO_RESUMES`            | `10`               | Cap on `auto_resume_*` events between manual actions                                  |
| `OPTIO_ATTACH_LEASE_MS`             | `60000`            | How long a run's attachment lasts without a renewal                                   |
| `OPTIO_ATTACH_RENEW_MS`             | `20000`            | How often the attached instance renews it                                             |
| `OPTIO_ATTACH_SWEEP_INTERVAL_MS`    | `30000`            | How often expired attachments get a reconcile pass                                    |
| `OPTIO_DETACH_SETTLE_WAIT_MS`       | `20000`            | On shutdown, how long runs past their stream may settle                               |

## Schema

The `tasks`, `workflow_runs`, `pr_reviews`, and `persistent_agents` tables each carry the same three reconcile columns, and `tasks` and `workflow_runs` three `provisioning_*` ones more (`tasks` and `workflow_runs` got them via migration `1776686400_reconcile_columns.sql`; `persistent_agents` includes them in its own migration):

| Column                    | Type          | Purpose                                                     |
| ------------------------- | ------------- | ----------------------------------------------------------- |
| `control_intent`          | `text`        | Operator-set intent: `cancel`, `retry`, `resume`, `restart` |
| `reconcile_backoff_until` | `timestamptz` | Defer further reconciliation until this time                |
| `reconcile_attempts`      | `integer`     | Backoff exponent counter                                    |
| `provisioning_retries`    | `integer`     | Failed starts in a row, before the agent started            |
| `provisioning_retry_at`   | `timestamptz` | When a run that couldn't start is tried again               |
| `provisioning_error`      | `text`        | Why it couldn't start                                       |

A task or Job run that can't be provisioned (its pod, its secrets, the write that records them) goes back to `queued` with the three `provisioning_*` columns and `reconcile_backoff_until` set in the same write: every job that could start it, the worker's own or the reconciler's, waits until `provisioning_retry_at`. The waits grow, 30 seconds, 1, 2, 5 and 10 minutes; after the fifth retry, about 18 minutes in all, the run fails (`services/provisioning-retry.ts`). A failure that a retry can't fix, such as an image that isn't on the node, isn't retried this way. If the queue loses the delayed job, the resync starts the run once the wait is over. A claim checks the wait in its own write, and a worker records a failed start only for the attempt it claimed.

A task's Cancel lands in `queued`, `provisioning` and `running` alike. While its pod is being made there is no agent to stop: the worker checks the task's state (a Job run's too) once the pod is up and again just before it starts the agent, starts nothing for a run that moved on, and gives the pod's slot back. What a resume brings, its message and session and the branch to go on from, is moved from the queue's job to `metadata.resume` on the task's row by the first worker that sees it, so whichever job starts the task has it. The write that records the agent's start removes it, and so do a cancel and a Redo; it stays when the retries run out. No API answer, event or tool includes it: the schema's `metadata` column leaves it out of every read (`services/resume-data.ts`).

A run whose API instance went away while setting it up counts as a failed start too, and so does one whose failure couldn't be written down (both are `requeueRun`). The first in a row is started again at once, so a restart or a deploy adds no wait; each one after that waits, first 30 seconds, then longer.

Waiting for a pod that another run is creating isn't a failed start, however long it takes: that run's own failures are counted. It is one when nobody is creating the pod, for instance a StatefulSet's pod that a quota refuses, which its controller alone could still bring up.

- While it waits, the run's `pendingReason` says why and when it tries again; its error message stays empty, and no failure is reported (`workflow_run.failed`, email) until the last try. Once the wait is over it says nothing of the kind, whatever holds it then: capacity, a usage budget, the agent-work pause. Those set `reconcile_backoff_until` too, which is why the wait has a column of its own.
- A person's Retry (or Run now, for a task) starts it now, with every retry again.
- The count starts over when an agent starts or a person retries. Waiting for capacity leaves it alone, and so does waiting for a pod another run is starting: if that pod isn't up in time or fails, the run goes back to `queued` and picks again at once, without spending a retry.

All are nullable / default zero, so no backfill was required.

## Code map

| File                                                          | Role                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| `packages/shared/src/reconcile/types.ts`                      | `RunKind`, `RunRef`, `WorldSnapshot`, `Action` unions  |
| `packages/shared/src/reconcile/reconcile-repo.ts`             | Pure decision logic for repo runs                      |
| `packages/shared/src/reconcile/reconcile-standalone.ts`       | Pure decision logic for standalone runs                |
| `packages/shared/src/reconcile/reconcile-pr-review.ts`        | Pure decision logic for external PR reviews            |
| `packages/shared/src/reconcile/reconcile-persistent-agent.ts` | Pure decision logic for Persistent Agents              |
| `apps/api/src/workers/reconcile-worker.ts`                    | BullMQ consumer + resync worker                        |
| `apps/api/src/services/reconcile-snapshot.ts`                 | Builds the frozen world view                           |
| `apps/api/src/services/reconcile-executor.ts`                 | CAS-gated mutations; delegates to `taskService`        |
| `apps/api/src/services/reconcile-queue.ts`                    | Queue setup and dedup-aware enqueue helpers            |
| `packages/shared/src/reconcile/attachment.ts`                 | The pure reading of a run's attachment                 |
| `apps/api/src/services/run-attachment.ts`                     | Hold, claim, stream, settle, detach; the attach job    |
| `apps/api/src/services/run-output-digest.ts`                  | A run's result, read line by line as it streams        |
| `packages/shared/src/utils/is-stalled.ts`                     | `assessStall`: silence, quiet work, and the limit      |
| `apps/api/src/services/run-progress.ts`                       | The worker's watch of a silent run's processes         |
| `apps/api/src/services/stall-settings.ts`                     | Stall thresholds and probe settings, read in one place |
| `apps/api/src/workers/attach-sweep-worker.ts`                 | Reconcile passes for expired attachments               |
| `apps/api/src/db/migrations/1776686400_reconcile_columns.sql` | Schema columns for `tasks` + `workflow_runs`           |

Decision logic is exhaustively tested in `packages/shared/src/reconcile/*.test.ts`. Because the decision functions are pure, every state machine edge case is covered without mocking I/O.

## Debugging a decision

Each decision emits a `reconcile.decision` log line. For example, a PR read
failure can produce the following entry.

```json
{
  "ref": { "kind": "repo", "id": "..." },
  "decision": "deferWithBackoff",
  "decisionReason": "world_read_failed:pr",
  "outcome": "applied",
  "outcomeReason": "backoff_written"
}
```

Search for `reconcile.pr_read_failed` with the same `runId` to find the retry
deadline and, for GitHub and GitLab HTTP errors, the status and any known
cause. Raw responses may contain sensitive data and stay out of these logs.
A task in `pr_opened` also gets a warning in its own log when the reconciler
records the delay. Polls during the delay report `reconcile_backoff_active`
without adding another warning. See [GitHub token permissions](pull-requests.md#fine-grained-github-tokens-for-pr-monitoring).
