# Choosing a pod per run

By default, Optio can reuse a repository pod for multiple tasks with the same
workspace, owner, purpose and access settings. The pod clones the repository
once and each run gets a separate git worktree. This saves startup time.

Choose **One per run** to give each new task and PR review a fresh clone,
home directory and pod. This prevents two runs from reading one another’s
worktrees and processes in a shared pod. Starting a pod takes longer, and
Optio skips the repository’s shared cache directories.

## Configure a repository

In **Library → Repos**, open the repository and expand **Pods → Pod scaling**.
Choose a pod scope, then save. Only workspace admins can change it.

| Setting            | API value | Behavior                                          |
| ------------------ | --------- | ------------------------------------------------- |
| Deployment default | `null`    | Follow the deployment setting, initially shared.  |
| Shared             | `"repo"`  | Reuse pods within the same execution boundary.    |
| One per run        | `"run"`   | Give each new task and PR review a dedicated pod. |

The API accepts `PATCH /api/repos/:id` with `{"podScope":"run"}`. Use
`{"podScope":null}` to restore the deployment default. A `Repo` manifest
can set `spec.podScope` to `run` or `repo`.

To set a deployment default, use Helm `agent.podScope: run` or set
`OPTIO_POD_SCOPE=run` on the API. The repository’s explicit setting wins. An invalid deployment setting blocks new runs that inherit it.
Interactive sessions, Jobs, persistent agents and Local work are unaffected.

## Retries and cleanup

Changing scope affects new runs. A retry or resume still looks for the same
run’s pod, even after a scope change. If its workspace, ownership, purpose
or credentials change, the previous pod no longer matches. Once the pod
has been reaped, a new attempt starts from a fresh clone and the pushed branch.

Review chat continues on the original pod, even after a scope change.
Teammates can participate when the review uses only organization credentials.
If the review uses personal credentials, only its creator can continue it.
Each turn keeps its own logs and worktree. A re-review starts a new session.
When another member starts it, Optio requires organization credentials.
If the original pod has been removed, credentials have changed, or Optio
cannot verify an older review’s owner and credentials, choose **Re-review**
to start a fresh session. The existing draft remains available if a chat fails.

The idle timeout (`OPTIO_REPO_POD_IDLE_MS`, ten minutes by default) applies
to pods that are free to remove. Unmerged work, preserved worktrees and
runs awaiting recovery can keep their pods longer. Cancelled and failed
tasks keep preserved worktrees indefinitely unless the deployment sets
`OPTIO_PRESERVED_WORKTREE_RETENTION_MS`. Expiry can discard unpushed work.

A pod whose tasks only wait on their pull requests or on a person keeps
running until they merge. With `OPTIO_WAITING_REPO_POD_RELEASE_MS` set, such
a pod is released once unused for that long: its StatefulSet is deleted and
its volume claims are kept, so its worktrees and agent sessions survive, and
the next run on it, such as a resume after review, starts it again. That run
waits for the pod to start, on the claims it kept even if
`agent.pvc.singleVolume` was switched since. Run-scoped pods are never
released, because their claims are deleted with them.

Bare pods use ephemeral storage. StatefulSets must support
`persistentVolumeClaimRetentionPolicy`. Optio checks the stored policy
before starting a dedicated pod and requests deletion of its home and
workspace claims on scale-down or deletion. The storage class determines
what happens to the underlying volumes. With `agent.pvc.singleVolume`, home
and workspace are two directories on one claim.

The task concurrency limit is the lower of `maxConcurrentTasks` and
`maxPodInstances × maxAgentsPerPod`, subject to `OPTIO_MAX_CONCURRENT`.
These settings bound active tasks. Preserved pods, idle pods and independent
PR reviews can raise the total pod count above that limit.
