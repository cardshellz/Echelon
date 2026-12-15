import * as React from "react";

/** Shared staff identity in full and collapsed navigation. */
export function EchelonWordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2.5 text-xl font-bold tracking-tight text-foreground">
      <svg aria-hidden="true" viewBox="0 0 36 36" className="size-8 shrink-0">
        <rect width="36" height="36" rx="10" fill="currentColor" className="text-primary" />
        <path fill="currentColor" className="text-primary-foreground" d="M8 9H29l-4 4H8zm0 7h17l-4 4H8zm0 7h13l-4 4H8z" />
      </svg>
      <span className={compact ? "sr-only" : undefined}>Echelon</span>
    </span>
  );
}
