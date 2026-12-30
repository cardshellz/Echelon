/**
 * Retired: the July 2026 variant-only reservation counter trimmer cannot
 * distinguish canonical claim resources, pooled conversion followers, picked
 * custody, and confirmed shipment corrections. Neither its dry-run nor its
 * apply mode represents current reservation authority.
 *
 * Keep a fail-closed command tombstone for operators with old runbooks. The
 * inventory-planning claim owner and Control Tower correction diagnostics are
 * the supported path; never approximate their ownership from variant totals.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RETIRED_RESERVATION_REPAIR_MESSAGE =
  "Retired reservation repair: variant-only counter trimming cannot reconcile canonical claims. " +
  "Use Control Tower correction evidence and the canonical inventory owner; no database connection was opened.";

export function rejectRetiredReservationRepair(): never {
  throw Object.assign(new Error(RETIRED_RESERVATION_REPAIR_MESSAGE), {
    code: "LEGACY_RESERVATION_REPAIR_RETIRED",
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    rejectRetiredReservationRepair();
  } catch (error) {
    console.error(error instanceof Error ? error.message : RETIRED_RESERVATION_REPAIR_MESSAGE);
    process.exitCode = 1;
  }
}
