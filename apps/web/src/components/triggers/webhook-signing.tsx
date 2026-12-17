"use client";

import { useState } from "react";
import { CopyButton, newTriggerSecret } from "./pylon-secret-dialog";

/** Only the unsaved key is available to the form. Leaving a saved key
 * untouched omits it from the write, so the server keeps the current key. */
export function WebhookSigning({
  pending,
  hasKey,
  onChange,
}: {
  pending?: string;
  hasKey?: boolean;
  onChange: (key?: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const required =
    typeof window === "undefined"
      ? process.env.OPTIO_REQUIRE_SIGNED_WEBHOOKS?.trim().toLowerCase() === "true"
      : (window as any).__OPTIO_CONFIG?.requireSignedWebhooks === true;
  const action = "text-primary hover:underline";
  return (
    <div className="space-y-2 text-xs text-text-muted">
      {pending ? (
        <>
          <div className="flex items-center gap-2">
            <input
              aria-label="Webhook signing key"
              autoComplete="off"
              className="min-w-0 flex-1 rounded border border-border bg-bg p-2 font-mono"
              type={visible ? "text" : "password"}
              value={pending}
              readOnly
            />
            <button type="button" className={action} onClick={() => setVisible(!visible)}>
              {visible ? "Hide" : "Show"}
            </button>
            <CopyButton label="Signing key" value={pending} />
          </div>
          <p>
            Copy this signing key before saving. {hasKey && "Saving replaces the current key. "}
            Send the hex HMAC-SHA256 of the exact request body in <code>X-Optio-Signature</code>.
          </p>
          {(hasKey || !required) && (
            <button
              type="button"
              className={action}
              onClick={() => {
                setVisible(false);
                onChange();
              }}
            >
              {hasKey ? "Keep current key" : "Allow unsigned requests"}
            </button>
          )}
        </>
      ) : (
        <>
          <p className={hasKey ? undefined : "text-warning"}>
            {hasKey
              ? "A signing key is configured. Saving keeps it."
              : required
                ? "This deployment blocks deliveries until you set a signing key."
                : "Unsigned webhook. Anyone who knows this URL can start work."}
          </p>
          <button type="button" className={action} onClick={() => onChange(newTriggerSecret())}>
            {hasKey ? "Replace signing key" : "Generate signing key"}
          </button>
        </>
      )}
    </div>
  );
}
