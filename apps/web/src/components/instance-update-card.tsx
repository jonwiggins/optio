"use client";

import { ArrowUpCircle, ExternalLink, Info } from "lucide-react";
import { updatePlanGuidance, updatePlanTitle, type InstanceUpdatePlan } from "@optio/shared";
import { isOfflineUi } from "@/lib/offline-ui";

/** Saved chat results are snapshots. A newer version is never proof of installation. */
export function InstanceUpdateCard({
  plan,
  compact = false,
}: {
  plan: InstanceUpdatePlan;
  compact?: boolean;
}) {
  const Icon = plan.updateAvailable ? ArrowUpCircle : Info;
  const checked = plan.status === "unknown" ? plan.lastSuccessfulCheckAt : plan.checkedAt;
  const releaseLink =
    !isOfflineUi() && plan.latest && /^\d+\.\d+\.\d+$/.test(plan.latest)
      ? `https://github.com/jonwiggins/optio/releases/tag/v${plan.latest}`
      : null;

  return (
    <article
      aria-label="Optio update preview"
      className="rounded-lg border border-border bg-bg-card p-3 text-sm text-text"
    >
      <div className="flex gap-2">
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <h3 className="font-medium text-text-heading">{updatePlanTitle(plan)}</h3>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
            <span>
              Running <span className="font-mono text-text">{plan.current}</span>
            </span>
            {plan.latest && (
              <span>
                Published <span className="font-mono text-text">{plan.latest}</span>
              </span>
            )}
            {checked && (
              <span>
                {plan.status === "unknown" ? "Last successful check" : "Checked"}{" "}
                <time dateTime={checked}>{new Date(checked).toLocaleString()}</time>
              </span>
            )}
          </div>
          <details open={!compact}>
            <summary className="cursor-pointer text-xs font-medium text-primary">
              Upgrade requirements
            </summary>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-text-muted">
              {updatePlanGuidance(plan).map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          </details>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="text-text-muted">Preview only · No update started</span>
            {releaseLink && (
              <a
                href={releaseLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                Release notes <ExternalLink aria-hidden className="size-3" />
              </a>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
