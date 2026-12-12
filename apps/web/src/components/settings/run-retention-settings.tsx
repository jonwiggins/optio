"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api, type DeploymentSettings, type DeploymentLimit } from "@/lib/api-client";
import { SectionCard } from "@/components/ui/section-card";
import { Segmented } from "@/components/ui/segmented";
import { Button } from "@/components/ui/button";
import { INPUT } from "./settings-ui";

/**
 * Settings → Access → Run retention: how long the logs, transcripts and
 * prompts of finished work are kept, in every workspace (docs/log-retention.md).
 * A deployment admin picks "Keep forever" (the default) or "Delete after N
 * days". When the deployment's config sets it (`OPTIO_RUN_LOG_RETENTION_DAYS`,
 * chart `retention.runLogsDays`) the config wins: the card shows its value
 * greyed out and the API refuses a change. Shown to deployment admins only.
 */

type Mode = "forever" | "days";

const daysWord = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
const summaryOf = (r: DeploymentLimit) =>
  r.value === null ? "Kept forever" : `Deleted after ${daysWord(r.value)}`;

export function RunRetentionSettings() {
  const [settings, setSettings] = useState<DeploymentSettings | null>(null);

  useEffect(() => {
    api
      .getDeploymentSettings()
      .then(setSettings)
      .catch(() => {});
  }, []);

  const retention = settings?.runRetention;
  if (!settings?.canEdit || !retention) return null;
  return <RetentionCard retention={retention} onSaved={setSettings} />;
}

function RetentionCard({
  retention,
  onSaved,
}: {
  retention: DeploymentLimit;
  onSaved: (s: DeploymentSettings) => void;
}) {
  const pinnedBy = retention.source === "config" ? (retention.configEnv ?? "an env var") : null;
  const [mode, setMode] = useState<Mode>(retention.value === null ? "forever" : "days");
  const [draft, setDraft] = useState(retention.value === null ? "" : String(retention.value));
  const [saving, setSaving] = useState(false);

  const parsed = draft.trim() === "" ? NaN : Number(draft);
  const validDays =
    /^\d+$/.test(draft.trim()) &&
    Number.isInteger(parsed) &&
    parsed >= retention.min &&
    parsed <= retention.max;
  const next = mode === "forever" ? null : validDays ? parsed : undefined;
  const changed = next !== undefined && next !== retention.value;

  const save = async () => {
    if (saving || !changed || next === undefined || pinnedBy) return;
    if (
      next !== null &&
      !confirm(
        `Delete the logs, transcripts and prompts of work that finished more than ${daysWord(
          next,
        )} ago, in every workspace? Deleted data can't be recovered.`,
      )
    )
      return;
    setSaving(true);
    try {
      const saved = await api.updateDeploymentSettings({ runRetentionDays: next });
      onSaved(saved);
      toast.success("Saved");
    } catch (err) {
      toast.error("Couldn't save", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setSaving(false);
    }
  };

  const locked = pinnedBy
    ? `Set by ${pinnedBy} in the deployment config`
    : saving
      ? "Saving"
      : undefined;

  return (
    <SectionCard
      label="Run retention"
      hint="Logs, transcripts and prompts of finished work"
      summary={summaryOf(retention)}
      bodyClassName="p-4 space-y-3"
    >
      <p className="text-xs text-text-muted" data-testid="run-retention">
        {retention.value === null
          ? "Run logs, session transcripts and prompts are kept until the run is deleted."
          : `The logs, session transcripts and prompts of work that finished more than ${daysWord(
              retention.value,
            )} ago are deleted. The runs themselves, their cost and the audit trail stay.`}{" "}
        This applies to every workspace on this deployment, private work included.
      </p>
      <form
        className={`space-y-2 ${pinnedBy ? "opacity-60" : ""}`}
        aria-disabled={!!pinnedBy}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Segmented
          value={mode}
          onChange={(m) => !locked && setMode(m)}
          aria-label="Run retention"
          options={[
            { value: "forever", label: "Keep forever", disabled: locked },
            { value: "days", label: "Delete after N days", disabled: locked },
          ]}
        />
        {mode === "days" && (
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="run-retention-days" className="text-sm">
              Delete after
            </label>
            <input
              id="run-retention-days"
              type="number"
              inputMode="numeric"
              min={retention.min}
              max={retention.max}
              step={1}
              value={draft}
              disabled={!!locked}
              onChange={(e) => setDraft(e.target.value)}
              className={`${INPUT} w-28`}
            />
            <span className="text-xs text-text-muted">
              days ({retention.min}-{retention.max})
            </span>
          </div>
        )}
        {!pinnedBy && (
          <Button type="submit" size="sm" disabled={saving || !changed}>
            Save
          </Button>
        )}
      </form>
      {pinnedBy && (
        <p className="text-[11px] text-text-muted" data-testid="run-retention-managed">
          Set by <code className="font-mono">{pinnedBy}</code> in the deployment config (Helm{" "}
          <code className="font-mono">retention.runLogsDays</code>). Change it there, or unset it to
          decide here.
        </p>
      )}
    </SectionCard>
  );
}
