"use client";

import { useState, useEffect } from "react";
import { X } from "lucide-react";
import type { InstanceUpdatePlan } from "@optio/shared";
import { useCurrentUser } from "@/hooks/use-current-user";
import { api } from "@/lib/api-client";
import { InstanceUpdateCard } from "./instance-update-card";

export function UpdateBanner() {
  const { isAdmin, isDeploymentAdmin, authDisabled, user } = useCurrentUser();
  const allowed = authDisabled || (isAdmin && isDeploymentAdmin);
  const [plan, setPlan] = useState<InstanceUpdatePlan | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let active = true;
    setPlan(null);
    if (allowed) {
      api
        .getInstanceUpdatePlan()
        .then((snapshot) => {
          if (active) setPlan(snapshot);
        })
        .catch(() => {
          // A missing preview (including a server still on the old version)
          // must not block Overview or fall back to patching images.
        });
    }
    return () => {
      active = false;
    };
  }, [allowed, user?.id, user?.workspaceId]);

  if (!allowed || !plan?.updateCheck || plan.status === "disabled" || dismissed) return null;
  if (!plan.updateAvailable && plan.status !== "unknown" && plan.status !== "local") return null;
  return (
    <div className="relative mb-4">
      <InstanceUpdateCard plan={plan} compact />
      <button
        type="button"
        aria-label="Dismiss update preview"
        className="absolute right-2 top-2 rounded-md p-1 text-text-muted hover:text-text"
        onClick={() => setDismissed(true)}
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
