"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { api } from "@/lib/api-client";
import { ConnectedSummary } from "@/components/connections/connected-summary";
import type { WorkSettings } from "@optio/shared";
import { toast } from "sonner";
import { cn, formatRelativeTime } from "@/lib/utils";
import { createPersistentAgentEventsClient } from "@/lib/ws-client";
import { getWsTokenProvider } from "@/lib/ws-auth";
import { LogViewer } from "@/components/log-viewer";
import { useAgentLiveLogs, useAgentTurnLogs } from "@/hooks/use-agent-logs";
import { useCurrentUser } from "@/hooks/use-current-user";
import {
  ArrowLeft,
  DollarSign,
  Server,
  Pause,
  Play,
  RotateCcw,
  Archive,
  Trash2,
  Inbox,
  ChevronDown,
  ChevronRight,
  Loader2,
  CircleDot,
} from "lucide-react";
import { RunsAsBadge } from "@/components/runs-as-badge";
import { AgentAvatar } from "@/components/agent-avatar";
import { DetailHeader } from "@/components/detail-header";
import { Segmented } from "@/components/ui/segmented";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { SessionExport } from "@/components/work-detail/session-export";
import { ChatDisplayControls, useChatDisplay } from "@/components/local/chat-display-controls";
import { ChatComposer } from "@/components/chat-box";
import { SplitPane } from "@/components/split-pane";
import { inputClass } from "@/components/ui/input";
import { AgentIcon } from "@/components/brand-icon";
import { ManagedBanner } from "@/components/ui/managed-banner";
import { ManagedChip } from "@/components/ui/managed-chip";
import type { ManagedBy } from "@optio/shared";

interface Agent {
  managedBy?: ManagedBy | null;
  /** Private work: whose it is (null = the organization's); `ownerName` when the API names them. */
  ownerUserId?: string | null;
  ownerName?: string | null;
  id: string;
  slug: string;
  name: string;
  description: string | null;
  state: string;
  enabled: boolean;
  agentRuntime: string;
  podLifecycle: string;
  totalCostUsd: string;
  consecutiveFailures: number;
  lastFailureReason: string | null;
  lastTurnAt: string | null;
  systemPrompt: string | null;
  agentsMd: string | null;
  initialPrompt: string;
  repoId?: string | null;
  settings?: WorkSettings | null;
  podSecrets?: string[] | null;
}

interface Message {
  id: string;
  senderType: string;
  senderName: string | null;
  body: string;
  broadcasted: boolean;
  receivedAt: string;
  processedAt: string | null;
  turnId: string | null;
}

interface Turn {
  id: string;
  turnNumber: number;
  wakeSource: string;
  haltReason: string | null;
  errorMessage: string | null;
  costUsd: string | null;
  summary: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export default function AgentDetailPage() {
  const params = useParams<{ id: string }>();
  const agentId = params.id;

  const [agent, setAgent] = useState<Agent | null>(null);
  const [inbox, setInbox] = useState({ pending: 0 });
  const [messages, setMessages] = useState<Message[]>([]);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [tab, setTab] = useState<"chat" | "turns" | "config">("chat");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [openTurns, setOpenTurns] = useState<Set<string>>(new Set());

  // Live log stream — fed into LogViewer in the chat tab. Same widget as
  // task / job / review log views; the only thing that varies is the source.
  const liveLogs = useAgentLiveLogs(agentId);

  const refreshAgent = useCallback(async () => {
    try {
      const res = await api.getPersistentAgent(agentId);
      setAgent(res.agent as Agent);
      setInbox(res.inbox);
    } catch {
      toast.error("Failed to load agent");
    }
  }, [agentId]);

  const refreshMessages = useCallback(async () => {
    try {
      const res = await api.listPersistentAgentMessages(agentId, 50);
      setMessages(res.messages as Message[]);
    } catch {
      // ignore
    }
  }, [agentId]);

  const refreshTurns = useCallback(async () => {
    try {
      const res = await api.listPersistentAgentTurns(agentId, 30);
      setTurns(res.turns as Turn[]);
    } catch {
      // ignore
    }
  }, [agentId]);

  useEffect(() => {
    refreshAgent();
    refreshMessages();
    refreshTurns();
  }, [refreshAgent, refreshMessages, refreshTurns]);

  // Subscribe to non-log events (state, message, turn lifecycle) — log
  // events are owned by useAgentLiveLogs.
  useEffect(() => {
    const client = createPersistentAgentEventsClient(agentId, getWsTokenProvider());
    client.connect();
    const unsubState = client.on("persistent_agent:state_changed", () => {
      refreshAgent();
      refreshTurns();
    });
    const unsubMsg = client.on("persistent_agent:message", () => {
      refreshAgent();
      refreshMessages();
    });
    const unsubStart = client.on("persistent_agent:turn_started", () => {
      refreshAgent();
      refreshTurns();
    });
    const unsubHalt = client.on("persistent_agent:turn_halted", () => {
      refreshAgent();
      refreshMessages();
      refreshTurns();
    });
    return () => {
      unsubState();
      unsubMsg();
      unsubStart();
      unsubHalt();
      client.disconnect();
    };
  }, [agentId, refreshAgent, refreshMessages, refreshTurns]);

  const submitMessage = async () => {
    if (!draft.trim() || sending) return;
    setSending(true);
    try {
      await api.sendPersistentAgentMessage(agentId, draft.trim());
      setDraft("");
      // Optimistically refresh
      refreshAgent();
      refreshMessages();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Send failed");
    } finally {
      setSending(false);
    }
  };

  const control = async (intent: "pause" | "resume" | "archive" | "restart") => {
    try {
      await api.controlPersistentAgent(agentId, intent);
      toast.success(`Sent ${intent} intent`);
      refreshAgent();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Control failed");
    }
  };

  // Each open turn renders an ExpandedTurnLogs child that owns its own
  // useAgentTurnLogs hook — no need to manage a turn-id → logs map here.
  const toggleTurn = (turn: Turn) => {
    const next = new Set(openTurns);
    if (next.has(turn.id)) {
      next.delete(turn.id);
    } else {
      next.add(turn.id);
    }
    setOpenTurns(next);
  };

  const remove = async () => {
    if (!confirm("Delete this agent and all its turn history?")) return;
    try {
      await api.deletePersistentAgent(agentId);
      toast.success("Deleted");
      window.location.href = "/work?view=agents";
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete failed");
    }
  };

  if (!agent) {
    return (
      <div className="p-6 text-text-muted text-sm flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading agent…
      </div>
    );
  }

  return (
    <>
      <DetailHeader
        switchWork
        icon={
          <AgentAvatar
            origin={{ spawnedBy: "optio" }}
            runtime={agent.agentRuntime}
            className="h-8 w-8"
          />
        }
        title={agent.name}
        subtitle={
          <Link
            href="/work?view=agents"
            className="inline-flex items-center gap-1 hover:text-primary"
          >
            <ArrowLeft className="w-3 h-3" />
            Work
          </Link>
        }
        state={agent.state}
        extraBadges={
          <>
            <span className="text-sm text-text-muted font-mono">@{agent.slug}</span>
            <RunsAsBadge ownerUserId={agent.ownerUserId} ownerName={agent.ownerName} />
            <ManagedChip managedBy={agent.managedBy} size="sm" />
          </>
        }
        metaItems={[
          <>
            <AgentIcon runtime={agent.agentRuntime} className="w-3 h-3" />
            {agent.agentRuntime}
          </>,
          <>
            <Server className="w-3 h-3" />
            <span className="capitalize">{agent.podLifecycle}</span>
          </>,
          <>
            <DollarSign className="w-3 h-3" />${Number(agent.totalCostUsd ?? 0).toFixed(4)} lifetime
          </>,
          ...(inbox.pending > 0
            ? [
                <span key="inbox" className="text-warning flex items-center gap-1">
                  <Inbox className="w-3 h-3" /> {inbox.pending} pending
                </span>,
              ]
            : []),
          ...(agent.consecutiveFailures > 0
            ? [
                <span key="failures" className="text-error">
                  {agent.consecutiveFailures} consecutive failures
                </span>,
              ]
            : []),
        ]}
        rightSlot={
          <>
            {agent.state === "paused" || agent.state === "failed" ? (
              <Button variant="secondary" size="sm" onClick={() => control("resume")}>
                <Play /> Resume
              </Button>
            ) : agent.state !== "archived" ? (
              <Button variant="secondary" size="sm" onClick={() => control("pause")}>
                <Pause /> Pause
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" onClick={() => control("restart")}>
              <RotateCcw /> Restart
            </Button>
            {agent.state !== "archived" ? (
              <Button variant="secondary" size="sm" onClick={() => control("archive")}>
                <Archive /> Archive
              </Button>
            ) : null}
            <Button variant="danger" size="sm" onClick={remove}>
              <Trash2 /> Delete
            </Button>
          </>
        }
      />
      {agent.managedBy && (
        <ManagedBanner managedBy={agent.managedBy} resourceId={agent.id} className="mx-6 mt-4" />
      )}

      <div className="page-column py-6">
        {agent.description ? (
          <p className="text-sm text-text-muted mb-4">{agent.description}</p>
        ) : null}

        {agent.lastFailureReason ? (
          <div className="text-xs text-error bg-error/5 border border-error/30 rounded-md px-3 py-2 mb-4">
            Last failure: {agent.lastFailureReason}
          </div>
        ) : null}

        <Segmented
          className="mb-4"
          size="md"
          surface="card"
          aria-label="Agent view"
          value={tab}
          onChange={setTab}
          options={[
            { value: "chat", label: "Chat" },
            { value: "turns", label: "Turns", count: turns.length },
            { value: "config", label: "Config" },
          ]}
        />

        {tab === "chat" ? (
          <ChatTab
            agent={agent}
            messages={messages}
            liveLogs={liveLogs}
            draft={draft}
            setDraft={setDraft}
            submitMessage={submitMessage}
            sending={sending}
          />
        ) : null}

        {tab === "turns" ? (
          <TurnsTab agentId={agentId} turns={turns} openTurns={openTurns} toggleTurn={toggleTurn} />
        ) : null}

        {tab === "config" ? <ConfigTab agent={agent} refresh={refreshAgent} /> : null}
      </div>
    </>
  );
}

function ChatTab({
  agent,
  messages,
  liveLogs,
  draft,
  setDraft,
  submitMessage,
  sending,
}: {
  agent: Agent;
  messages: Message[];
  liveLogs: ReturnType<typeof useAgentLiveLogs>;
  draft: string;
  setDraft: (v: string) => void;
  submitMessage: () => void;
  sending: boolean;
}) {
  const display = useChatDisplay();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const reversedMessages = [...messages].reverse();
  const visible = reversedMessages.filter(
    (m) =>
      !needle ||
      [m.body, m.senderName, m.senderType].some((value) => value?.toLowerCase().includes(needle)),
  );

  return (
    <div className="h-[min(720px,75dvh)] overflow-hidden rounded-xl border border-border/70 bg-bg-card/40">
      <SplitPane
        leftLabel="Inbox"
        rightLabel="Live activity"
        storageKey="optio-agent-detail-split"
        defaultLeftPct={50}
        left={
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex flex-wrap items-center gap-2 border-b border-border p-2">
              <SearchField
                size="sm"
                className="min-w-32 flex-1"
                label="Search inbox"
                value={query}
                onChange={setQuery}
              />
              <ChatDisplayControls />
              <SessionExport
                entries={() =>
                  reversedMessages.map((m) => ({
                    time: m.receivedAt,
                    label: [m.senderType, m.senderName, m.broadcasted ? "broadcast" : null]
                      .filter(Boolean)
                      .join(" "),
                    text: m.body,
                  }))
                }
              />
            </div>
            <div
              onKeyDown={display.onKeyDown}
              tabIndex={0}
              className="flex-1 overflow-y-auto overscroll-contain p-4"
            >
              <div className="mx-auto space-y-3" style={display.style}>
                {visible.length === 0 ? (
                  <div className="text-text-muted text-sm">
                    {needle
                      ? "No matching messages"
                      : "No messages yet. Send one below to wake the agent."}
                  </div>
                ) : (
                  visible.map((m) => (
                    <div
                      key={m.id}
                      className={cn(
                        "rounded-xl px-4 py-3 border",
                        m.senderType === "user"
                          ? "bg-primary/10 border-primary/20"
                          : m.senderType === "agent"
                            ? "bg-bg border-border"
                            : "bg-bg border-border/50 italic text-text-muted",
                      )}
                    >
                      <div className="flex items-center gap-2 text-xs text-text-muted mb-1">
                        <span className="font-mono">
                          {m.senderType}:{m.senderName ?? "unknown"}
                        </span>
                        {m.broadcasted ? (
                          <span className="px-1.5 py-0.5 rounded bg-warning/20 text-warning text-[10px]">
                            broadcast
                          </span>
                        ) : null}
                        <span className="ml-auto">{formatRelativeTime(m.receivedAt)}</span>
                      </div>
                      <div className="whitespace-pre-wrap break-words leading-relaxed">
                        {m.body}
                      </div>
                      {m.processedAt ? (
                        <div className="text-[10px] text-text-muted/70 mt-1">
                          Processed {formatRelativeTime(m.processedAt)}
                        </div>
                      ) : (
                        <div className="text-[10px] text-warning mt-1">Pending</div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
            <div className="border-t border-border p-3">
              <ChatComposer
                value={draft}
                onChange={setDraft}
                onSend={submitMessage}
                placeholder={`Message ${agent.name}…`}
                sending={sending}
                disabled={agent.state === "archived"}
              />
              <div className="mt-2 text-[11px] text-text-muted">
                {agent.state === "archived"
                  ? "This agent is archived."
                  : "Enter to send · Shift + Enter for a new line"}
              </div>
            </div>
          </div>
        }
        right={<LogViewer embedded externalLogs={liveLogs} />}
      />
    </div>
  );
}

function TurnsTab({
  agentId,
  turns,
  openTurns,
  toggleTurn,
}: {
  agentId: string;
  turns: Turn[];
  openTurns: Set<string>;
  toggleTurn: (turn: Turn) => void;
}) {
  if (turns.length === 0) {
    return <div className="text-text-muted text-sm">No turns yet.</div>;
  }
  return (
    <div className="space-y-2">
      {turns.map((turn) => {
        const isOpen = openTurns.has(turn.id);
        return (
          <div key={turn.id} className="border border-border/70 rounded-xl bg-bg-card/40">
            <button
              onClick={() => toggleTurn(turn)}
              className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-bg-hover/40"
            >
              {isOpen ? (
                <ChevronDown className="w-4 h-4 text-text-muted" />
              ) : (
                <ChevronRight className="w-4 h-4 text-text-muted" />
              )}
              <span className="text-sm font-medium">Turn #{turn.turnNumber}</span>
              <span className="text-xs text-text-muted">{turn.wakeSource}</span>
              {turn.haltReason ? (
                <span
                  className={cn(
                    "text-[10px] px-1.5 py-0.5 rounded",
                    turn.haltReason === "error"
                      ? "bg-error/15 text-error"
                      : "bg-text-muted/10 text-text-muted",
                  )}
                >
                  {turn.haltReason}
                </span>
              ) : (
                <span className="text-[10px] text-warning flex items-center gap-1">
                  <CircleDot className="w-2.5 h-2.5 animate-pulse" /> running
                </span>
              )}
              {turn.costUsd ? (
                <span className="text-xs text-text-muted ml-auto">
                  ${Number(turn.costUsd).toFixed(5)}
                </span>
              ) : null}
              <span className="text-xs text-text-muted">
                {formatRelativeTime(turn.startedAt ?? turn.createdAt)}
              </span>
            </button>
            {isOpen ? (
              <div className="border-t border-border">
                {turn.summary || turn.errorMessage ? (
                  <div className="px-3 pt-3">
                    {turn.summary ? (
                      <div className="text-xs text-text-muted mb-2 italic">{turn.summary}</div>
                    ) : null}
                    {turn.errorMessage ? (
                      <div className="text-xs text-error bg-error/5 border border-error/30 rounded px-2 py-1 mb-2">
                        {turn.errorMessage}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div className="h-[480px] flex flex-col">
                  <ExpandedTurnLogs agentId={agentId} turnId={turn.id} />
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function ConfigTab({ agent, refresh }: { agent: Agent; refresh: () => Promise<void> }) {
  const { canMutate, userId, authDisabled } = useCurrentUser();
  const canEdit = canMutate && (authDisabled || !agent.ownerUserId || agent.ownerUserId === userId);
  const [savingAccess, setSavingAccess] = useState(false);
  const [repoUrl, setRepoUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!agent.repoId) return;
    api
      .getRepo(agent.repoId)
      .then((r) => setRepoUrl(r.repo?.repoUrl ?? null))
      .catch(() => {});
  }, [agent.repoId]);
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-bg-card/40 p-4 space-y-2">
        <label htmlFor="agent-controller-access" className="block text-xs font-medium">
          Optio controller
        </label>
        <select
          id="agent-controller-access"
          className={inputClass()}
          disabled={!canEdit || savingAccess}
          value={agent.settings?.controllerAccess ?? "off"}
          onChange={async (e) => {
            setSavingAccess(true);
            try {
              await api.setPersistentAgentControllerAccess(
                agent.id,
                e.target.value as "off" | "read" | "manage",
              );
              await refresh();
              toast.success("Controller access saved");
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "Could not save controller access");
            } finally {
              setSavingAccess(false);
            }
          }}
        >
          <option value="off">Off</option>
          <option value="read">Read work and results</option>
          <option value="manage">Manage work and message agents</option>
        </select>
        <p className="text-xs text-text-muted">
          MCP tools for work, schedules, results and agent messages. New access takes effect next
          turn; removing access revokes the current credential.
        </p>
      </div>
      <div className="rounded-lg border border-border bg-bg-card/40 p-4">
        <ConnectedSummary
          repoUrl={agent.repoId ? repoUrl : null}
          agentType={agent.agentRuntime}
          ownerUserId={agent.ownerUserId ?? null}
          settings={agent.settings}
          podSecrets={agent.podSecrets}
        />
        <p className="text-[11px] text-text-muted/80 mt-2">
          Set when the agent was created; change it by making a new agent from the Work form.
        </p>
      </div>
      <Block title="System prompt" body={agent.systemPrompt} />
      <Block title="Operator manual (agents.md)" body={agent.agentsMd} />
      <Block title="Initial prompt" body={agent.initialPrompt} />
    </div>
  );
}

/**
 * Owns its own useAgentTurnLogs hook so each open turn gets a clean fetch
 * and unmounting (collapse) cleans up. Uses LogViewer for actual rendering
 * so the turn-history view matches the live activity panel and the task /
 * job / review log views one for one.
 */
function ExpandedTurnLogs({ agentId, turnId }: { agentId: string; turnId: string }) {
  const logs = useAgentTurnLogs(agentId, turnId);
  return <LogViewer externalLogs={logs} />;
}

function Block({ title, body }: { title: string; body: string | null }) {
  return (
    <div className="border border-border/70 rounded-xl bg-bg-card/40">
      <div className="px-4 py-3 border-b border-border/70 text-xs font-semibold text-text-muted">
        {title}
      </div>
      <pre className="px-3 py-2 text-xs whitespace-pre-wrap font-mono max-h-[400px] overflow-y-auto">
        {body ?? <span className="text-text-muted italic">(empty)</span>}
      </pre>
    </div>
  );
}
