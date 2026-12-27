# Security Policy

## Reporting Vulnerabilities

If you discover a security vulnerability in Optio, please report it responsibly:

1. **Do not** open a public GitHub issue for security vulnerabilities.
2. Use GitHub's **private vulnerability reporting** for this repository: open the **Security** tab and choose **Report a vulnerability** (or go directly to <https://github.com/jonwiggins/optio/security/advisories/new>). Include:
   - A description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Suggested fix (if any)
3. You will receive an acknowledgment within 48 hours.
4. We will work with you to understand the issue and coordinate a fix before any public disclosure.

We ask that you give us reasonable time to address the issue before disclosing it publicly.

## Current Security Posture

### Authentication and authorization

The web UI and API require sign-in (GitHub, Google, GitLab or generic OIDC; see
`docs/sign-in.md`) unless `OPTIO_AUTH_DISABLED=true`, which is for local
development only. Sessions and personal access tokens are random 256-bit values
stored as SHA-256 hashes. Workspaces enforce admin / member / viewer roles, and
work, secrets and connections are either the organization's or one person's
(`docs/scope.md`). Actions on the whole deployment (global secrets, the Claude
token, ticket providers, cluster pods and upgrades) need a deployment admin:
anyone who can sign in can create a workspace and be its admin.

With GitHub or OIDC sign-in and no allowed domains, anyone with an account at
that provider can sign in. Restrict sign-in (allowed domains, your IdP) or keep
Optio on a private network.

### Encryption at Rest

Secrets stored in the database (e.g., API keys, tokens) are encrypted using **AES-256-GCM** with a configurable encryption key. Each secret has its own initialization vector (IV) and authentication tag. The encryption key is provided at deployment time via the `encryption.key` Helm value or the `OPTIO_ENCRYPTION_KEY` environment variable (`docs/cryptography.md`).

### Agent Execution

Agents (Claude Code, Codex, Copilot, Gemini, OpenCode, Cursor, Pi, OpenClaw) run inside isolated Kubernetes pods with git worktrees. Each task gets its own worktree within a shared repo pod. Agent pods use a separate ServiceAccount with no RBAC and no automounted Kubernetes token; only the API's ServiceAccount can manage pods.

Every agent runs with its permission checks skipped (Claude Code's `--dangerously-skip-permissions` and the equivalent for the others), which means the agent has full access to the filesystem and can execute arbitrary commands within the pod. This is necessary for the agent to function but means you should treat the pod environment as untrusted after agent execution.

Agents read untrusted text (issues, PR diffs, web pages) and must be assumed prompt-injectable. Agent pods get no Kubernetes token, a separate service account, and GitHub App tokens limited to their repo. Enable `networkPolicy.enabled` in production so agent pods reach only the API and the internet (cloud metadata is denied by default). Ask Optio always runs in an agent pod of its own, never as a child of the API process (`docs/optio-assistant.md`).

The [supply chain review](docs/audits/security-review-2026-12-27.md) covers dependency provenance, merged changes and image builds. The [11 December security review](docs/audits/security-review-2026-12-11.md) covers trigger secrets, webhook signatures and Local hook authentication.

Past reviews and their open items: `docs/security-review-2026-10.md`, `docs/audits/security-audit-2026-10-26.md`, `docs/security-audit-2026-10-26.md`, `docs/audits/code-hygiene-2026-11-07.md` (headers, cookies, CORS, secret scanning, risky-pattern sweep).

### Supply chain

What guards the code that builds and tests Optio (`.github/`):

- **SHA-pinned actions.** Every third-party GitHub Action is pinned to a full commit SHA with a trailing `# vX.Y.Z` comment, in the workflows and in `.github/actions/setup`. A tag can be moved; a commit cannot. Every workflow sets `permissions` per job: the token can write packages only in the jobs that push images, Pages only in the job that deploys, and `actions/checkout` never persists its credentials.
- **Dependabot** (`.github/dependabot.yml`) bumps the actions, the pnpm workspace, the agent images' CLIs, the base images and the Android app weekly, grouped, with a one-week cooldown on new releases.
- **CodeQL** (`codeql.yml`) analyzes the TypeScript / JavaScript and the workflows themselves on every change to `main`, on pull requests and weekly; results are in the repository's Security tab.
- **Workflow linting.** CI's `checks` job runs `zizmor` (template injection, credential persistence, excessive permissions, unpinned actions; medium severity and up fails) and `actionlint` (syntax, expressions, `run:` scripts through shellcheck) against `.github/`.
- **Dependency audit.** The same job runs `pnpm security:audit` (`scripts/audit-dependencies.mjs`, which fails on any known vulnerability not covered by a reviewed override) and `npm audit` for the two image lockfiles. The OpenClaw image's audit (`scripts/audit-openclaw-image.mjs`) accepts one listed set of 22 node-tar advisories for the `tar` 7.5.24 pinned under OpenClaw (no 7.x release fixes those 22, and `tar` 8 breaks `openclaw backup`); any other advisory fails it, and the exception goes when an OpenClaw release works on `tar` 8.0.2 or later.
- **Images.** The Dockerfiles take their base images by digest (`image:tag@sha256:…`), and the API launcher comes from the frozen workspace lockfile. The default Pi and OpenClaw installs use committed lockfiles. Other npm CLI installs pin the top-level version but still resolve transitive dependencies during the build. The default Cursor and OpenCode installs check the archive against a per-architecture SHA-256 before extracting it.

## Production Deployment Recommendations

If you plan to deploy Optio beyond a local development environment, consider the following hardening measures:

### Authentication and Authorization

- Configure a sign-in provider and restrict it (allowed domains, your IdP); never set `OPTIO_AUTH_DISABLED` outside local development
- Use the built-in workspace roles (admin / member / viewer) and keep deployment admins to a short list (`OPTIO_DEPLOYMENT_ADMINS`) — shorter still if they are admins of every workspace (Settings → Access → Admins of every workspace, `OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES`)

### Network Security

- Deploy behind a **reverse proxy** (nginx, Traefik, Caddy) that handles TLS termination
- Use **Kubernetes NetworkPolicies** to restrict pod-to-pod traffic within the cluster
- Restrict API and WebSocket access to known IP ranges or VPN connections
- Enable TLS for PostgreSQL and Redis connections

### Secrets Management

- Set a signing key on each generic webhook and [require signatures across the deployment](docs/trigger-delivery.md#requiring-signatures-across-a-deployment) with `webhook.requireSigned: true`.
- Use a dedicated secrets manager (HashiCorp Vault, AWS Secrets Manager, GCP Secret Manager) instead of the built-in encrypted-at-rest storage for high-sensitivity credentials
- Rotate the encryption key periodically
- Never log or expose secret values — Optio already enforces this in code, but verify in your deployment

### Kubernetes Hardening

- Run agent pods with a **read-only root filesystem** where possible
- Set resource limits (CPU, memory) on agent pods to prevent resource exhaustion
- Use **Pod Security Standards** (restricted or baseline) for the Optio namespace
- Limit the ServiceAccount permissions to the minimum required
- Consider using a container runtime sandbox (gVisor, Kata Containers) for agent pods

### Monitoring and Auditing

- Enable audit logging for the Kubernetes API server
- Monitor the `task_events` and `pod_health_events` tables for anomalous activity
- Set up alerts for failed tasks, crashed pods, and unusual agent behavior
- Review agent-generated PRs before merging — do not blindly auto-merge in production

### Supply Chain

- Pin container image versions in the Helm chart rather than using `latest`
- Scan agent images for vulnerabilities before deployment
- Use a private container registry with image signing

## Supported Versions

Optio is pre-1.0 software. Security fixes will be applied to the latest release only. There is no long-term support for older versions at this time.
