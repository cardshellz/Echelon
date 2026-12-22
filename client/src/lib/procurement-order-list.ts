import { poFinancialWorkflowStateSchema } from "@shared/procurement/po-financial-workflow";
import { purchasePipelineRowSchema, purchasePipelineStages } from "@shared/procurement/purchase-pipeline";

// Only known list filters and local focus targets cross document boundaries.
// Never store an arbitrary URL or form body in the journey.
export const ORDER_LIST_STAGES = [
  "draft", "placed", "sent", "acknowledged", "shipped", "in_transit", "arrived", "receiving", "received", "short_closed", "cancelled",
] as const;
export const MAX_FILTER_LENGTH = 200;
const FOCUS_TARGET = /^[a-zA-Z0-9_-]{1,100}$/;
export const ORDER_PAGE_SIZE = 50;
const MAX_EXPANDED_ORDER_DETAILS = 32;

function single(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] : null;
}

export function orderListFilters(search: string) {
  const params = new URLSearchParams(search);
  const scope = single(params, "scope");
  const query = single(params, "search");
  const physical = single(params, "physical");
  const offset = single(params, "offset");
  const pageStart = offset && /^[1-9]\d{0,9}$/.test(offset) ? Number(offset) : 0;
  return {
    scope: scope === "archived" || scope === "active" || scope === "draft" ? scope
      : !scope && single(params, "status") === "draft" ? "draft" : "all",
    search: query && query.length <= MAX_FILTER_LENGTH ? query : "",
    physical: ORDER_LIST_STAGES.find(value => value === physical) ?? null,
    financial: poFinancialWorkflowStateSchema.safeParse(single(params, "financial")).data ?? null,
    ...(pageStart && pageStart <= 2_147_483_647 && pageStart % ORDER_PAGE_SIZE === 0 ? { offset: pageStart } : {}),
  };
}

export function orderListSearch(filters: ReturnType<typeof orderListFilters>): string {
  const params = new URLSearchParams();
  if (filters.scope !== "all") params.set("scope", filters.scope);
  if (filters.search) params.set("search", filters.search);
  if (filters.physical) params.set("physical", filters.physical);
  if (filters.financial) params.set("financial", filters.financial);
  if (filters.offset) params.set("offset", String(filters.offset));
  return params.toString();
}

/** Carry only disclosure identifiers, never document data or an arbitrary return URL. */
export function orderDetails(params: URLSearchParams): string[] {
  const keys = single(params, "expanded")?.split(",") ?? [];
  return [...new Set(keys.filter(key => key === "balances" ||
    (/^[1-9]\d{0,9}$/.test(key) && Number(key) <= 2_147_483_647)))].slice(-MAX_EXPANDED_ORDER_DETAILS);
}

export function orderDetailSearch(search: string, key: string, open: boolean) {
  const params = new URLSearchParams(search);
  const keys = new Set(orderDetails(params));
  if (open) keys.add(key);
  else keys.delete(key);
  if (!keys.size) params.delete("expanded");
  else params.set("expanded", [...keys].slice(-MAX_EXPANDED_ORDER_DETAILS).join(","));
  return params.toString();
}

export function buyingDeskContext(search: string) {
  const params = new URLSearchParams(search);
  const from = single(params, "from");
  const page = single(params, "page");
  const stage = single(params, "stage");
  const arrival = purchasePipelineRowSchema.shape.arrivalBucket.safeParse(single(params, "arrival"));
  const query = single(params, "search");
  return {
    from: from === "pipeline" || from === "buying" ? from : null,
    horizon: single(params, "horizon") === "30" ? 30 as const : 90 as const,
    page: page && /^[1-9]\d{0,5}$/.test(page) ? Number(page) : 0,
    stage: purchasePipelineStages.find(value => value === stage) ?? "all" as const,
    bucket: arrival.success ? arrival.data : "all" as const,
    search: query && query.length <= MAX_FILTER_LENGTH ? query : "",
    focus: single(params, "focusOrder"),
  };
}

function orderOrigin(params: URLSearchParams): URLSearchParams {
  const desk = buyingDeskContext(params.toString());
  if (!desk.from) return new URLSearchParams(orderListSearch(orderListFilters(params.toString())));
  const context = new URLSearchParams({ from: desk.from });
  if (desk.from === "pipeline") {
    if (desk.horizon === 30) context.set("horizon", "30");
    if (desk.page) context.set("page", String(desk.page));
    if (desk.stage !== "all") context.set("stage", desk.stage);
    if (desk.bucket !== "all") context.set("arrival", desk.bucket);
    if (desk.search) context.set("search", desk.search);
  }
  return context;
}

export function orderOverviewContext(params: URLSearchParams): string {
  const context = orderOrigin(params);
  const focus = single(params, "focus");
  if (focus && FOCUS_TARGET.test(focus)) context.set("focus", focus);
  const expanded = orderDetails(params);
  if (expanded.length) context.set("expanded", expanded.join(","));
  return context.toString();
}

export function orderListReturnHref(id: number, search: string): string {
  const params = orderOrigin(new URLSearchParams(search));
  params.set("focusOrder", String(id));
  return `${params.has("from") ? "/purchasing" : "/purchase-orders"}?${params}`;
}

export function orderOverviewHref(id: number, search = ""): string {
  const query = orderOverviewContext(new URLSearchParams(search));
  return `/procurement/orders/${id}${query ? `?${query}` : ""}`;
}
