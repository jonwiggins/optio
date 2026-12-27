"use client";

import Link from "next/link";
import { use, useState, useEffect, useCallback } from "react";
import { usePageTitle } from "@/hooks/use-page-title";
import { useWorkflowRunLogs } from "@/hooks/use-workflow-run-logs";
import { LogViewer } from "@/components/log-viewer";
import { TokenRefreshBanner, GitHubTokenBanner } from "@/components/token-refresh-banner";
import { ResolvedWorkAvatar } from "@/components/resolved-work-avatar";
import { RunWorkspace } from "@/components/work-detail/session-workspace";

import { WorkflowRunPipelineTimeline } from "@/components/workflow-run-pipeline-timeline";
import { LocalSessionGroup } from "@/components/work-detail/local-session-group";
import { TerminalPane } from "@/components/local/terminal-pane";
import { RunPanes } from "@/components/work-detail/run-panes";
import { terminalWorkHref } from "@/lib/work-href";
import { ErrorBoundary } from "@/components/error-boundary";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { classifyError } from "@optio/shared";
import { formatRelativeTime, formatDuration } from "@/lib/utils";
import { toast } from "sonner";
import {
  Loader2,
  ArrowLeft,
  RefreshCw,
  XCircle,
  RotateCcw,
  StopCircle,
  Clock,
  Bot,
  Hash,
  ChevronDown,
  ChevronRight,
  AlertCircle,
  Braces,
} from "lucide-react";

// ── Types ──────────────────────────────────────────────────────────────────────

interface WorkflowRun {
  id: string;
  workflowId: string;
  triggerId: string | null;
  params: Record<string, unknown> | null;
  title?: string | null;
  state: string;
  output: Record<string, unknown> | null;
  costUsd: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  modelUsed: string | null;
  errorMessage: string | null;
  /** Why a queued run waits to be tried again, and when. */
  pendingReason?: string | null;
  sessionId: string | null;
  podName: string | null;
  /** Local runs: the terminal on the owner's machine executing this attempt. */
  localTerminalId: string | null;
  retryCount: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface WorkflowSummary {
  runTarget?: "local" | "cluster";
  id: string;
  name: string;
}

// ── Main page ──────────────────────────────────────────────────────────────────

export default function WorkflowRunDetailPage({
  params,
}: {
  params: Promise<{ id: string; runId: string }>;
}) {
  const { id: workflowId, runId } = use(params);

  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [workflow, setWorkflow] = useState<WorkflowSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);

  const [outputCollapsed, setOutputCollapsed] = useState(false);
  const [paramsCollapsed, setParamsCollapsed] = useState(false);

  usePageTitle(run ? (run.title ?? `Run ${run.id.slice(0, 8)}`) : "Job run");

  const isActive = run?.state === "running" || run?.state === "queued";

  const refresh = useCallback(async () => {
    try {
      const [runRes, wfRes] = await Promise.all([
        api.getWorkflowRun(runId),
        api.getWorkflow(workflowId),
      ]);
      setRun(runRes.run as WorkflowRun);
      setWorkflow({
        id: wfRes.workflow.id,
        name: wfRes.workflow.name,
        runTarget: wfRes.workflow.runTarget,
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load job run");
    } finally {
      setLoading(false);
    }
  }, [runId, workflowId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!isActive) return;
    const interval = setInterval(refresh, 5000);
    return () => clearInterval(interval);
  }, [isActive, refresh]);

  // Live log streaming via WebSocket — same hook contract as task/review pages.
  // Local runs have no pod log stream; their terminal is embedded instead.
  const isLocalRun =
    !!run?.localTerminalId || (isActive && !run?.podName && workflow?.runTarget === "local");
  const externalLogs = useWorkflowRunLogs(runId, (isActive ?? false) && !isLocalRun);
  // A local terminal exiting flips the run state server-side moments later.
  const onTerminalChange = useCallback(
    (t: any) => {
      if (
        (t.state === "exited" || t.state === "error") &&
        isActive &&
        t.id === run?.localTerminalId
      )
        refresh();
    },
    [isActive, refresh, run?.localTerminalId],
  );

  const handleRetry = async () => {
    setActionLoading(true);
    try {
      const res = await api.retryWorkflowRun(runId);
      setRun(res.run as WorkflowRun);
      toast.success("Run retried");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to retry run");
    } finally {
      setActionLoading(false);
    }
  };

  const handleCancel = async () => {
    setActionLoading(true);
    try {
      const res = await api.cancelWorkflowRun(runId);
      setRun(res.run as WorkflowRun);
      toast.success("Run cancelled");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to cancel run");
    } finally {
      setActionLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-text-muted">
        <Loader2 className="w-5 h-5 animate-spin mr-2" />
        Loading run...
      </div>
    );
  }

  if (error || !run) {
    return (
      <div className="page-column py-6">
        <Link
          href={`/jobs/${workflowId}`}
          className="inline-flex items-center gap-1.5 text-sm text-text-muted hover:text-text mb-4"
        >
          <ArrowLeft className="w-4 h-4" />
          Back
        </Link>
        <div className="text-center py-12 text-text-muted border border-dashed border-border rounded-lg">
          <XCircle className="w-8 h-8 mx-auto mb-2 opacity-50" />
          <p>{error ?? "Task run not found"}</p>
        </div>
      </div>
    );
  }

  const classifiedError = run.errorMessage ? classifyError(run.errorMessage) : null;
  const duration = run.startedAt
    ? formatDuration(run.startedAt, run.finishedAt ?? undefined)
    : null;
  const canRetry = run.state === "failed" || !!run.pendingReason;
  const canCancel = run.state === "running" || run.state === "queued";
  const hasOutput = run.output && Object.keys(run.output).length > 0;
  const hasParams = run.params && Object.keys(run.params).length > 0;

  return (
    <RunWorkspace
      workId={runId}
      local={isLocalRun}
      icon={<ResolvedWorkAvatar id={runId} />}
      title={run.title ?? `Run ${run.id.slice(0, 8)}`}
      subtitle={
        <Link
          href={`/jobs/${workflowId}`}
          className="inline-flex items-center gap-1 hover:text-primary"
        >
          <ArrowLeft className="w-3 h-3" />
          {workflow?.name ?? "Job"}
        </Link>
      }
      state={run.state}
      metaItems={
        [
          run.modelUsed ? (
            <>
              <Bot className="w-3 h-3" />
              {run.modelUsed}
            </>
          ) : null,
          duration ? (
            <>
              <Clock className="w-3 h-3" />
              {duration}
            </>
          ) : (
            <>
              <Clock className="w-3 h-3" />
              {formatRelativeTime(run.createdAt)}
            </>
          ),
          run.retryCount > 0 ? (
            <>
              <RotateCcw className="w-3 h-3" />
              retry {run.retryCount}
            </>
          ) : null,
        ].filter(Boolean) as React.ReactNode[]
      }
      rightSlot={
        <>
          <button
            onClick={refresh}
            className="p-1.5 rounded-md hover:bg-bg-hover text-text-muted transition-colors"
            title="Refresh"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          {canRetry && (
            <button
              onClick={handleRetry}
              disabled={actionLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-primary/10 text-primary text-xs hover:bg-primary/20 transition-colors disabled:opacity-50"
            >
              <RotateCcw className="w-3 h-3" />
              Retry
            </button>
          )}
          {canCancel && (
            <Button variant="danger" size="sm" onClick={handleCancel} disabled={actionLoading}>
              <StopCircle />
              Cancel
            </Button>
          )}
        </>
      }
    >
      {/* Waiting to be tried again: not a failure */}
      {run.pendingReason && (
        <div className="shrink-0 border-b border-warning/20 bg-warning/5 py-2.5">
          <div className="page-column flex items-center gap-2 text-xs">
            <Clock className="w-3.5 h-3.5 text-warning shrink-0" />
            <span className="min-w-0 text-warning/80 [overflow-wrap:anywhere]">
              {run.pendingReason}
            </span>
          </div>
        </div>
      )}

      {/* GitHub credential recovery — distinct from the Claude token banner */}
      {classifiedError?.recovery === "github-token" && (
        <div className="shrink-0 border-b border-border bg-bg-card">
          <div className="page-column py-3">
            <GitHubTokenBanner onSaved={refresh} />
          </div>
        </div>
      )}

      {/* Claude auth banner — only for non-GitHub auth (Claude/OpenAI) errors */}
      {classifiedError?.category === "auth" && !classifiedError.recovery && (
        <div className="shrink-0 border-b border-border bg-bg-card">
          <div className="page-column py-3">
            <TokenRefreshBanner onSaved={refresh} />
          </div>
        </div>
      )}

      {/* Classified error panel — rate-limit, github-permission, and all
          non-auth errors (no token form). */}
      {classifiedError &&
        classifiedError.recovery !== "github-token" &&
        !(classifiedError.category === "auth" && !classifiedError.recovery) && (
          <div className="shrink-0 border-b border-error/20 bg-error/5">
            <div className="page-column py-3">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-error shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div>
                    <h3 className="text-sm font-medium text-error">{classifiedError.title}</h3>
                    <p className="text-xs text-error/70 mt-0.5">{classifiedError.description}</p>
                  </div>
                  {classifiedError.remedy && (
                    <div className="p-2.5 rounded-md bg-bg/50 border border-border">
                      <div className="text-[10px] uppercase tracking-wider text-text-muted mb-1">
                        Suggested fix
                      </div>
                      <pre className="text-xs text-text/80 whitespace-pre-wrap font-mono">
                        {classifiedError.remedy}
                      </pre>
                    </div>
                  )}
                  <div className="flex items-center gap-2">
                    {classifiedError.retryable && canRetry && (
                      <Button size="sm" onClick={handleRetry} disabled={actionLoading}>
                        <RotateCcw />
                        Retry
                      </Button>
                    )}
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-error/10 text-error">
                      {classifiedError.category}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

      <div className="min-h-0 flex-1">
        <RunPanes
          session={
            run.localTerminalId ? (
              <ErrorBoundary label="Local session">
                <LocalSessionGroup
                  key={run.id}
                  id={run.id}
                  parent="workflowRunId"
                  current={run.localTerminalId}
                >
                  {(pane, picker, currentHref) =>
                    pane && (
                      <div className="flex h-full min-h-0 flex-col">
                        <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs">
                          {picker}
                          {pane.terminalId !== run.localTerminalId && (
                            <Link href={currentHref} className="text-primary">
                              Earlier attempt · Open current session
                            </Link>
                          )}
                          <Link
                            className="ml-auto text-primary hover:underline"
                            href={terminalWorkHref({ id: pane.terminalId })}
                          >
                            Open work
                          </Link>
                        </div>
                        <div className="min-h-0 flex-1">
                          <TerminalPane
                            key={pane.terminalId}
                            {...pane}
                            embedded
                            onTerminal={onTerminalChange}
                          />
                        </div>
                      </div>
                    )
                  }
                </LocalSessionGroup>
              </ErrorBoundary>
            ) : (
              <ErrorBoundary label="Workflow run log viewer">
                <LogViewer
                  embedded
                  externalLogs={externalLogs}
                  emptyMessage={isLocalRun ? "Waiting for the machine session…" : undefined}
                />
              </ErrorBoundary>
            )
          }
          details={
            <div className="h-full overflow-auto bg-bg-card">
              <div className="flex flex-wrap gap-3 px-4 py-3 text-xs text-text-muted">
                <Link href={`/jobs/${workflowId}`} className="text-primary hover:underline">
                  {workflow?.name ?? "Job"}
                </Link>
                {run.costUsd && <span>Cost: ${parseFloat(run.costUsd).toFixed(4)}</span>}
                {run.inputTokens != null && (
                  <span>{run.inputTokens.toLocaleString()} input tokens</span>
                )}
                {run.outputTokens != null && (
                  <span>{run.outputTokens.toLocaleString()} output tokens</span>
                )}
              </div>
              {(hasOutput || hasParams) && (
                <div className="shrink-0 border-b border-border bg-bg-card divide-y divide-border">
                  {hasParams && (
                    <div className="min-w-0">
                      <button
                        onClick={() => setParamsCollapsed((v) => !v)}
                        className="w-full flex items-center gap-2 px-4 py-2 text-xs hover:bg-bg-hover transition-colors"
                      >
                        {paramsCollapsed ? (
                          <ChevronRight className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        )}
                        <Hash className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        <span className="font-medium text-text-muted">Parameters</span>
                        <span className="text-[10px] text-text-muted/70">
                          {Object.keys(run.params ?? {}).length}
                        </span>
                      </button>
                      {!paramsCollapsed && (
                        <div className="px-4 pb-3 space-y-1.5 max-h-[40vh] overflow-y-auto">
                          {Object.entries(run.params ?? {}).map(([key, value]) => (
                            <div key={key} className="flex items-start gap-3 text-xs">
                              <span className="text-text-muted font-mono shrink-0 pt-0.5 min-w-[100px]">
                                {key}
                              </span>
                              <span className="text-text font-mono break-all">
                                {typeof value === "string" ? value : JSON.stringify(value)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {hasOutput && (
                    <div className="min-w-0">
                      <button
                        onClick={() => setOutputCollapsed((v) => !v)}
                        className="w-full flex items-center gap-2 px-4 py-2 text-xs hover:bg-bg-hover transition-colors"
                      >
                        {outputCollapsed ? (
                          <ChevronRight className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        )}
                        <Braces className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        <span className="font-medium text-text-muted">Output</span>
                        <span className="text-[10px] text-text-muted/70">
                          {Object.keys(run.output ?? {}).length}{" "}
                          {Object.keys(run.output ?? {}).length === 1 ? "field" : "fields"}
                        </span>
                      </button>
                      {!outputCollapsed && (
                        <div className="px-4 pb-3 max-h-[40vh] overflow-y-auto">
                          <pre className="text-xs text-text/80 bg-bg rounded-md p-3 overflow-x-auto whitespace-pre-wrap border border-border/30 font-mono">
                            {JSON.stringify(run.output, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="p-3">
                <h2 className="mb-3 text-xs font-medium text-text-muted">Pipeline timeline</h2>
                <ErrorBoundary label="Workflow run pipeline timeline">
                  <WorkflowRunPipelineTimeline run={run} />
                </ErrorBoundary>
              </div>
            </div>
          }
        />
      </div>
    </RunWorkspace>
  );
}
