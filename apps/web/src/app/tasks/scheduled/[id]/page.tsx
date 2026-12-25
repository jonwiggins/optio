"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api-client";
import { usePageTitle } from "@/hooks/use-page-title";
import {
  ArrowLeft,
  Clock,
  Loader2,
  Pause,
  Pencil,
  Play,
  PlayCircle,
  Plus,
  Trash2,
  AlertCircle,
  CircleDot,
  FolderGit2,
  GitBranch,
  Laptop,
} from "lucide-react";
import { toast } from "sonner";
import { TriggerSelector, type TriggerConfig, cronIsValid } from "@/components/trigger-selector";
import { RunsAsBadge } from "@/components/runs-as-badge";
import { AgentIcon, TriggerIcon } from "@/components/brand-icon";
import { EventTriggerDetails } from "@/components/triggers/event-trigger-details";
import { isEventTriggerType } from "@optio/shared";
import { workOrigin } from "@optio/shared";
import { AgentAvatar } from "@/components/agent-avatar";
import { DetailHeader } from "@/components/detail-header";
import { StateBadge } from "@/components/state-badge";
import { EmptyState } from "@/components/empty-state";
import { Panel, PanelEmpty } from "@/components/ui/panel";
import { Segmented } from "@/components/ui/segmented";
import { Button, ButtonLink } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ManagedBanner } from "@/components/ui/managed-banner";
import { ChangedByAgentBanner } from "@/components/changed-by-agent";
import { ManagedChip } from "@/components/ui/managed-chip";
import type { ManagedBy } from "@optio/shared";

/**
 * A scheduled Task's runs and actions. Its five answers (when / where / who /
 * what / then) are edited in the unified work form at /work/:id/edit;
 * this page shows what it is and what it has done.
 */

type Tab = "runs" | "triggers";

interface TaskConfig {
  managedBy?: ManagedBy | null;
  /** Private work: whose it is (null = the organization's); `ownerName` when the API names them. */
  ownerUserId?: string | null;
  ownerName?: string | null;
  id: string;
  name: string;
  description: string | null;
  title: string;
  prompt: string;
  repoUrl: string;
  repoBranch: string;
  agentType: string | null;
  maxRetries: number;
  priority: number;
  runTarget?: "cluster" | "local";
  localHostId?: string | null;
  localDir?: string | null;
  localSessionMode?: "headless" | "interactive" | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface Trigger {
  id: string;
  type: string;
  config: Record<string, any> | null;
  enabled: boolean;
  lastFiredAt: string | null;
  nextFireAt: string | null;
}

function formatAbsolute(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString();
}

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "—";
  const delta = new Date(iso).getTime() - Date.now();
  const abs = Math.abs(delta);
  const mins = Math.round(abs / 60_000);
  const hrs = Math.round(abs / 3_600_000);
  const days = Math.round(abs / 86_400_000);
  if (mins < 60) return `${delta < 0 ? "" : "in "}${mins}m${delta < 0 ? " ago" : ""}`;
  if (hrs < 48) return `${delta < 0 ? "" : "in "}${hrs}h${delta < 0 ? " ago" : ""}`;
  return `${delta < 0 ? "" : "in "}${days}d${delta < 0 ? " ago" : ""}`;
}

export default function ScheduledTaskDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    params.then((p) => setId(p.id));
  }, [params]);
  return id ? <ScheduledTaskDetailInner id={id} /> : null;
}

function ScheduledTaskDetailInner({ id }: { id: string }) {
  const router = useRouter();
  const [config, setConfig] = useState<TaskConfig | null>(null);
  const [triggers, setTriggers] = useState<Trigger[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>("runs");
  const [addingTrigger, setAddingTrigger] = useState(false);
  const [newTrigger, setNewTrigger] = useState<TriggerConfig>({
    type: "schedule",
    cronExpression: "0 9 * * *",
  });

  usePageTitle(config?.name ?? "Scheduled Task");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [cfg, trg] = await Promise.all([api.getTaskConfig(id), api.listTaskConfigTriggers(id)]);
      setConfig(cfg.taskConfig);
      setTriggers(trg.triggers);
    } catch (err) {
      toast.error("Failed to load", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const scheduleTrigger = useMemo(() => triggers.find((t) => t.type === "schedule"), [triggers]);

  const runNow = async () => {
    try {
      const res = await api.runTaskConfig(id);
      toast.success("Task queued", { description: `Spawned ${res.taskId.slice(0, 8)}` });
    } catch (err) {
      toast.error("Failed to run", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  const toggleEnabled = async () => {
    if (!config) return;
    try {
      await api.updateTaskConfig(id, { enabled: !config.enabled });
      await load();
    } catch (err) {
      toast.error("Update failed", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  const deleteConfig = async () => {
    if (!confirm(`Delete "${config?.name}"? This removes all triggers.`)) return;
    try {
      await api.deleteTaskConfig(id);
      router.push("/work?view=recurring");
    } catch (err) {
      toast.error("Delete failed", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  const addTrigger = async () => {
    if (newTrigger.type === "schedule" && !cronIsValid(newTrigger.cronExpression)) {
      toast.error("Invalid cron expression");
      return;
    }
    try {
      const cfg: Record<string, unknown> =
        newTrigger.type === "schedule"
          ? { cronExpression: newTrigger.cronExpression!.trim() }
          : newTrigger.type === "webhook"
            ? {
                path: newTrigger.webhookPath,
                ...(newTrigger.webhookKey ? { secret: newTrigger.webhookKey } : {}),
              }
            : newTrigger.type === "ticket"
              ? {
                  source: newTrigger.ticketSource ?? "github",
                  ...(newTrigger.ticketLabels?.length ? { labels: newTrigger.ticketLabels } : {}),
                }
              : {};
      await api.createTaskConfigTrigger(id, {
        type: newTrigger.type,
        config: cfg,
        enabled: true,
      });
      setNewTrigger({ type: "schedule", cronExpression: "0 9 * * *" });
      setAddingTrigger(false);
      await load();
    } catch (err) {
      toast.error("Add trigger failed", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  const toggleTrigger = async (t: Trigger) => {
    try {
      await api.updateTaskConfigTrigger(id, t.id, { enabled: !t.enabled });
      await load();
    } catch (err) {
      toast.error("Update failed", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  const deleteTrigger = async (t: Trigger) => {
    if (!confirm(`Delete ${t.type} trigger?`)) return;
    try {
      await api.deleteTaskConfigTrigger(id, t.id);
      await load();
    } catch (err) {
      toast.error("Delete failed", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  if (loading) {
    return (
      <div className="p-6 flex items-center gap-2 text-text-muted">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading...
      </div>
    );
  }
  if (!config) {
    return (
      <div className="page-column py-6">
        <Link
          href="/work?view=recurring"
          className="text-sm text-text-muted hover:text-text flex items-center gap-1"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> Back
        </Link>
        <p className="mt-4 text-text-muted">Scheduled task not found.</p>
      </div>
    );
  }

  const repoName = config.repoUrl.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");

  return (
    <>
      <DetailHeader
        switchWork
        icon={
          <AgentAvatar
            runtime={config.agentType ?? "claude-code"}
            origin={workOrigin({
              source: "definition",
              triggers: triggers.map((t) => ({
                type: t.type,
                source: typeof t.config?.source === "string" ? t.config.source : null,
              })),
            })}
            className="h-8 w-8"
          />
        }
        title={config.name}
        subtitle={
          <Link
            href="/work?view=recurring"
            className="inline-flex items-center gap-1 hover:text-primary"
          >
            <ArrowLeft className="w-3 h-3" />
            Work
          </Link>
        }
        state={config.enabled ? "enabled" : "disabled"}
        extraBadges={
          <>
            <RunsAsBadge ownerUserId={config.ownerUserId} ownerName={config.ownerName} />
            <ManagedChip managedBy={config.managedBy} size="sm" />
          </>
        }
        metaItems={[
          <>
            <AgentIcon runtime={config.agentType ?? "claude-code"} className="w-3 h-3" />
            {config.agentType ?? "claude-code"}
          </>,
          config.runTarget === "local" ? (
            <span className="inline-flex items-center gap-1 font-mono">
              <Laptop className="w-3 h-3" />
              on your machine · {config.localDir ?? ""}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 font-mono">
              <FolderGit2 className="w-3 h-3" />
              {repoName}
            </span>
          ),
          <>
            <GitBranch className="w-3 h-3" />
            {config.repoBranch} · opens a PR each run
          </>,
          ...(config.description
            ? [
                <span key="desc" className="text-text-muted">
                  {config.description}
                </span>,
              ]
            : []),
        ]}
        actions={
          <>
            <Button size="sm" onClick={runNow}>
              <PlayCircle /> Run now
            </Button>
            <ButtonLink variant="secondary" size="sm" href={`/work/${id}/edit`}>
              <Pencil /> Edit
            </ButtonLink>
            <button
              onClick={toggleEnabled}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs transition-colors",
                config.enabled
                  ? "bg-warning/10 text-warning hover:bg-warning/20"
                  : "bg-success/10 text-success hover:bg-success/20",
              )}
            >
              {config.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              {config.enabled ? "Pause" : "Resume"}
            </button>
            <button
              onClick={deleteConfig}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-error/10 text-error text-xs hover:bg-error/20 transition-colors"
            >
              <Trash2 className="w-3 h-3" /> Delete
            </button>
          </>
        }
      />
      {config.managedBy && (
        <ManagedBanner managedBy={config.managedBy} resourceId={config.id} className="mx-6 mt-4" />
      )}
      <ChangedByAgentBanner workId={config.id} version={config} className="mx-6 mt-4" />

      <div className="page-column py-6">
        {scheduleTrigger && scheduleTrigger.enabled && config.enabled && (
          <div className="mb-6 p-3 rounded-lg bg-primary/5 border border-primary/20 flex items-center gap-3">
            <Clock className="w-4 h-4 text-primary" />
            <div className="flex-1 text-sm">
              Next run {formatRelative(scheduleTrigger.nextFireAt)} —{" "}
              <span className="text-text-muted">{formatAbsolute(scheduleTrigger.nextFireAt)}</span>
            </div>
          </div>
        )}

        {!config.enabled && (
          <div className="mb-6 p-3 rounded-lg bg-bg-card border border-border flex items-center gap-3">
            <AlertCircle className="w-4 h-4 text-text-muted" />
            <div className="flex-1 text-sm text-text-muted">
              Paused — triggers will not fire while disabled.
            </div>
          </div>
        )}

        <Segmented
          className="mb-4"
          size="md"
          surface="card"
          aria-label="Scheduled task view"
          value={tab}
          onChange={setTab}
          options={[
            { value: "runs", label: "Runs" },
            { value: "triggers", label: "Triggers", count: triggers.length },
          ]}
        />

        {tab === "triggers" && (
          <div className="space-y-3">
            <Panel title="Triggers">
              {triggers.length === 0 && (
                <PanelEmpty>No triggers yet. Add one to make this run automatically.</PanelEmpty>
              )}
              <div className="divide-y divide-border/60">
                {triggers.map((t) => (
                  <div key={t.id} className="px-4 py-3 bg-bg-card/40">
                    <div className="flex items-center justify-between">
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-1">
                          <TriggerIcon
                            type={t.type}
                            source={t.config?.source as string | undefined}
                            className="w-4 h-4 text-text-muted"
                          />
                          <span className="font-medium capitalize">{t.type}</span>
                          <span
                            className={`text-xs px-2 py-0.5 rounded ${t.enabled ? "bg-primary/10 text-primary" : "bg-bg text-text-muted"}`}
                          >
                            {t.enabled ? "enabled" : "paused"}
                          </span>
                        </div>
                        {t.type === "schedule" && (
                          <>
                            <code className="text-xs font-mono bg-bg px-2 py-1 rounded">
                              {t.config?.cronExpression}
                            </code>
                            <div className="mt-2 text-xs text-text-muted">
                              Next {formatRelative(t.nextFireAt)} · Last{" "}
                              {formatRelative(t.lastFiredAt)}
                            </div>
                          </>
                        )}
                        {t.type === "webhook" && (
                          <code className="text-xs font-mono bg-bg px-2 py-1 rounded">
                            POST /api/hooks/{t.config?.path}
                          </code>
                        )}
                        {t.type === "ticket" && (
                          <code className="text-xs font-mono bg-bg px-2 py-1 rounded">
                            source={String(t.config?.source)}
                            {Array.isArray(t.config?.labels) &&
                              ` labels=${(t.config!.labels as string[]).join(",")}`}
                          </code>
                        )}
                        {isEventTriggerType(t.type) && (
                          <EventTriggerDetails
                            trigger={t}
                            updateConfig={async (config) => {
                              await api.updateTaskConfigTrigger(id, t.id, { config });
                              await load();
                            }}
                          />
                        )}
                      </div>
                      <div className="flex gap-1">
                        <button
                          onClick={() => toggleTrigger(t)}
                          className="p-2 rounded hover:bg-bg-hover text-text-muted hover:text-text"
                          title={t.enabled ? "Pause" : "Resume"}
                        >
                          {t.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                        </button>
                        <button
                          onClick={() => deleteTrigger(t)}
                          className="p-2 rounded hover:bg-bg-hover text-text-muted hover:text-error"
                          title="Delete"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </Panel>

            {!addingTrigger ? (
              <Button variant="secondary" onClick={() => setAddingTrigger(true)}>
                <Plus /> Add trigger
              </Button>
            ) : (
              <div className="rounded-lg border border-border bg-bg-card p-4 space-y-3">
                <TriggerSelector value={newTrigger} onChange={setNewTrigger} hideManual />
                <div className="flex gap-2">
                  <Button size="sm" onClick={addTrigger}>
                    Add
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setNewTrigger({ type: "schedule", cronExpression: "0 9 * * *" });
                      setAddingTrigger(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "runs" && <RunsTab taskConfigId={id} />}
      </div>
    </>
  );
}

function RunsTab({ taskConfigId }: { taskConfigId: string }) {
  const [runs, setRuns] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .listTaskRuns(taskConfigId)
      .then((res) => setRuns(res.runs ?? []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [taskConfigId]);

  if (loading) return <div className="text-sm text-text-muted">Loading runs...</div>;
  if (runs.length === 0)
    return (
      <EmptyState
        icon={CircleDot}
        title="No runs yet"
        description="Each run opens a Task; they show up here."
      />
    );

  return (
    <Panel
      title="Runs"
      actions={<span className="text-text-muted tabular-nums">{runs.length}</span>}
    >
      <div className="divide-y divide-border/60">
        {runs.map((r) => (
          <Link
            key={r.id}
            href={`/work/${r.id}`}
            className="flex items-center gap-4 px-4 py-3 bg-bg-card/40 hover:bg-bg-hover/60 transition-colors"
          >
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-text-heading truncate">{r.title}</div>
              <div className="text-[11px] text-text-muted">{formatRelative(r.createdAt)}</div>
            </div>
            <StateBadge state={r.state} />
          </Link>
        ))}
      </div>
    </Panel>
  );
}
