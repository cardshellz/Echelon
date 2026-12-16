import { z } from "zod";
import { FinancialCommandError } from "../../../platform/commands/transactional-command.service";
import { ReceivingError } from "../domain/receiving-error";
import { ReceivingEntryError } from "../domain/receiving-entry";
import { ReceivingQuarantineError } from "../domain/receiving-quarantine";
import { ReceivingCloseIntegrityError } from "../domain/receiving-close-integrity.domain";
import { PurchasingError } from "../purchasing/purchasing.types";
import { ShipmentReceiptCoverageError } from "./receiving-shipment-coverage";
import { WorkspaceAuthorityError } from "./workspace/authority";

export function dockFailure(error: unknown) {
  if (!(error instanceof ReceivingError || error instanceof ReceivingEntryError ||
      error instanceof ReceivingQuarantineError || error instanceof ReceivingCloseIntegrityError ||
      error instanceof FinancialCommandError || error instanceof WorkspaceAuthorityError ||
      error instanceof PurchasingError || error instanceof ShipmentReceiptCoverageError)) return null;
  if (error.statusCode < 400 || error.statusCode >= 500) return null;
  const raw = "code" in error ? error.code : error.details?.code;
  const parsed = z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/).safeParse(raw);
  const code = parsed.success ? parsed.data : "RECEIVING_REVIEW_REQUIRED";
  const message = error.statusCode === 403 ? "Current receiving access is required." : error.message;
  return { status: error.statusCode, code, message };
}
