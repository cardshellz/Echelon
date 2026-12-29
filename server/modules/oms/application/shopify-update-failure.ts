/** A bounded diagnostic shared by the OMS order-update handler and its local retry worker.
 * Never transports an exception message, SQL, response body or request payload. */
export const SHOPIFY_UPDATE_FAILURE_HEADER = "x-echelon-order-update-failure";
const stages = [
  "inbox", "channel", "ingest", "edit_guard", "payment", "money",
  "order_header", "warehouse_header", "warehouse_address", "line_observation",
  "warehouse_reconciliation", "authority_gap", "event", "notification", "inbox_success",
] as const;
export type ShopifyUpdateFailureStage = typeof stages[number];
const codes = [
  "unknown", "db_timeout", "db_serialization", "db_deadlock", "db_constraint",
  "canonical_demand_reconciliation", "country_validation",
] as const;
type FailureCode = typeof codes[number];

export function shopifyUpdateFailure(stage: ShopifyUpdateFailureStage, error: unknown): string {
  // Drizzle can wrap a PostgreSQL driver error. Consider only known codes,
  // and never read its query, parameter, message, detail or stack properties.
  let current = error;
  let code: unknown = null;
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth++) {
    if ("code" in current && typeof current.code === "string") {
      code = current.code;
      break;
    }
    current = "cause" in current ? current.cause : null;
  }
  const classification: FailureCode = code === "57014" ? "db_timeout"
    : code === "40001" ? "db_serialization"
    : code === "40P01" ? "db_deadlock"
    : typeof code === "string" && ["23502", "23503", "23505", "23514"].includes(code) ? "db_constraint"
    : code === "CANONICAL_DEMAND_RECONCILIATION_FAILED" ? "canonical_demand_reconciliation"
    : (code === "ORDER_COUNTRY_INVALID" || code === "ORDER_COUNTRY_REQUIRED") ? "country_validation"
    : "unknown";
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
