"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { AlertTriangle } from "lucide-react";
import { useCurrentUser } from "@/hooks/use-current-user";
import { api } from "@/lib/api-client";
import { useIsTokenRefreshBannerMounted } from "@/components/token-refresh-banner";

// Share the existing status poll. A failed run can trigger an immediate
// warning but only the validation result identifies the deployment token.
const DeploymentTokenExpired = createContext(false);

export function useDeploymentTokenExpired() {
  return useContext(DeploymentTokenExpired);
}

/**
 * Global banner shown on all pages when the Claude OAuth token is expired.
 * Listens for auth:failed WebSocket events and periodically checks auth status
 * so the banner appears proactively — before a task is launched and fails.
 */
export function GlobalAuthProvider({ children }: { children: ReactNode }) {
  const [deploymentExpired, setDeploymentExpired] = useState(false);
  const request = useRef(0);
  const [recentFailure, setRecentFailure] = useState(false);
  const [lastValidated, setLastValidated] = useState<string | null>(null);
  const widgetMounted = useIsTokenRefreshBannerMounted();

  const checkAuth = useCallback(async () => {
    const id = ++request.current;
    try {
      const res = await api.getAuthStatus();
      if (id !== request.current) return;
      setDeploymentExpired(res.subscription.expired === true);
      setRecentFailure(false);
      setLastValidated(res.subscription.lastValidated ?? null);
    } catch {
      // Network error — don't show banner
    }
  }, []);

  useEffect(() => {
    // Initial check
    checkAuth();

    // Poll every 5 minutes (matches the background worker interval)
    const interval = setInterval(checkAuth, 5 * 60 * 1000);

    // Listen for auth:failed events from WebSocket to show banner immediately
    const onAuthFailed = () => {
      setRecentFailure(true);
      void checkAuth();
    };

    // Listen for token updates to dismiss banner immediately
    const onAuthStatusChanged = () => {
      checkAuth();
    };

    window.addEventListener("optio:auth-failed", onAuthFailed);
    window.addEventListener("optio:auth-status-changed", onAuthStatusChanged);

    return () => {
      clearInterval(interval);
      window.removeEventListener("optio:auth-failed", onAuthFailed);
      window.removeEventListener("optio:auth-status-changed", onAuthStatusChanged);
    };
  }, [checkAuth]);

  return (
    <DeploymentTokenExpired.Provider value={deploymentExpired}>
      {(deploymentExpired || recentFailure) && !widgetMounted && (
        <GlobalAuthBanner lastValidated={lastValidated} deploymentExpired={deploymentExpired} />
      )}
      {children}
    </DeploymentTokenExpired.Provider>
  );
}

function GlobalAuthBanner({
  lastValidated,
  deploymentExpired,
}: {
  lastValidated: string | null;
  deploymentExpired: boolean;
}) {
  const { canManageDeploymentSecrets } = useCurrentUser();
  const validatedAgo = lastValidated ? formatTimeAgo(lastValidated) : null;

  return (
    <div className="shrink-0 bg-warning/10 border-b border-warning/30 px-4 py-2 flex items-center gap-2 text-sm">
      <AlertTriangle className="w-4 h-4 text-warning shrink-0" />
      <span className="text-text-heading font-medium">
        {deploymentExpired ? "Deployment Claude OAuth token expired" : "Claude sign-in failed"}
      </span>
      <span className="text-text-muted">
        {!deploymentExpired ? (
          "Check the affected run for details."
        ) : canManageDeploymentSecrets ? (
          <>
            Update the shared token on{" "}
            <a href="/" className="underline hover:text-text transition-colors">
              Overview
            </a>{" "}
            or replace <code>CLAUDE_CODE_OAUTH_TOKEN</code> in{" "}
            <a
              href="/settings#integrations"
              className="underline hover:text-text transition-colors"
            >
              Deployment secrets
            </a>
            .
          </>
        ) : (
          "Ask a deployment admin to replace the shared token."
        )}
      </span>
      {validatedAgo && (
        <span className="ml-auto text-xs text-text-muted/60">checked {validatedAgo}</span>
      )}
    </div>
  );
}

function formatTimeAgo(isoDate: string): string {
  const diff = Date.now() - new Date(isoDate).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
