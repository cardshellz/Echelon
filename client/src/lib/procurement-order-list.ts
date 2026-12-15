import { poFinancialWorkflowStateSchema } from "@shared/procurement/po-financial-workflow";

// Only known list filters and local focus targets cross document boundaries.
// Never store an arbitrary URL or form body in the journey.
export const ORDER_LIST_STAGES = [
  "draft", "sent", "acknowledged", "shipped", "in_transit", "arrived", "receiving", "received",
] as const;
const MAX_FILTER_LENGTH = 200;
const FOCUS_TARGET = /^[a-zA-Z0-9_-]{1,100}$/;

function single(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] : null;
}

export function orderListFilters(search: string) {
  const params = new URLSearchParams(search);
  const scope = single(params, "scope");
  const query = single(params, "search");
  const physical = single(params, "physical");
  return {
    scope: scope === "archived" || scope === "all" ? scope : "active",
    search: query && query.length <= MAX_FILTER_LENGTH ? query : "",
    physical: ORDER_LIST_STAGES.find(value => value === physical) ?? null,
    financial: poFinancialWorkflowStateSchema.safeParse(single(params, "financial")).data ?? null,
  };
}

export function orderListSearch(filters: ReturnType<typeof orderListFilters>): string {
  const params = new URLSearchParams();
  if (filters.scope !== "active") params.set("scope", filters.scope);
  if (filters.search) params.set("search", filters.search);
  if (filters.physical) params.set("physical", filters.physical);
  if (filters.financial) params.set("financial", filters.financial);
  return params.toString();
}

export function orderOverviewContext(params: URLSearchParams): string {
  const context = new URLSearchParams(orderListSearch(orderListFilters(params.toString())));
  const focus = single(params, "focus");
  if (focus && FOCUS_TARGET.test(focus)) context.set("focus", focus);
  return context.toString();
}

export function orderListReturnHref(id: number, search: string): string {
  const params = new URLSearchParams(orderListSearch(orderListFilters(search)));
  params.set("focusOrder", String(id));
  return `/purchase-orders?${params}`;
}

export function orderOverviewHref(id: number, search = ""): string {
  const query = orderOverviewContext(new URLSearchParams(search));
  return `/procurement/orders/${id}${query ? `?${query}` : ""}`;
}
