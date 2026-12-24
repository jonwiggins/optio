"use client";

import { useState } from "react";
import { ChevronDown, Copy } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

// The same decorative pattern is used on iOS. Verification always uses the full address.
const avatarTones = [
  "bg-violet-500/12 text-[color-mix(in_srgb,var(--color-violet-500)_65%,var(--color-text-heading))]",
  "bg-teal-500/12 text-[color-mix(in_srgb,var(--color-teal-500)_65%,var(--color-text-heading))]",
  "bg-blue-500/12 text-[color-mix(in_srgb,var(--color-blue-500)_65%,var(--color-text-heading))]",
  "bg-amber-500/12 text-[color-mix(in_srgb,var(--color-amber-500)_65%,var(--color-text-heading))]",
  "bg-pink-500/12 text-[color-mix(in_srgb,var(--color-pink-500)_65%,var(--color-text-heading))]",
];

export function SenderAvatar({ address, className }: { address: string; className?: string }) {
  let hash = 2166136261;
  for (let i = 0; i < address.length; i++) {
    hash = Math.imul(hash ^ address.charCodeAt(i), 16777619);
  }
  let pixels = "";
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      if (hash & (1 << (y * 3 + Math.min(x, 4 - x)))) {
        pixels += `M${x * 4} ${y * 4}h4v4h-4z`;
      }
    }
  }
  return (
    <svg
      aria-hidden
      viewBox="-8 -8 36 36"
      className={cn(
        "size-9 shrink-0 rounded-xl ring-1 ring-inset ring-current/10",
        avatarTones[(hash >>> 16) % avatarTones.length],
        className,
      )}
    >
      <path d={pixels || "M8 8h4v4H8z"} fill="currentColor" />
    </svg>
  );
}

// Keep the full, selectable value available without filling every result row with a key.
export function PublicKey({
  address,
  label,
  expanded = false,
}: {
  address: string;
  label: string;
  expanded?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      toast.success(label + " copied");
    } catch {
      setOpen(true);
      toast.error("Select the full address to copy it manually.");
    }
  }
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label={label}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-8 min-w-0 items-center gap-1.5 rounded-md text-xs text-text-muted hover:text-text"
        >
          <span className="truncate font-mono">
            {address.length > 26 ? address.slice(0, 13) + "…" + address.slice(-9) : address}
          </span>
          <ChevronDown
            aria-hidden
            className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
          />
        </button>
        <button
          type="button"
          onClick={() => void copy()}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-text-muted hover:bg-bg-hover hover:text-text"
          aria-label={"Copy " + label.toLowerCase()}
          title={"Copy " + label.toLowerCase()}
        >
          <Copy aria-hidden className="size-3.5" />
        </button>
      </div>
      {open && (
        <code className="mt-1 block rounded-lg border border-border/70 bg-bg px-3 py-2.5 text-xs leading-relaxed break-all select-all">
          {address}
        </code>
      )}
    </div>
  );
}
