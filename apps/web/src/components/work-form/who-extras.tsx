"use client";

import { Plus } from "lucide-react";
import type { AgentCredential, ResourceOwner } from "@optio/shared";
import { ownerOf, scopeOf } from "@/lib/owner";
import { Segmented } from "@/components/ui/segmented";
import { inputClass } from "@/components/ui/input";
import { OwnerPicker } from "@/components/ui/owner-picker";

/**
 * The Who section's ownership rows: what the agent signs in with (its keys
 * and tokens, or a model provider it reaches its models through), and who
 * owns the work. (What the pod is connected to — secrets included — is the
 * "Connected to" row, components/connections.)
 */

const DEFAULT = "__default__";

export interface SignInOption {
  credential: AgentCredential;
  /** Why it can't be picked here (a machines-only provider, …). */
  disabled?: string;
}

/** The pill text: the label, "(private)" for yours, "· default" for the one a run gets anyway. */
function signInLabel(c: AgentCredential): string {
  return `${c.label}${c.owner === "me" ? " (private)" : ""}${c.default ? " · default" : ""}`;
}

/**
 * `Default` + every credential the work may sign in with, plus `+` to add
 * one. A value the list no longer has (a removed secret) is shown as such so
 * Default can be picked instead.
 */
export function SignInRow({
  options,
  value,
  onPick,
  onAdd,
  hint,
  loading = false,
  compact = false,
}: {
  options: SignInOption[];
  /** The picked credential id (`secret:…` / `provider:…`), or null for Default. */
  value: string | null;
  onPick: (c: AgentCredential | null) => void;
  /** Opens the add dialog; omitted where nothing can be added (work on a machine). */
  onAdd?: () => void;
  /** The sentence under the pills. */
  hint: string;
  loading?: boolean;
  compact?: boolean;
}) {
  const known = value === null || options.some((o) => o.credential.id === value);
  const reasons = options.filter((o) => o.disabled && o.credential.id !== value);
  const pick = (id: string) => {
    if (id === DEFAULT) return onPick(null);
    const option = options.find((o) => o.credential.id === id);
    if (option && !option.disabled) onPick(option.credential);
  };
  const choices = [
    { value: DEFAULT, label: "Default", testId: "credential-default", disabled: undefined },
    ...options.map((o) => ({
      value: o.credential.id,
      label: signInLabel(o.credential),
      disabled: o.disabled,
      testId: `credential-${o.credential.id}`,
    })),
    ...(value !== null && !known
      ? [
          {
            value,
            label: loading ? "Loading saved credential…" : "Credential unavailable",
            disabled: loading ? "Wait or choose Default" : "Choose another sign-in or Default",
            testId: loading ? "credential-loading" : "credential-removed",
          },
        ]
      : []),
  ];
  return (
    <div className="min-w-0" data-testid="credential-row">
      <label className="block text-xs text-text-muted mb-1">Signed in with</label>
      <div className={compact ? "flex items-center gap-2" : "flex flex-wrap items-start gap-2"}>
        {compact ? (
          <select
            aria-label="Signed in with"
            className={inputClass({ size: "sm", className: "min-w-0" })}
            value={value ?? DEFAULT}
            onChange={(e) => pick(e.target.value)}
            title={hint}
          >
            {choices.map((o) => (
              <option key={o.value} value={o.value} disabled={!!o.disabled}>
                {o.label}
                {o.disabled && ` — ${o.disabled}`}
              </option>
            ))}
          </select>
        ) : (
          <Segmented
            aria-label="Signed in with"
            wrap
            value={value ?? DEFAULT}
            onChange={pick}
            options={choices}
          />
        )}
        {onAdd && (
          <button
            type="button"
            data-testid="credential-add"
            aria-label="Add credentials"
            title="Add credentials"
            onClick={onAdd}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-dashed border-border text-text-muted transition-colors hover:border-primary hover:text-primary"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {!compact && (
        <p className="text-[11px] text-text-muted/80 mt-1.5">
          {hint}
          {reasons.length > 0 && ` ${reasons[0].credential.label}: ${reasons[0].disabled}.`}
        </p>
      )}
    </div>
  );
}

const PRIVATE_WORK_HINT =
  "Runs with your own secrets, model providers and connections. Only you see it; admins see that it exists.";
const ORG_WORK_HINT =
  "Uses the organization's secrets, providers and connections. Everyone in the workspace sees it.";

/**
 * The work's Owner: the organization, or you. Speaks `ResourceOwner`
 * (`workspace` / `me`) to the form; `note` (why a pick switched the owner)
 * replaces the helper sentence.
 */
export function OwnerRow({
  owner,
  onChange,
  note,
  compact,
}: {
  owner: ResourceOwner;
  onChange: (owner: ResourceOwner) => void;
  note?: string | null;
  compact?: boolean;
}) {
  return (
    <OwnerPicker
      compact={compact}
      label="Owner"
      what="work"
      value={scopeOf(owner)}
      onChange={(v) => onChange(ownerOf(v))}
      privateHint={note ?? PRIVATE_WORK_HINT}
      orgHint={note ?? ORG_WORK_HINT}
    />
  );
}
