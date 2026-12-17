"use client";

/**
 * Shared trigger configuration UI — used by Task create flows (both Repo and Standalone)
 * and any detail page that manages triggers on a task_config or workflow.
 *
 * Callers pass the current config and get back an onChange with the next
 * shape. Webhook paths are auto-generated if the user doesn't supply one.
 */

import { useMemo, useState, Children } from "react";
import { Clock, Play, Webhook, Ticket } from "lucide-react";
import { SegmentedButton, SegmentedGroup, evenColumns } from "@/components/ui/segmented";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/input";
import { featureAllows, featureFilter, type DeploymentFeatures } from "@optio/shared";
import { useFeatures } from "@/hooks/use-features";
import { newTriggerSecret } from "@/components/triggers/pylon-secret-dialog";
import { WebhookSigning } from "@/components/triggers/webhook-signing";
import { randomSlug } from "@/lib/random-slug";

export type TriggerType = "manual" | "schedule" | "webhook" | "ticket";

const TICKET_SOURCES = ["github", "gitlab", "linear", "jira", "notion"] as const;
export type TicketSource = (typeof TICKET_SOURCES)[number];

const TICKET_SOURCE_LABELS: Record<TicketSource, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  linear: "Linear",
  jira: "Jira",
  notion: "Notion",
};

/** The offered ticket sources in display order; the first is the default. */
export function ticketSourcesFor(features: DeploymentFeatures): TicketSource[] {
  return featureFilter("ticketSources", TICKET_SOURCES, features);
}

export function defaultTicketSource(features: DeploymentFeatures): TicketSource {
  return ticketSourcesFor(features)[0] ?? "github";
}

export interface TriggerConfig {
  type: TriggerType;
  cronExpression?: string;
  timezone?: string;
  webhookPath?: string;
  webhookKey?: string;
  hasWebhookKey?: boolean;
  ticketSource?: TicketSource;
  ticketLabels?: string[];
}

/** Picking a trigger by hand and starting on the deployment's only trigger use the same defaults. */
export function triggerConfigFor(
  type: TriggerType,
  current: TriggerConfig,
  features: DeploymentFeatures,
  savedWebhook?: TriggerConfig,
): TriggerConfig {
  switch (type) {
    case "manual":
      return { type };
    case "schedule":
      return { type, cronExpression: current.cronExpression ?? "0 9 * * *" };
    case "webhook":
      if (current.type === type) return current;
      if (savedWebhook?.type === type) return savedWebhook;
      return { type, webhookPath: `hook-${randomSlug()}`, webhookKey: newTriggerSecret() };
    case "ticket":
      return {
        type,
        ticketSource: current.ticketSource ?? defaultTicketSource(features),
        ticketLabels: current.ticketLabels ?? [],
      };
  }
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: "Every hour", expr: "0 * * * *" },
  { label: "Every 6h", expr: "0 */6 * * *" },
  { label: "Daily 09:00 UTC", expr: "0 9 * * *" },
  { label: "Weekdays 09:00 UTC", expr: "0 9 * * 1-5" },
  { label: "Mon 09:00 UTC", expr: "0 9 * * 1" },
];

export function cronIsValid(expr: string | undefined | null): boolean {
  if (!expr) return false;
  return expr.trim().split(/\s+/).length === 5;
}

export function describeCronPreset(expr: string): string | null {
  const preset = CRON_PRESETS.find((p) => p.expr === expr);
  return preset ? preset.label : null;
}

/** The most type pills in one row; more wrap into rows as even as possible (`evenColumns`). */
const PILLS_PER_ROW = 6;

interface Props {
  value: TriggerConfig;
  /** Restore the saved hook if an edit switches away from Webhook and back. */
  savedWebhook?: TriggerConfig;
  onChange: (next: TriggerConfig) => void;
  /** When true, hide the "manual" option (e.g. on pages where manual is implicit). */
  hideManual?: boolean;
  /** Optional label shown above the type pills. */
  label?: string;
  /** A compact control that still uses this picker's initialization for built-in triggers. */
  typePicker?: (pick: (type: TriggerType) => void) => React.ReactNode;
  /** Extra pills rendered after the built-in ones (e.g. event triggers the caller owns). */
  extra?: React.ReactNode;
  /** True when one of the caller's extra pills is the active one. */
  extraActive?: boolean;
  /** Hide the built-in config panels (the caller renders its own for an extra pill). */
  hideConfig?: boolean;
  /** Label for the manual pill (e.g. "Messages" for a persistent agent). */
  manualLabel?: string;
  /** Rendered inside a card: panels sit on the page background so they read as recessed. */
  inset?: boolean;
  /** Per type, why it can't be picked right now (e.g. an edit that keeps the saved kind). */
  disabledTypes?: Partial<Record<TriggerType, string | undefined>>;
}

export function TriggerSelector({
  value,
  onChange,
  savedWebhook,
  hideManual = false,
  label,
  extra,
  typePicker,
  extraActive = false,
  hideConfig = false,
  manualLabel = "Manual",
  inset = false,
  disabledTypes = {},
}: Props) {
  const panelBg = inset ? "bg-bg" : "bg-bg-card";
  // The built-in types the deployment feature lists offer (OPTIO_TRIGGERS).
  const { features } = useFeatures();
  const offers = (t: TriggerType) => featureAllows("triggers", t, features);
  const builtIn = (["schedule", "webhook", "ticket"] as const).filter(offers).length;
  const hint = useMemo(() => {
    if (value.type !== "schedule") return null;
    if (!cronIsValid(value.cronExpression)) return "Expected five space-separated fields.";
    const preset = describeCronPreset(value.cronExpression!);
    return preset ? `Runs: ${preset} (UTC)` : "Five-field cron expression (UTC).";
  }, [value.type, value.cronExpression]);

  const setType = (type: TriggerType) =>
    onChange(triggerConfigFor(type, value, features, savedWebhook));

  return (
    <div className="space-y-3">
      {label && <label className="block text-sm text-text-muted">{label}</label>}
      {typePicker ? (
        typePicker(setType)
      ) : (
        <SegmentedGroup
          size="md"
          surface={inset ? "bg" : "card"}
          columns={evenColumns(
            (hideManual || !offers("manual") ? 0 : 1) + builtIn + Children.count(extra),
            PILLS_PER_ROW,
          )}
        >
          {!hideManual && offers("manual") && (
            <TriggerTypeButton
              icon={<Play className="w-3.5 h-3.5" />}
              label={manualLabel}
              active={!extraActive && value.type === "manual"}
              onClick={() => setType("manual")}
              disabled={disabledTypes.manual}
            />
          )}
          {offers("schedule") && (
            <TriggerTypeButton
              icon={<Clock className="w-3.5 h-3.5" />}
              label="Schedule"
              active={!extraActive && value.type === "schedule"}
              onClick={() => setType("schedule")}
              disabled={disabledTypes.schedule}
            />
          )}
          {offers("webhook") && (
            <TriggerTypeButton
              icon={<Webhook className="w-3.5 h-3.5" />}
              label="Webhook"
              active={!extraActive && value.type === "webhook"}
              onClick={() => setType("webhook")}
              disabled={disabledTypes.webhook}
            />
          )}
          {offers("ticket") && (
            <TriggerTypeButton
              icon={<Ticket className="w-3.5 h-3.5" />}
              label="Ticket"
              active={!extraActive && value.type === "ticket"}
              onClick={() => setType("ticket")}
              disabled={disabledTypes.ticket}
            />
          )}
          {extra}
        </SegmentedGroup>
      )}

      {!hideConfig && !extraActive && value.type === "schedule" && (
        <div className={`p-3 rounded-lg ${panelBg} border border-border space-y-2`}>
          <label className="block text-xs text-text-muted">Cron expression</label>
          <input
            type="text"
            value={value.cronExpression ?? ""}
            onChange={(e) => onChange({ ...value, cronExpression: e.target.value })}
            className={inputClass({ className: "font-mono" })}
          />
          <div className="flex flex-wrap gap-1.5">
            {CRON_PRESETS.map((p) => (
              <button
                key={p.expr}
                type="button"
                onClick={() => onChange({ ...value, cronExpression: p.expr })}
                className="px-2 py-1 text-xs rounded bg-bg border border-border hover:border-primary/60 text-text-muted hover:text-text transition-colors"
              >
                {p.label}
              </button>
            ))}
          </div>
          {hint && <p className="text-xs text-text-muted/60">{hint}</p>}
          <label className="block text-xs text-text-muted">
            Timezone
            <input
              aria-label="Schedule timezone"
              value={value.timezone ?? "UTC"}
              onChange={(e) => onChange({ ...value, timezone: e.target.value })}
              placeholder="America/Denver"
              className={inputClass({ className: "mt-1 font-mono" })}
            />
          </label>
        </div>
      )}

      {!hideConfig && !extraActive && value.type === "webhook" && (
        <div className={`p-3 rounded-lg ${panelBg} border border-border space-y-2`}>
          <label className="block text-xs text-text-muted">Webhook path</label>
          <div className="flex items-center gap-2">
            <span className="text-xs text-text-muted font-mono">/api/hooks/</span>
            <input
              type="text"
              value={value.webhookPath ?? ""}
              onChange={(e) => onChange({ ...value, webhookPath: e.target.value })}
              className={inputClass({ className: "flex-1 font-mono" })}
            />
          </div>
          <p className="text-xs text-text-muted/60">
            POST to this path to trigger a run. The path must be unique across the deployment.
          </p>
          <WebhookSigning
            pending={value.webhookKey}
            hasKey={value.hasWebhookKey}
            onChange={(webhookKey) => onChange({ ...value, webhookKey })}
          />
        </div>
      )}

      {!hideConfig && !extraActive && value.type === "ticket" && (
        <TicketConfigPanel
          panelBg={panelBg}
          source={value.ticketSource ?? defaultTicketSource(features)}
          sources={ticketSourcesFor(features)}
          labels={value.ticketLabels ?? []}
          onSourceChange={(source) => onChange({ ...value, ticketSource: source })}
          onLabelsChange={(labels) => onChange({ ...value, ticketLabels: labels })}
        />
      )}
    </div>
  );
}

function TicketConfigPanel({
  panelBg,
  source,
  sources,
  labels,
  onSourceChange,
  onLabelsChange,
}: {
  panelBg: string;
  source: TicketSource;
  /** The sources to offer (the trigger list's), in order. */
  sources: readonly TicketSource[];
  labels: string[];
  onSourceChange: (source: TicketSource) => void;
  onLabelsChange: (labels: string[]) => void;
}) {
  const [labelInput, setLabelInput] = useState("");

  const addLabel = () => {
    const trimmed = labelInput.trim();
    if (trimmed && !labels.includes(trimmed)) {
      onLabelsChange([...labels, trimmed]);
    }
    setLabelInput("");
  };

  const removeLabel = (label: string) => {
    onLabelsChange(labels.filter((l) => l !== label));
  };

  return (
    <div className={`p-3 rounded-lg ${panelBg} border border-border space-y-3`}>
      <div>
        <label htmlFor="ticket-source" className="block text-xs text-text-muted mb-1">
          Source
        </label>
        <select
          id="ticket-source"
          value={source}
          onChange={(e) => onSourceChange(e.target.value as TicketSource)}
          className={inputClass()}
        >
          {(sources.includes(source) ? sources : [...sources, source]).map((s) => (
            <option key={s} value={s}>
              {TICKET_SOURCE_LABELS[s]}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor="ticket-labels" className="block text-xs text-text-muted mb-1">
          Labels <span className="text-text-muted/60">(optional)</span>
        </label>
        <div className="flex items-center gap-2">
          <input
            id="ticket-labels"
            type="text"
            value={labelInput}
            onChange={(e) => setLabelInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addLabel();
              }
            }}
            placeholder="e.g. cve, bug"
            className={inputClass({ className: "flex-1" })}
          />
          <Button type="button" variant="secondary" onClick={addLabel}>
            Add
          </Button>
        </div>
        {labels.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {labels.map((label) => (
              <span
                key={label}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary text-xs"
              >
                {label}
                <button
                  type="button"
                  onClick={() => removeLabel(label)}
                  className="hover:text-primary/70 transition-colors"
                  aria-label={`Remove ${label}`}
                >
                  &times;
                </button>
              </span>
            ))}
          </div>
        )}
        <p className="text-xs text-text-muted/60 mt-1">
          Only tickets with at least one matching label will fire this trigger. Leave empty to match
          all tickets from the source.
        </p>
      </div>
    </div>
  );
}

export function TriggerTypeButton({
  icon,
  label,
  active,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  /** Why it can't be picked right now; the active pill is never disabled. */
  disabled?: string;
}) {
  return (
    <SegmentedButton active={active} onClick={onClick} disabled={disabled} icon={icon}>
      {label}
    </SegmentedButton>
  );
}
