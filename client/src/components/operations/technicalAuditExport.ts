/** Export the read state, not just the payload: null is never proof of absence. */
export class AuditReadError extends Error {
  constructor(readonly status: number) { super(status === 401 || status === 403 ? "Access denied" : "Evidence unavailable"); }
}

type AuditQuery<T> = { data: T | undefined; dataUpdatedAt: number; isFetching: boolean; isError: boolean; error: unknown };
type AuditLaneState = "not_requested" | "not_authorized" | "loading" | "not_found" | "unavailable" | "observed";
export function auditLane<T>(query: AuditQuery<T>, requested: boolean, authorized: boolean) {
  const denied = query.error instanceof AuditReadError && [401,403].includes(query.error.status);
  const status: AuditLaneState = !requested ? "not_requested" : !authorized || denied ? "not_authorized" :
    query.isFetching ? "loading" : query.isError ? (query.error instanceof AuditReadError && query.error.status===404 ? "not_found" : "unavailable") : query.data === undefined ? "loading" : "observed";
  return {
    status,
    // This is client response receipt time, not the business event time.
    lastSuccessfulReadAt: status !== "not_authorized" && status !== "not_requested" && query.dataUpdatedAt ? new Date(query.dataUpdatedAt).toISOString() : null,
    // A failed/refetching/denied lane must not export cached data as current evidence.
    data: status === "observed" ? query.data! : null,
  };
}
