"use client";

import { useState, type ReactNode } from "react";
import { displayableImageUrl } from "@/lib/offline-ui";

/**
 * A person's picture from their sign-in provider, or `fallback` when there is
 * none or it doesn't load (Google rate-limits its avatar host). No referrer is
 * sent, so the provider isn't told where Optio runs.
 */
export function AvatarImage({
  url,
  className,
  fallback,
}: {
  url: string | null | undefined;
  className?: string;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = displayableImageUrl(url);
  if (!src || failed === src) return <>{fallback}</>;
  return (
    <img
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(src)}
      className={className}
    />
  );
}
