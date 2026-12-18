// Preserve the existing 15-minute worker lease. Lease expiry permits recovery
// of this request only. It never proves that an earlier payment cannot settle.
const AUTO_RELOAD_LEASE_MS = 15 * 60 * 1000;

// Local replay budget for a missing reply. Beyond it, only a known payment
// receipt, a verified webhook or operator reconciliation may release the fence.
const AUTO_RELOAD_REPLAY_WINDOW_MS = 6 * 60 * 60 * 1000;

export function decideAutoReloadRecovery(input: {
  now: Date;
  createdAt: Date;
  lastClaimAt: Date;
  sameRequest: boolean;
  knownIntent: boolean;
  hasReceipt: boolean;
}): "busy" | "review" | "post" | "replay" {
  const age = input.now.getTime() - input.createdAt.getTime();
  const sinceClaim = input.now.getTime() - input.lastClaimAt.getTime();
  if (!Number.isSafeInteger(age) || !Number.isSafeInteger(sinceClaim) || age < sinceClaim || sinceClaim < 0) {
    return "review";
  }
  if (sinceClaim < AUTO_RELOAD_LEASE_MS) return "busy";
  if (!input.sameRequest) return "review";
  if (input.knownIntent) return input.hasReceipt ? "post" : "review";
  if (input.hasReceipt || age >= AUTO_RELOAD_REPLAY_WINDOW_MS) return "review";
  return "replay";
}
