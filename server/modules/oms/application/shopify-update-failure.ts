import { ZodError } from "zod";
import { OMS_INGEST_STAGES } from "./oms-ingest-stage";

/** A bounded diagnostic shared by the OMS order-update handler and its local retry worker.
 * Never transports an exception message, SQL, response body or request payload. */
export const SHOPIFY_UPDATE_FAILURE_HEADER = "x-echelon-order-update-failure";
const stages = [
  "inbox", "channel", "ingest", "ingest_map", ...OMS_INGEST_STAGES,
  "edit_guard", "payment", "money", "order_header", "warehouse_header",
  "warehouse_address", "line_observation", "warehouse_reconciliation",
  "authority_gap", "event", "notification", "inbox_success",
] as const;
export type ShopifyUpdateFailureStage = typeof stages[number];
const codes = [
  "unknown", "db_timeout", "db_serialization", "db_deadlock", "db_constraint",
  "db_lock_unavailable", "db_invalid_data", "canonical_demand_reconciliation",
  "country_validation", "schema_validation", "money_input_invalid", "money_input_overflow",
  "customer_identity_invalid", "customer_identity_missing", "customer_identity_conflict",
  "order_identity_unavailable", "source_variant_invalid", "catalog_identity_invalid",
  "catalog_evidence_invalid", "catalog_identity_ambiguous", "catalog_identity_conflict",
  "catalog_product_conflict", "catalog_variant_conflict", "catalog_identity_change_review",
  "catalog_variant_inactive", "quantity_evidence_invalid", "edit_hold_owner_invalid",
  "edit_release_owner_changed",
] as const;
type FailureCode = typeof codes[number];

// Keep exact allowlisted codes rather than forwarding arbitrary error.code values.
const knownClassifications: ReadonlyMap<string, FailureCode> = new Map<string, FailureCode>([
  ["57014", "db_timeout"], ["40001", "db_serialization"], ["40P01", "db_deadlock"],
  ["23502", "db_constraint"], ["23503", "db_constraint"], ["23505", "db_constraint"],
  ["23514", "db_constraint"], ["23P01", "db_constraint"], ["55P03", "db_lock_unavailable"],
  ["22001", "db_invalid_data"], ["22003", "db_invalid_data"], ["22007", "db_invalid_data"],
  ["22008", "db_invalid_data"], ["22P02", "db_invalid_data"],
  ["CANONICAL_DEMAND_RECONCILIATION_FAILED", "canonical_demand_reconciliation"],
  ["ORDER_COUNTRY_INVALID", "country_validation"], ["ORDER_COUNTRY_REQUIRED", "country_validation"],
  ["MONEY_INPUT_INVALID", "money_input_invalid"], ["MONEY_INPUT_OVERFLOW", "money_input_overflow"],
  ["OMS_CUSTOMER_ID_INVALID", "customer_identity_invalid"], ["OMS_CUSTOMER_ID_MISSING", "customer_identity_missing"],
  ["OMS_CUSTOMER_ID_CONFLICT", "customer_identity_conflict"], ["OMS_ORDER_IDENTITY_UNAVAILABLE", "order_identity_unavailable"],
  ["SHOPIFY_LINE_VARIANT_ID_INVALID", "source_variant_invalid"], ["ORDER_LINE_IDENTITY_INVALID", "catalog_identity_invalid"],
  ["ORDER_LINE_CATALOG_EVIDENCE_INVALID", "catalog_evidence_invalid"], ["ORDER_LINE_IDENTITY_AMBIGUOUS", "catalog_identity_ambiguous"],
  ["ORDER_LINE_IDENTITY_CONFLICT", "catalog_identity_conflict"], ["ORDER_LINE_PRODUCT_IDENTITY_CONFLICT", "catalog_product_conflict"],
  ["ORDER_LINE_VARIANT_IDENTITY_CONFLICT", "catalog_variant_conflict"],
  ["ORDER_LINE_IDENTITY_CHANGE_REQUIRES_REVIEW", "catalog_identity_change_review"],
  ["ORDER_LINE_VARIANT_INACTIVE", "catalog_variant_inactive"], ["CHANNEL_QUANTITY_EVIDENCE_INVALID", "quantity_evidence_invalid"],
  ["ORDER_EDIT_HOLD_OWNER_INVALID", "edit_hold_owner_invalid"], ["ORDER_EDIT_RELEASE_OWNER_CHANGED", "edit_release_owner_changed"],
]);

export function shopifyUpdateFailure(stage: ShopifyUpdateFailureStage, error: unknown): string {
  // Drizzle can wrap PostgreSQL or domain errors. Inspect a bounded cause chain,
  // and never read query, params, message, detail, schema issues or stack.
  let current = error;
  let classification: FailureCode = "unknown";
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth++) {
    const code = "code" in current && typeof current.code === "string" ? current.code : null;
    const known = code === null ? undefined : knownClassifications.get(code);
    if (known) { classification = known; break; }
    if (current instanceof ZodError) { classification = "schema_validation"; break; }
    current = "cause" in current ? current.cause : null;
  }
  return `shopify_update:${stage}:${classification}`;
}

/** Accept only the finite diagnostic vocabulary from a failing internal loopback. */
export function shopifyRetryHttpFailure(
  topic: string, response: Pick<Response, "status" | "headers">,
): string {
  const fallback = `Local API returned ${response.status}`;
  if (topic !== "orders/updated" || response.status !== 500) return fallback;
  const value = response.headers?.get?.(SHOPIFY_UPDATE_FAILURE_HEADER);
  if (!value || value.length > 100) return fallback;
  const [prefix, stage, code, ...rest] = value.split(":");
  if (prefix !== "shopify_update" || rest.length > 0 ||
      !(stages as readonly string[]).includes(stage) ||
      !(codes as readonly string[]).includes(code)) return fallback;
  return `${fallback}; ${value}`;
}
