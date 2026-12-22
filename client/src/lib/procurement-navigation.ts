import { MAX_WORKSPACE_TRAIL, parsePurchaseWorkspaceSelection, parseWorkspaceRef, workspaceRefKey, type ProcurementWorkspaceRef } from "./purchase-workspace-selection";
import { orderOverviewContext } from "./procurement-order-list";
import { shipmentListSearch } from "./shipment-list-navigation";

/** Navigation metadata only: these references never authorize or reparent records. */
export type ProcurementRecordKind = "order" | "purchase" | "shipment" | "invoice" | "receipt" | "credit" | "supplier-return";

export interface ProcurementRecord {
  kind: ProcurementRecordKind;
  id: number;
  tab: string;
  relationship?: { po: number | "all" | null; line: number | null };
  label?: string;
  orderContext?: string;
  workspace?: { selected: ProcurementWorkspaceRef; trail: ProcurementWorkspaceRef[] };
}

// Opening an editor is navigation only; the amendment service still owns approval.
export const PO_EDITOR_QUERY_PARAM = "editPo";
export const INVOICE_CORRECTION_QUERY_PARAM = "correctLine";
export const INVOICE_COST_QUERY_PARAM = "costLine";
export const SHIPMENT_COST_REPAIR_QUERY_PARAM = "repairCostLinks";
export interface ProcurementChildNavigationOptions {
  currentLabel?: string;
  currentRelationship?: ProcurementRecord["relationship"];
  replaceCurrent?: boolean;
  editPo?: boolean;
  invoiceLineCorrectionId?: number;
  invoiceCostLineId?: number;
  shipmentCostRepairLineId?: number;
}

export interface ProcurementJourney {
  purchase: ProcurementRecord | null;
  trail: ProcurementRecord[];
  shipmentList?: string;
}

const TABS: Record<ProcurementRecordKind, readonly string[]> = {
  order: ["overview", "lines", "invoices", "shipments", "receipts", "costs", "exceptions", "history"],
  purchase: ["lines", "lifecycle", "receipts", "invoices", "payments", "shipments", "exceptions", "history"],
  shipment: ["lines", "receipts", "costs", "allocation", "invoices", "timeline", "tracking"],
  invoice: ["lines", "details", "attachments"],
  receipt: ["detail"],
  credit: ["details"],
  "supplier-return": ["details"],
};
// Bound copied URLs even when users follow cycles through shared documents.
const MAX_TRAIL_DEPTH = 12;
const MAX_SEARCH_LENGTH = 8192;
const LIST_PATHS = ["/purchase-orders", "/shipments", "/ap-invoices", "/ap-payments", "/receiving", "/supplier-credits", "/supplier-returns"];

function positiveId(value: string | null): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
}

function relationshipMetadata(params: URLSearchParams): Pick<ProcurementRecord, "relationship" | "label"> {
  const po = single(params, "poScope");
  const line = positiveId(single(params, "shipmentLine"));
  const poId = po === "all" ? "all" : positiveId(po);
  const label = single(params, "document");
  return { ...(poId !== null || line !== null ? { relationship: { po: poId, line } } : {}),
    ...(label && /^[A-Za-z0-9 #._/-]{1,80}$/.test(label) ? { label } : {}) };
}

export function parseProcurementRecord(path: string, search: string): ProcurementRecord | null {
  if (search.length > MAX_SEARCH_LENGTH) return null;
  const params = new URLSearchParams(search);
  const match = /^(\/procurement\/orders|\/purchase-orders|\/shipments|\/ap-invoices|\/supplier-credits|\/supplier-returns)\/([1-9]\d*)$/.exec(path);
  const kind: ProcurementRecordKind | null = path === "/receiving" ? "receipt"
    : match?.[1] === "/procurement/orders" ? "order"
    : match?.[1] === "/purchase-orders" ? "purchase"
    : match?.[1] === "/shipments" ? "shipment"
    : match?.[1] === "/ap-invoices" ? "invoice"
    : match?.[1] === "/supplier-credits" ? "credit"
    : match?.[1] === "/supplier-returns" ? "supplier-return" : null;
  const id = positiveId(kind === "receipt" ? single(params, "open") : match?.[2] ?? null);
  if (!kind || id === null || (kind === "order" && id > 2_147_483_647)) return null;
  const tab = single(params, "tab");
  const selectedTab = tab && TABS[kind].includes(tab) ? tab : TABS[kind][0];
  const workspace = parsePurchaseWorkspaceSelection(search);
  return {
    kind, id, tab: selectedTab, ...relationshipMetadata(params),
    ...(kind === "order" ? { orderContext: orderOverviewContext(params) } : {}),
    ...(kind === "purchase" && selectedTab === "lifecycle" && workspace.selected && !workspace.invalid
      ? { workspace: { selected: workspace.selected, trail: workspace.trail } } : {}),
  };
}

function encodeReference(record: ProcurementRecord): string {
  const base = `${record.kind}:${record.id}:${record.tab}`;
  const reference = record.workspace && record.kind === "purchase" && record.tab === "lifecycle"
    ? [base, workspaceRefKey(record.workspace.selected), ...record.workspace.trail.map(workspaceRefKey)].join("~") : base;
  const metadata = new URLSearchParams(record.kind === "order" ? record.orderContext : undefined);
  if (record.relationship?.po !== null && record.relationship?.po !== undefined) metadata.set("poScope", String(record.relationship.po));
  if (record.relationship?.line) metadata.set("shipmentLine", String(record.relationship.line));
  if (record.label) metadata.set("document", record.label);
  return metadata.size ? `${reference}!${metadata}` : reference;
}

function decodeReference(value: string | null): ProcurementRecord | null {
  if (!value) return null;
  const [reference, metadata, extra] = value.split("!");
  if (extra !== undefined) return null;
  const [base, ...workspaceParts] = reference.split("~");
  const parts = base.split(":");
  if (parts.length !== 3 || !Object.prototype.hasOwnProperty.call(TABS, parts[0])) return null;
  const kind = parts[0] as ProcurementRecordKind;
  const id = positiveId(parts[1]);
  if (id === null || !TABS[kind].includes(parts[2])) return null;
  const params = new URLSearchParams(metadata);
  const record: ProcurementRecord = { kind, id, tab: parts[2], ...relationshipMetadata(params) };
  if (kind === "order") {
    if (id > 2_147_483_647) return null;
    record.orderContext = orderOverviewContext(params);
  }
  if (workspaceParts.length === 0) return record;
  if (kind !== "purchase" || record.tab !== "lifecycle" || workspaceParts.length > MAX_WORKSPACE_TRAIL + 1) return null;
  const refs = workspaceParts.map(parseWorkspaceRef);
  if (refs.some((ref) => ref === null)) return null;
  record.workspace = { selected: refs[0]!, trail: refs.slice(1) as ProcurementWorkspaceRef[] };
  return record;
}

export function parseProcurementJourney(search: string): ProcurementJourney {
  if (search.length > MAX_SEARCH_LENGTH) return { purchase: null, trail: [] };
  const params = new URLSearchParams(search);
  const anchor = decodeReference(single(params, "purchase"));
  const values = params.getAll("via");
  const trail = values.map(decodeReference);
  return {
    purchase: anchor?.kind === "purchase" || anchor?.kind === "order" ? anchor : null,
    ...(single(params, "shipmentsReturn") ? { shipmentList: shipmentListSearch(single(params, "shipmentsReturn")!) } : {}),
    trail: values.length <= MAX_TRAIL_DEPTH && trail.every((record) => record !== null)
      ? trail as ProcurementRecord[] : [],
  };
}

export function procurementRecordHref(record: ProcurementRecord, journey?: ProcurementJourney): string {
  const params = new URLSearchParams(record.kind === "order" ? record.orderContext : undefined);
  const path = record.kind === "order" ? `/procurement/orders/${record.id}`
    : record.kind === "purchase" ? `/purchase-orders/${record.id}`
    : record.kind === "shipment" ? `/shipments/${record.id}`
    : record.kind === "invoice" ? `/ap-invoices/${record.id}`
    : record.kind === "credit" ? `/supplier-credits/${record.id}`
    : record.kind === "supplier-return" ? `/supplier-returns/${record.id}` : "/receiving";
  if (record.kind === "receipt") params.set("open", String(record.id));
  else if (record.kind !== "order" || record.tab !== "overview") params.set("tab", record.tab);
  if (record.relationship?.po !== null && record.relationship?.po !== undefined) params.set("poScope", String(record.relationship.po));
  if (record.relationship?.line) params.set("shipmentLine", String(record.relationship.line));
  if (record.label) params.set("document", record.label);
  if (record.kind === "purchase" && record.tab === "lifecycle" && record.workspace) {
    params.set("inspect", workspaceRefKey(record.workspace.selected));
    for (const ref of record.workspace.trail) params.append("inspectVia", workspaceRefKey(ref));
  }
  if (journey?.purchase) params.set("purchase", encodeReference(journey.purchase));
  if (journey?.shipmentList) params.set("shipmentsReturn", journey.shipmentList);
  for (const parent of journey?.trail ?? []) params.append("via", encodeReference(parent));
  return params.size ? `${path}?${params}` : path;
}

export function procurementRecordLabel(record: ProcurementRecord): string {
  if (record.label) return record.label;
  const label = { order: "order overview", purchase: "purchase", shipment: "shipment", invoice: "invoice", receipt: "receipt", credit: "supplier credit", "supplier-return": "supplier return" }[record.kind];
  return `${label} #${record.id}`;
}

// The overview anchors its own journey. Coming from a stand-alone purchase
// retains that purchase as the previous screen without making it its own exit.
function nextJourney(
  current: ProcurementRecord | null,
  journey: ProcurementJourney,
  options: { replaceCurrent?: boolean; toOverview?: boolean },
): ProcurementJourney {
  const newAnchor = current?.kind === "order" || (current?.kind === "purchase" && !options.toOverview);
  const purchase = journey.purchase ?? (newAnchor ? current : null);
  const overviewAtRoot = current?.kind === "order" && !journey.purchase && !journey.trail.length;
  const append = current && !options.replaceCurrent && !overviewAtRoot;
  const trail = append ? [...journey.trail, current].slice(-MAX_TRAIL_DEPTH) : journey.trail;
  return { ...journey, purchase, trail };
}

export function procurementChildHref(
  path: string,
  search: string,
  destination: string,
  options: ProcurementChildNavigationOptions = {},
): string {
  const separator = destination.indexOf("?");
  const target = parseProcurementRecord(separator < 0 ? destination : destination.slice(0, separator), separator < 0 ? "" : destination.slice(separator + 1));
  // Callers provide known internal document routes, never arbitrary return URLs.
  if (!target) throw new Error("Invalid procurement document destination");
  const current = parseProcurementRecord(path, search);
  if (current && options.currentLabel) {
    const metadata = new URLSearchParams({ document: options.currentLabel });
    current.label = relationshipMetadata(metadata).label;
  }
  if (current && options.currentRelationship) {
    const { po, line } = options.currentRelationship;
    const metadata = new URLSearchParams({ ...(po !== null ? { poScope: String(po) } : {}), ...(line !== null ? { shipmentLine: String(line) } : {}) });
    current.relationship = relationshipMetadata(metadata).relationship;
  }
  const journey = nextJourney(current, parseProcurementJourney(search), {
    replaceCurrent: options.replaceCurrent, toOverview: target.kind === "order",
  });
  const href = procurementRecordHref(target, {
    ...journey, shipmentList: path === "/shipments" ? shipmentListSearch(search) : journey.shipmentList,
  });
  if (options.shipmentCostRepairLineId !== undefined) {
    const lineId = options.shipmentCostRepairLineId;
    if (target.kind !== "shipment" || options.editPo || options.invoiceCostLineId !== undefined || options.invoiceLineCorrectionId !== undefined
      || !Number.isSafeInteger(lineId) || lineId <= 0 || lineId > 2_147_483_647) throw new Error("Cost-link repair requires a valid shipment line destination");
    return `${href}&${SHIPMENT_COST_REPAIR_QUERY_PARAM}=${lineId}`;
  }
  if (options.invoiceCostLineId !== undefined) {
    const lineId = options.invoiceCostLineId;
    if (target.kind !== "invoice" || options.editPo || options.invoiceLineCorrectionId !== undefined
      || !Number.isSafeInteger(lineId) || lineId <= 0 || lineId > 2_147_483_647) throw new Error("Cost review requires a valid invoice line destination");
    return `${href}&${INVOICE_COST_QUERY_PARAM}=${lineId}`;
  }
  if (options.editPo) {
    if (target.kind !== "purchase" || options.invoiceLineCorrectionId !== undefined) throw new Error("The PO editor requires a purchase order destination");
    return `${href}&${PO_EDITOR_QUERY_PARAM}=1`;
  }
  if (options.invoiceLineCorrectionId !== undefined) {
    const lineId = options.invoiceLineCorrectionId;
    if (target.kind !== "invoice" || !Number.isSafeInteger(lineId) || lineId <= 0 || lineId > 2_147_483_647) throw new Error("Invoice correction requires a valid invoice line destination");
    return `${href}&${INVOICE_CORRECTION_QUERY_PARAM}=${lineId}`;
  }
  return href;
}

/** Preserve the same document trail when entering a supported work list. */
export function procurementListChildHref(path: string, search: string, destination: string): string {
  const separator = destination.indexOf("?");
  const listPath = separator < 0 ? destination : destination.slice(0, separator);
  const editor = /^\/purchase-orders\/([1-9]\d*)\/edit$/.exec(listPath);
  if (!LIST_PATHS.includes(listPath) && !(editor && positiveId(editor[1]))) {
    throw new Error("Invalid procurement list destination");
  }
  const params = new URLSearchParams(separator < 0 ? "" : destination.slice(separator + 1));
  const journey = nextJourney(parseProcurementRecord(path, search), parseProcurementJourney(search), {});
  params.delete("purchase"); params.delete("via");
  if (journey.purchase) params.set("purchase", encodeReference(journey.purchase));
  if (journey.shipmentList) params.set("shipmentsReturn", journey.shipmentList);
  for (const record of journey.trail) params.append("via", encodeReference(record));
  return `${listPath}${params.size ? `?${params}` : ""}`;
}

export function procurementBackHref(search: string, fallback: string): string {
  const journey = parseProcurementJourney(search);
  const parent = journey.trail.at(-1);
  if (parent) return procurementRecordHref(parent, {
    ...journey, trail: journey.trail.slice(0, -1),
    purchase: parent.kind === "order" ? null : journey.purchase,
  });
  if (journey.shipmentList) return `/shipments?${journey.shipmentList}`;
  if (journey.purchase) return procurementRecordHref(journey.purchase);
  if (LIST_PATHS.includes(fallback)) return fallback;
  const separator = fallback.indexOf("?");
  const record = parseProcurementRecord(separator < 0 ? fallback : fallback.slice(0, separator), separator < 0 ? "" : fallback.slice(separator + 1));
  return record ? procurementRecordHref(record) : "/purchase-orders";
}

export function procurementTabHref(path: string, search: string, tab: string): string | null {
  const current = parseProcurementRecord(path, search);
  if (!current || !TABS[current.kind].includes(tab)) return null;
  const params = new URLSearchParams(search);
  if (current.kind === "order") {
    params.delete("focus");
    params.delete("review");
  }
  params.set("tab", tab);
  return `${path}?${params.toString()}`;
}
