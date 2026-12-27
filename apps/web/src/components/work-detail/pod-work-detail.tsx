"use client";

import { PrChecks, prCheckTarget } from "@/components/pr-checks";
import { useState, useEffect, useCallback, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { flushSync } from "react-dom";
import { SessionViewToggle } from "@/components/local/session-view-toggle";
import type { SessionView } from "@/components/local/session-view";
import { revealPane } from "./pane-controls";
import { OpenTerminalButton } from "@/components/open-terminal-button";
import {
  parsePodTerminals,
  podTerminalsHref,
  type PodTerminalPane,
} from "@/components/pod-terminal-panes";
import { rememberSessionLayout, useSessionLayout } from "@/hooks/use-session-layout";
import { TitleEditor } from "@/components/local/title-editor";
import { useCurrentUser } from "@/hooks/use-current-user";
import { WorkLinkBadges } from "@/components/local/work-links";
import {
  mergePodWorkLinks,
  extractWorkLinks,
  workLinkIdentity,
  type WorkLink,
} from "@optio/shared";
import { usePageTitle } from "@/hooks/use-page-title";
import { api } from "@/lib/api-client";
import { toast } from "sonner";
import { cn, formatRelativeTime, formatDuration } from "@/lib/utils";
import {
  Terminal,
  Loader2,
  FolderGit2,
  Laptop,
  StopCircle,
  ExternalLink,
  CheckCircle2,
  XCircle,
  Clock,
  AlertTriangle,
  DollarSign,
  X,
} from "lucide-react";
import { PrIcon } from "@/components/brand-icon";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/input";
import { MoveToPodButton } from "@/components/local/move-to-pod";
import { AgentAvatar } from "@/components/agent-avatar";
import { RunWorkspace } from "@/components/work-detail/session-workspace";
import dynamic from "next/dynamic";

const SessionTerminal = dynamic(
  () => import("@/components/session-terminal").then((m) => m.SessionTerminal),
  {
    ssr: false,
    loading: () => (
      <div className="h-full bg-[#09090b] flex items-center justify-center text-text-muted text-sm">
        Loading terminal...
      </div>
    ),
  },
);
import { SessionRecoveryStatus } from "@/components/session-recovery-status";
import { SessionSkeleton } from "@/components/skeleton";
import { ChatTextDeleted, DeleteChatTextButton } from "./delete-chat-text";
import { MotePostStatus } from "./motepost-status";
import { SessionShareButton } from "@/components/session-share-button";
import { SessionChat } from "@/components/session-chat";
import { SplitPane } from "@/components/split-pane";
import { ErrorBoundary } from "@/components/error-boundary";

export function PodWorkDetail({ id }: { id: string }) {
  useSessionLayout("pod");
  const { userId, canMutate, authDisabled } = useCurrentUser();
  const router = useRouter();
  const replaceLayout = (href: string) => router.replace(rememberSessionLayout(href));
  const searchParams = useSearchParams();
  const terminalPanes = parsePodTerminals(searchParams);
  const [agentTerminal, setAgentTerminal] = useState(false);
  const [podTextLeft, setPodTextLeft] = useState(false);
  const [view, setView] = useState<SessionView>("transcript");
  const agentPane = useRef<HTMLDivElement>(null);
  const changeView = (next: SessionView) => {
    revealPane(agentPane.current);
    setView(next);
  };
  const [session, setSession] = useState<any>(null);
  const [modelConfig, setModelConfig] = useState<{
    claudeModel: string;
    availableModels: string[];
  } | null>(null);
  const [mentionedLinks, setMentionedLinks] = useState<WorkLink[]>([]);
  usePageTitle(session?.title || session?.branch || "Pod session");
  const [prs, setPrs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [ending, setEnding] = useState(false);
  const [showEndWarning, setShowEndWarning] = useState(false);
  const [liveCost, setLiveCost] = useState<number>(0);
  const [selectedModel, setSelectedModel] = useState<string>("");

  // Ref for "send to agent" handler
  const sendToAgentRef = useRef<((text: string) => void) | null>(null);

  const fetchSession = useCallback(async () => {
    try {
      const [sessionRes, prsRes] = await Promise.all([
        api.getSession(id),
        api.getSessionPrs(id).catch(() => ({ prs: [] })),
      ]);
      setSession(sessionRes.session);
      setAgentTerminal(sessionRes.agentTerminal === true);
      setPodTextLeft(sessionRes.podTextLeft === true);
      if ((sessionRes as any).modelConfig) {
        setModelConfig((sessionRes as any).modelConfig);
        // The session's model, unless one is already picked.
        setSelectedModel(
          (picked) => picked || ((sessionRes as any).modelConfig.claudeModel ?? "sonnet"),
        );
      }
      setPrs(prsRes.prs);
      // Initialize live cost from session record
      if (sessionRes.session.costUsd) {
        setLiveCost(parseFloat(sessionRes.session.costUsd));
      }
    } catch {
      toast.error("Failed to load session");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    fetchSession();
  }, [fetchSession]);

  // Poll for PR updates while session is active
  const sessionState = session?.state;
  const moveState = sessionState === "active" ? session.movedFrom?.state : undefined;
  const copying = moveState === "copying";
  useEffect(() => {
    if (sessionState !== "active") return;
    const interval = setInterval(
      () => {
        Promise.all([api.getSession(id), api.getSessionPrs(id).catch(() => ({ prs: [] }))])
          .then(([sessionRes, prsRes]) => {
            setSession(sessionRes.session);
            setAgentTerminal(sessionRes.agentTerminal === true);
            setPrs(prsRes.prs);
          })
          .catch(() => {});
      },
      // A turn that finds the conversation gone from the pod says so here too.
      copying ? 2000 : moveState === "ready" ? 10_000 : 30_000,
    );
    return () => clearInterval(interval);
  }, [sessionState, copying, moveState, id]);

  const handleLinks = useCallback((incoming: WorkLink[]) => {
    setMentionedLinks((previous) => {
      const next = mergePodWorkLinks(previous, incoming);
      return JSON.stringify(next) === JSON.stringify(previous) ? previous : next;
    });
  }, []);
  const handleTerminalSelection = useCallback((text: string) => {
    // A selection from a checkout shell belongs in the Chat draft, never in a live TUI.
    flushSync(() => setView("transcript"));
    sendToAgentRef.current?.(text);
  }, []);

  const handleEnd = async () => {
    setEnding(true);
    try {
      const res = await api.endSession(id);
      setSession(res.session);
      setShowEndWarning(false);
      toast.success("Session ended");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to end session");
    }
    setEnding(false);
  };

  const handleTextDeleted = (result: { session: any; podTextLeft: boolean }) => {
    setSession(result.session);
    setPodTextLeft(result.podTextLeft);
    // Read from what was said.
    setMentionedLinks([]);
  };

  const handleCostUpdate = useCallback((cost: number) => {
    setLiveCost(cost);
  }, []);

  const handleSendToAgentRegister = useCallback((handler: (text: string) => void) => {
    sendToAgentRef.current = handler;
  }, []);

  if (loading) return <SessionSkeleton label="Loading session" />;

  if (!session) {
    return (
      <div className="flex items-center justify-center h-full text-text-muted">
        Session not found
      </div>
    );
  }

  const recordedLinks = extractWorkLinks(prs.map((pr) => pr.prUrl).join("\n"), {
    wrapWidth: Infinity,
  });
  const links = mergePodWorkLinks(
    mergePodWorkLinks(session.links ?? [], recordedLinks),
    mentionedLinks,
  );
  const recordedIds = new Set(recordedLinks.map(workLinkIdentity));
  const untrackedLinks = links.filter((link) => !recordedIds.has(workLinkIdentity(link)));
  const repoAgent = !!session.agentRuntime && !!session.repoUrl && !session.assistant;
  const owner = authDisabled ? !session.userId : !!userId && userId === session.userId;
  const shells = canMutate && !session.assistant && (!session.agentRuntime || (repoAgent && owner));
  const canChat = canMutate && (!repoAgent || !!owner);
  const chatProps = {
    runtime: session.agentRuntime,
    repoAgent,
    initialPrompt: repoAgent ? session.initialPrompt : undefined,
    sessionId: id,
    repoUrl: session.repoUrl,
    onLinks: handleLinks,
  };
  const terminalProps = {
    sessionId: id,
    repoUrl: session.repoUrl,
    onLinks: handleLinks,
    onSendToAgent: handleTerminalSelection,
  };
  const textDeletedAt: string | undefined = session.movedFrom?.textDeletedAt;
  const isActive = session.state === "active";
  const interactive = isActive && agentTerminal && repoAgent && canChat;
  const repoName = session.repoUrl?.replace("https://github.com/", "") ?? "Unknown";
  const displayCost = liveCost > 0 ? liveCost : session.costUsd ? parseFloat(session.costUsd) : 0;

  return (
    <RunWorkspace
      workId={id}
      icon={
        <AgentAvatar
          origin={{ spawnedBy: session.assistant ? "optio" : "manual" }}
          runtime={session.agentRuntime ?? "terminal"}
          className="h-8 w-8"
        />
      }
      title={
        canMutate && (authDisabled || !session.userId || session.userId === userId) ? (
          <TitleEditor
            kind="pod"
            terminalId={id}
            title={session.title || session.branch || `Session ${session.id.slice(0, 8)}`}
            onSaved={(updated) => setSession((previous: any) => ({ ...previous, ...updated }))}
            inputClassName="text-base font-semibold tracking-tight"
          />
        ) : (
          session.title || session.branch || `Session ${session.id.slice(0, 8)}`
        )
      }
      state={session.state}
      views={interactive && <SessionViewToggle view={view} onChange={changeView} />}
      actions={
        links.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {prs.map((pr: any) => (
              <PrBadge key={pr.id} sessionId={id} pr={pr} />
            ))}
            <WorkLinkBadges sessionId={id} links={untrackedLinks} size="xs" max={6} />
          </div>
        ) : undefined
      }
      metaItems={[
        session.agentRuntime && (
          <>
            <Terminal className="w-3 h-3" />
            {session.agentRuntime}
          </>
        ),
        session.repoUrl && (
          <span key="repo" className="inline-flex items-center gap-1 font-mono">
            <FolderGit2 className="w-3 h-3" />
            {repoName}
          </span>
        ),
        session.movedFrom && (
          <span
            key="moved"
            className="inline-flex items-center gap-1"
            title={`From ${session.movedFrom.dir}${session.movedFrom.continued ? `. This conversation and the one on ${session.movedFrom.hostName} no longer match.` : ""}`}
          >
            <Laptop className="w-3 h-3" />
            Moved from {session.movedFrom.hostName}
            {session.movedFrom.continued && ", now separate"}
          </span>
        ),
        <>
          <Clock className="w-3 h-3" />
          Started {formatRelativeTime(session.createdAt)}
          {isActive && <span className="text-primary"> · {formatDuration(session.createdAt)}</span>}
        </>,
      ]}
      rightSlot={
        <>
          {isActive && owner && session.settings?.motePostAddress && (
            <MotePostStatus id={id} address={session.settings.motePostAddress} />
          )}
          {isActive && shells && (
            <OpenTerminalButton
              disabled={terminalPanes.length >= 2}
              onClick={() => {
                const next = (["1", "2"] as PodTerminalPane[]).find(
                  (p) => !terminalPanes.includes(p),
                );
                if (next) replaceLayout(podTerminalsHref(id, [...terminalPanes, next]));
              }}
            />
          )}
          {!session.agentRuntime && (
            <SessionShareButton kind="pod" id={id} ownerId={session.userId} />
          )}
          {/* Live cost counter */}
          {displayCost > 0 && (
            <span className="flex items-center gap-1 text-xs text-text-muted px-2 py-1 bg-bg-card rounded-md border border-border">
              <DollarSign className="w-3 h-3" />
              {displayCost.toFixed(4)}
            </span>
          )}

          {/* Model selector */}
          {isActive && canMutate && !session.agentRuntime && modelConfig && (
            <select
              aria-label="Chat model"
              title={selectedModel}
              value={selectedModel}
              onChange={(event) => setSelectedModel(event.target.value)}
              className={inputClass({ size: "sm", className: "w-auto max-w-24 @xl:max-w-40" })}
            >
              {modelConfig.availableModels.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          )}

          {/* PR indicator in header */}
          {prs.length > 0 && (
            <span className="flex items-center gap-1 text-xs text-text-muted px-2 py-1 bg-bg-card rounded-md border border-border">
              <PrIcon colored={false} className="w-3 h-3" />
              {prs.length} PR{prs.length > 1 ? "s" : ""}
            </span>
          )}

          {isActive && canMutate && (owner || !session.userId) && (
            <button
              aria-label="End Session"
              title="End Session"
              onClick={() => setShowEndWarning(true)}
              className="flex items-center gap-1.5 px-2 py-2 rounded-lg text-xs font-medium text-text-muted hover:text-error hover:border-error/30 transition-colors"
            >
              <StopCircle className="w-3.5 h-3.5" />
              <span className="hidden @xl:inline">End Session</span>
            </button>
          )}
        </>
      }
    >
      <SessionRecoveryStatus kind="pod" id={id} />
      {/* End session warning dialog */}
      {showEndWarning && (
        <Dialog
          title="End this session?"
          onClose={() => setShowEndWarning(false)}
          busy={ending}
          footer={
            <>
              <Button
                variant="secondary"
                onClick={() => setShowEndWarning(false)}
                disabled={ending}
              >
                Cancel
              </Button>
              <Button variant="danger" onClick={handleEnd} disabled={ending}>
                {ending ? <Loader2 className="animate-spin" /> : <StopCircle />}End Session
              </Button>
            </>
          }
        >
          <div className="flex items-start gap-3 text-sm leading-relaxed text-text-muted">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p>
              This ends the chat and every terminal in this session. Push or save your work before
              ending; retained workspace files are not a backup.
            </p>
          </div>
        </Dialog>
      )}

      {moveState === "lost" && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3 text-sm"
        >
          <p className="min-w-0 flex-1 basis-64 text-error">{session.movedFrom.error}</p>
          {owner && canMutate && (
            <MoveToPodButton
              hostId={session.movedFrom.hostId}
              sessionId={session.movedFrom.sessionId}
              agent={session.movedFrom.agent}
              label="Copy again"
              size="sm"
              variant="secondary"
              onMoved={() => void fetchSession()}
            />
          )}
        </div>
      )}

      {/* Main content — split pane for active sessions */}
      <div className="flex-1 min-h-0">
        {copying ? (
          <p
            role="status"
            className="flex h-full items-center justify-center gap-2 p-6 text-sm text-text-muted"
          >
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
            Starting a pod and copying the conversation from {session.movedFrom.hostName}…
          </p>
        ) : isActive ? (
          session.agentRuntime && !repoAgent ? (
            <SessionChat {...chatProps} readOnly={!canChat} onCostUpdate={handleCostUpdate} />
          ) : (
            <SplitPane
              leftLabel={interactive ? "Agent" : "Chat"}
              rightLabel={interactive ? "Checkout shell" : "Terminal"}
              revealRightKey={terminalPanes.join(",")}
              left={
                <div className="h-full" ref={agentPane}>
                  <ErrorBoundary label="Session chat">
                    <SessionChat
                      {...chatProps}
                      readOnly={!canChat}
                      selectedModel={repoAgent ? undefined : selectedModel}
                      onCostUpdate={handleCostUpdate}
                      onSendToAgent={handleSendToAgentRegister}
                      agentView={interactive ? view : undefined}
                      onChangeView={changeView}
                      renderAgentTerminal={(turnId) => (
                        <ErrorBoundary label="Agent terminal" key={turnId}>
                          <SessionTerminal sessionId={id} agentTurnId={turnId} />
                        </ErrorBoundary>
                      )}
                    />
                  </ErrorBoundary>
                </div>
              }
              right={
                !shells || (repoAgent && !terminalPanes.length) ? null : (
                  <div className="h-full flex flex-col">
                    <div className="flex-1 min-h-0 flex flex-col">
                      {!repoAgent && (
                        <div className="flex-1 min-h-0 basis-0" data-session-pane="pod-main">
                          <ErrorBoundary label="Terminal">
                            <SessionTerminal {...terminalProps} />
                          </ErrorBoundary>
                        </div>
                      )}
                      {terminalPanes.map((pane) => (
                        <section
                          key={pane}
                          data-session-pane={`pod-${pane}`}
                          aria-label={`Terminal ${Number(pane) + (repoAgent ? 0 : 1)}`}
                          className="flex flex-1 min-h-0 basis-0 flex-col border-t border-border"
                        >
                          <div className="flex shrink-0 items-center gap-2 bg-bg px-3 py-1.5 text-xs text-text-muted">
                            <Terminal className="h-3.5 w-3.5 text-primary" />
                            <span>
                              Terminal {Number(pane) + (repoAgent ? 0 : 1)}
                              {repoAgent && " · Shared checkout"}
                            </span>
                            <button
                              type="button"
                              aria-label={`Close terminal ${Number(pane) + (repoAgent ? 0 : 1)} pane`}
                              title="Close pane; keep the shell running"
                              onClick={() =>
                                replaceLayout(
                                  podTerminalsHref(
                                    id,
                                    terminalPanes.filter((p) => p !== pane),
                                  ),
                                )
                              }
                              className="ml-auto rounded p-1 hover:bg-bg-hover hover:text-text"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <div className="flex-1 min-h-0">
                            <ErrorBoundary label="Terminal">
                              <SessionTerminal
                                {...terminalProps}
                                agentShell={repoAgent}
                                terminal={pane}
                              />
                            </ErrorBoundary>
                          </div>
                        </section>
                      ))}
                    </div>
                    {/* PR cards inline below terminal when present */}
                    {(prs.length > 0 || untrackedLinks.length > 0) && (
                      <div className="shrink-0 border-t border-border bg-bg px-3 py-2">
                        <div className="flex items-center gap-2 overflow-x-auto">
                          <WorkLinkBadges sessionId={id} links={untrackedLinks} size="xs" max={4} />
                          {prs.map((pr: any) => (
                            <PrBadge key={pr.id} sessionId={id} pr={pr} />
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )
              }
            />
          )
        ) : (
          <div className="h-full flex flex-col">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs text-text-muted">
              <p role="status" className="min-w-0 flex-1">
                Session ended
                {session.endedAt &&
                  ` · Duration: ${formatDuration(session.createdAt, session.endedAt)}`}
              </p>
              {session.movedFrom && !textDeletedAt && owner && canMutate && (
                <DeleteChatTextButton
                  sessionId={id}
                  hostName={session.movedFrom.hostName}
                  onDeleted={handleTextDeleted}
                />
              )}
            </div>
            {session.movedFrom?.state === "failed" && (
              <p
                role="alert"
                className="shrink-0 border-b border-border px-4 py-3 text-sm text-error"
              >
                The session couldn&apos;t be moved: {session.movedFrom.error} It is unchanged on{" "}
                {session.movedFrom.hostName}.
              </p>
            )}
            <div className="flex-1 min-h-0">
              {textDeletedAt ? (
                <ChatTextDeleted
                  sessionId={id}
                  at={textDeletedAt}
                  hostName={session.movedFrom.hostName}
                  podTextLeft={podTextLeft}
                  onDeleted={owner && canMutate ? handleTextDeleted : undefined}
                />
              ) : (
                <SessionChat {...chatProps} readOnly />
              )}
            </div>
          </div>
        )}
      </div>
    </RunWorkspace>
  );
}

/** Compact inline PR badge for the terminal footer */
function PrBadge({ pr, sessionId }: { pr: any; sessionId: string }) {
  const canExpand = !!prCheckTarget(pr.prUrl);
  const checksIcon =
    {
      passing: <CheckCircle2 className="w-3 h-3 text-success" />,
      failing: <XCircle className="w-3 h-3 text-error" />,
      pending: <Clock className="w-3 h-3 text-warning" />,
    }[pr.prChecksStatus as string] ?? null;

  const reviewIcon =
    {
      approved: <CheckCircle2 className="w-3 h-3 text-success" />,
      changes_requested: <AlertTriangle className="w-3 h-3 text-warning" />,
      pending: <Clock className="w-3 h-3 text-text-muted" />,
    }[pr.prReviewStatus as string] ?? null;

  return (
    <span className="shrink-0 flex items-stretch rounded-md border border-border bg-bg-card text-xs hover:border-primary/30 transition-colors">
      <a
        href={pr.prUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center gap-2 px-2.5 py-1.5"
      >
        <PrIcon state={pr.prState} className="w-3 h-3" />
        <span className="font-medium">#{pr.prNumber}</span>
        <span
          className={cn(
            "text-[10px] font-medium uppercase px-1 py-0.5 rounded",
            pr.prState === "merged"
              ? "bg-purple-500/10 text-purple-400"
              : pr.prState === "closed"
                ? "bg-error/10 text-error"
                : "bg-success/10 text-success",
          )}
        >
          {pr.prState ?? "open"}
        </span>
        {!canExpand && checksIcon}
        {reviewIcon}
        <ExternalLink className="w-3 h-3 text-text-muted" />
      </a>
      {canExpand && (
        <PrChecks
          sessionId={sessionId}
          prUrl={pr.prUrl}
          label={`CI checks for #${pr.prNumber}${pr.prChecksStatus ? `, ${pr.prChecksStatus}` : ""}`}
          className="gap-1 rounded-l-none border-l border-border px-2"
        >
          {checksIcon} CI
        </PrChecks>
      )}
    </span>
  );
}
