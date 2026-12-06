import type { Metadata } from "next";
import { CodeBlock } from "@/components/docs/code-block";
import { Callout } from "@/components/docs/callout";

export const metadata: Metadata = {
  title: "Scheduled Tasks",
  description:
    "Run tasks on a cron schedule, via webhook, or in response to tickets. Scheduled tasks use the full Task pipeline (repo clone, setupCommands, secrets, PR tracking).",
};

export default function ScheduledTasksPage() {
  return (
    <>
      <h1 className="text-3xl font-bold text-text-heading">Scheduled Tasks</h1>
      <p className="mt-4 text-text-muted leading-relaxed">
        A scheduled Task is a reusable blueprint — a saved repo + prompt + agent configuration.
        Attach a trigger (cron schedule, webhook, or ticket event) and Optio spawns a fresh Task
        through the full pipeline on each firing: repo clone, setupCommands, secrets injection, PR
        tracking.
      </p>

      <Callout type="info">
        Both <strong>Repo Tasks</strong> (ends in a PR) and <strong>Standalone Tasks</strong> (no
        repo, logs + side effects) can be scheduled. The difference surfaces as the{" "}
        <code>type</code> field on the unified <code>/api/tasks</code> endpoint —{" "}
        <code>repo-blueprint</code> vs <code>standalone</code>.
      </Callout>

      <h2 className="mt-10 text-2xl font-bold text-text-heading">Common use cases</h2>
      <ul className="mt-3 list-disc pl-5 space-y-2 text-[14px] text-text-muted">
        <li>
          <strong className="text-text-heading">Daily CVE patching</strong> — run every morning,
          prompt the agent to update dependencies with security fixes and open a PR.
        </li>
        <li>
          <strong className="text-text-heading">Scheduled dependency bumps</strong> — weekly
          pnpm/npm updates.
        </li>
        <li>
          <strong className="text-text-heading">Webhook-driven tasks</strong> — external systems
          POST to trigger a fresh PR (e.g. a Sentry alert spawning a fix task).
        </li>
        <li>
          <strong className="text-text-heading">Ticket-driven tasks</strong> — every ticket with
          label <code>cve</code> creates a task from a security-specialized blueprint.
        </li>
      </ul>

      <h2 className="mt-10 text-2xl font-bold text-text-heading">From the dashboard</h2>
      <ol className="mt-3 list-decimal pl-5 space-y-2 text-[14px] text-text-muted">
        <li>
          Navigate to <strong className="text-text-heading">Work &rarr; New work</strong>. (The{" "}
          <strong className="text-text-heading">Scheduled run</strong> starting point sets up a cron
          run with no repo, a scheduled Standalone Task; pick a repository under Where to make it a
          scheduled Repo Task.)
        </li>
        <li>
          Under <strong className="text-text-heading">When</strong>, choose a trigger instead of{" "}
          <strong className="text-text-heading">Now</strong>.
        </li>
        <li>
          Pick the trigger (a schedule, a webhook, a ticket, or an event from GitHub, GitLab, Slack,
          Linear, Jira, Sentry, PagerDuty and others) and fill in its config. For ticket triggers,
          optionally filter by labels.
        </li>
        <li>Fill in the usual Where (repo), Who (agent) and What (prompt) answers.</li>
        <li>
          Click <strong className="text-text-heading">Save</strong>.
        </li>
      </ol>
      <p className="mt-3 text-text-muted leading-relaxed">
        The definition is saved and listed under{" "}
        <code className="text-text-heading">/work?view=recurring</code> (its page is{" "}
        <code>/tasks/scheduled/:id</code>). Each firing produces a regular Task at{" "}
        <code>/work/:id</code> that points back at the definition.
      </p>

      <h2 className="mt-10 text-2xl font-bold text-text-heading">API</h2>
      <p className="mt-3 text-text-muted text-[14px]">
        All examples below use the unified <code>/api/tasks</code> resource with a <code>type</code>{" "}
        discriminator. Legacy paths (<code>/api/task-configs</code>, <code>/api/jobs</code>) still
        work as aliases.
      </p>

      <h3 className="mt-6 text-lg font-semibold text-text-heading">Create a scheduled Repo Task</h3>
      <CodeBlock title="POST /api/tasks">{`POST /api/tasks
Content-Type: application/json

{
  "type": "repo-blueprint",
  "name": "Daily CVE patch",
  "title": "Patch security advisories",
  "prompt": "Check for security vulnerabilities in dependencies and open a PR with patches.",
  "repoUrl": "https://github.com/acme/web",
  "repoBranch": "main",
  "agentType": "claude-code",
  "priority": 50,
  "enabled": true
}`}</CodeBlock>
      <p className="mt-3 text-text-muted text-[14px]">
        For a scheduled Standalone Task, use <code>&quot;type&quot;: &quot;standalone&quot;</code>{" "}
        and omit <code>repoUrl</code>.
      </p>

      <h3 className="mt-6 text-lg font-semibold text-text-heading">Add a schedule trigger</h3>
      <CodeBlock title="POST /api/tasks/:id/triggers">{`POST /api/tasks/\${id}/triggers
Content-Type: application/json

{
  "type": "schedule",
  "config": { "cronExpression": "0 9 * * *" },
  "enabled": true
}`}</CodeBlock>
      <p className="mt-3 text-text-muted text-[14px]">
        Cron expressions are five-field (minute, hour, day, month, weekday), in UTC unless the
        config also names an IANA <code>timezone</code>. The worker polls every 60s by default
        (configure via <code>OPTIO_WORKFLOW_TRIGGER_INTERVAL</code>).
      </p>

      <h3 className="mt-6 text-lg font-semibold text-text-heading">Add a webhook trigger</h3>
      <CodeBlock title="POST /api/tasks/:id/triggers">{`POST /api/tasks/\${id}/triggers
Content-Type: application/json

{
  "type": "webhook",
  "config": { "path": "sentry-to-task" },
  "enabled": true
}`}</CodeBlock>
      <p className="mt-3 text-text-muted text-[14px]">
        The webhook path is globally unique. Upstream POST to <code>/api/hooks/sentry-to-task</code>{" "}
        — the payload becomes the task&apos;s <code>triggerParams</code> metadata and is available
        to the prompt template.
      </p>

      <h3 className="mt-6 text-lg font-semibold text-text-heading">Add a ticket trigger</h3>
      <CodeBlock title="POST /api/tasks/:id/triggers">{`POST /api/tasks/\${id}/triggers
Content-Type: application/json

{
  "type": "ticket",
  "config": { "source": "github", "labels": ["cve"] },
  "enabled": true
}`}</CodeBlock>
      <p className="mt-3 text-text-muted text-[14px]">
        Fires when the ticket-sync worker discovers a matching ticket. The ticket&apos;s
        source/externalId/title/body/labels/url are passed as params to the prompt.
      </p>

      <h3 className="mt-6 text-lg font-semibold text-text-heading">Manually spawn a run</h3>
      <CodeBlock title="POST /api/tasks/:id/runs">{`POST /api/tasks/\${id}/runs
Content-Type: application/json

{ "params": { "severity": "high" } }

Response:
{ "runId": "5b3ce588-fd6d-4682-a1c4-73f00d65ad24", "type": "repo-task" }`}</CodeBlock>
      <p className="mt-3 text-text-muted text-[14px]">
        For blueprints (<code>repo-blueprint</code>) this calls <code>instantiateTask()</code>. For
        Standalone Tasks it creates a <code>workflow_run</code>.
      </p>

      <h2 className="mt-10 text-2xl font-bold text-text-heading">Prompt templating</h2>
      <p className="mt-3 text-text-muted leading-relaxed">
        Title and prompt fields support <code>{`{{param}}`}</code> substitution and{" "}
        <code>{`{{#if param}}...{{/if}}`}</code> blocks. When a trigger fires, the trigger's payload
        (webhook body, ticket fields) is passed as params and substituted into the prompt. Link a
        saved prompt from <strong>Library &rarr; Prompts</strong> via <code>promptTemplateId</code>{" "}
        to share one prompt across several scheduled Tasks.
      </p>

      <h2 className="mt-10 text-2xl font-bold text-text-heading">Pausing and running</h2>
      <p className="mt-3 text-text-muted leading-relaxed">
        Every scheduled Task has an <code>enabled</code> flag, and every trigger has its own enabled
        flag. Pausing the scheduled Task stops all triggers from firing; pausing an individual
        trigger stops just that one. Open the row under <code>/work?view=recurring</code>: its page
        at <code>/tasks/scheduled/:id</code> has <strong>Pause</strong> / <strong>Resume</strong>{" "}
        and <strong>Run now</strong>, and a per-trigger toggle on its Triggers tab. (The old{" "}
        <code>/tasks/scheduled</code> list now redirects to the Recurring view.)
      </p>
    </>
  );
}
