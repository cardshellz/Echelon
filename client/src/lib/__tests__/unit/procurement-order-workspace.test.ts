import { afterEach, describe, expect, it, vi } from "vitest";
import { procurementWorkspaceSchema, type ProcurementWorkspace } from "@shared/procurement/workspace";
import { reviewedApproval } from "@/features/procurement/approval-review";
import { loadOrderWorkspace, workspaceLink } from "@/features/procurement/order-workspace";
import { fullyInvoiced, paymentProgress, perPiece, receiptProgress, receiptRateDifference, receiptReview, receivingLabel } from "@/features/procurement/order-progress";
import { orderDetails, orderDetailSearch, orderListFilters, orderListReturnHref, orderOverviewHref } from "../../procurement-order-list";
import { parseProcurementRecord, procurementBackHref, procurementChildHref } from "../../procurement-navigation";

const path = "/procurement/orders/17";
const version = "8".repeat(64);
const response: ProcurementWorkspace = {
  version, approvalReview: null,
  order: {
    id: "17", poNumber: "PO-17", status: "draft", physicalStatus: "draft", financialStatus: "unbilled",
    vendorId: null, vendorName: null, currency: "USD", totalCents: Number.MAX_SAFE_INTEGER, lines: [],
  },
  balances: {
    orderedPieces: 0, receivedPieces: 0, openPieces: null, cancelledPieces: 0, assignedPieces: null, unassignedPieces: null,
    pendingPutawayPieces: 0, billedCents: 0, outstandingCents: null, paidCents: 0, creditedCents: 0, advanceCents: 0, unappliedAdvanceCents: 0,
  },
  costing: { status: "no_requests", pendingCount: 0 },
  exceptions: [],
  sources: { receipts: [], invoices: [], shipments: [], payments: [] },
  actions: [{ id: "edit", owner: "purchasing", label: "Edit order", href: "/purchase-orders/17/edit" }],
  primaryActionId: "edit",
};

function parts(href: string): [string, string] {
  const url = new URL(href, "https://example.invalid");
  return [url.pathname, url.search];
}

describe("order progress displays", () => {
  const cash = { ...response.balances, billedCents: 10000, paidCents: 7000, creditedCents: 1000, outstandingCents: 2000 };

  it("preserves fractional-cent receipt differences and distinguishes missing evidence from zero", () => {
    const row = { poUnitCostMills: 5000, actualUnitCostMills: 5023, varianceCents: 0 };
    expect(receiptRateDifference(row, "USD")).toBe("$0.00230");
    expect(receiptRateDifference({ poUnitCostMills: 5023, actualUnitCostCents: 50 }, "USD")).toBe("-$0.00230");
    expect(receiptRateDifference({ varianceCents: 0 }, "USD")).toBe("$0.00");
    expect(receiptRateDifference({}, "USD")).toBe("Not recorded");
    expect(receiptRateDifference({ poUnitCostCents: 0, actualUnitCostCents: Number.MAX_SAFE_INTEGER }, "USD")).toBe("Unavailable");
  });

  it("requires verified receipt coverage before dismissing an apparent unmatched quantity", () => {
    const held = { invoiceIds: ["3"], billedPieces: 20, unmatchedPieces: 12, billedCents: 10000,
      unitMills: 50000, differenceCents: 0, priceVariance: false };
    expect(receiptReview(held)).toBe(true);
    expect(receiptReview({ ...held, receiptState: "waiting" })).toBe(false);
    expect(receiptReview({ ...held, receiptState: "matched" })).toBe(false);
    expect(receiptReview({ ...held, receiptState: "review" })).toBe(true);
    expect(receiptReview(undefined)).toBe(false);
  });

  it("does not declare an order fully invoiced from equal dollar totals alone", () => {
    const line = { ...cash, id: "1", productName: "Box", sku: null, orderedPieces: 20 };
    const order = { ...response.order, totalCents: 10000, lines: [line] };
    const billing = { invoiceIds: ["3"], billedPieces: 20, unmatchedPieces: 12, billedCents: 10000,
      unitMills: 50000, differenceCents: 0, priceVariance: false };
    const row = { lineId: "1", billing, landed: null, orderCents: 10000, unitMills: 50000 };
    const view = { ...response, order, balances: cash };
    const lineCosts = { lines: [row], adjustmentCents: 0, landedIssue: null };
    expect(fullyInvoiced(view)).toBe(false);
    expect(fullyInvoiced({ ...view, lineCosts })).toBe(true);
    for (const changes of [{ billedPieces: 19 }, { priceVariance: true }]) {
      expect(fullyInvoiced({ ...view, lineCosts: { ...lineCosts,
        lines: [{ ...row, billing: { ...billing, ...changes } }] } })).toBe(false);
    }
    expect(receivingLabel(view)).toBeNull();
  });

  it("keeps credits distinct from paid cash and ignores unapplied advances in the ratio", () => {
    expect(paymentProgress({ ...cash, advanceCents: 7500, unappliedAdvanceCents: 500 })).toEqual({
      percent: 80, text: "80% paid or credited",
    });
    expect(paymentProgress({ ...cash, paidCents: null })).toBeNull();
    expect(paymentProgress({ ...cash, creditedCents: null })).toBeNull();
    expect(paymentProgress({ ...cash, outstandingCents: 1999 })).toBeNull();
    expect(paymentProgress({ ...cash, billedCents: 0 })).toBeNull();
  });

  it("never rounds an outstanding amount into completion", () => {
    const full = { ...cash, billedCents: Number.MAX_SAFE_INTEGER, creditedCents: 0 };
    expect(paymentProgress({ ...full, paidCents: Number.MAX_SAFE_INTEGER - 1, outstandingCents: 1 })?.text).toBe(">99% paid");
    expect(paymentProgress({ ...full, paidCents: 1, outstandingCents: Number.MAX_SAFE_INTEGER - 1 })?.text).toBe("<1% paid");
    expect(paymentProgress({ ...full, paidCents: Number.MAX_SAFE_INTEGER, outstandingCents: 0 })?.text).toBe("100% paid");
  });

  it("withholds misleading receipt percentages for unknown, cancelled, over-received and short-closed goods", () => {
    const balances = { ...response.balances, orderedPieces: 100, receivedPieces: 100, openPieces: 0 };
    const line = { ...balances, id: "1", productName: "Box", sku: null, orderedPieces: 50 };
    const order = { ...response.order, lines: [{ ...line, receivedPieces: 60 }, { ...line, id: "2", receivedPieces: 40 }] };
    expect(receiptProgress({ ...response, order, balances })).toBeNull();
    expect(receiptProgress({ ...response, balances: { ...balances, openPieces: 10 } })).toBeNull();
    expect(receiptProgress({ ...response, balances: { ...balances, cancelledPieces: 1 } })).toBeNull();
    expect(receiptProgress(response)).toBeNull();
  });

  it("uses the full extension per piece while retaining sub-cent prices and signs", () => {
    expect(perPiece(1338750, 25000, "USD")).toBe("$0.53550");
    expect(perPiece(1277000, 200000, "USD")).toBe("$0.06385");
    expect(perPiece(-1, 3, "USD")).toBe("-$0.00333");
    expect(perPiece(0, 1, "USD")).toBe("$0.00000");
    expect(perPiece(261900, 250000, "USD")).toBe("$0.01048");
    expect(perPiece(14400, 250000, "USD")).toBe("$0.00058");
    expect(perPiece(null, 1, "USD")).toBe("—");
    expect(perPiece(100, 0, "USD")).toBe("—");
  });
});

describe("order workspace read", () => {
  afterEach(() => vi.unstubAllGlobals());
  const signal = new AbortController().signal;
  const etag = '"' + version + '"';
  const read = (body: unknown, tag = etag) => {
    const request = vi.fn().mockResolvedValue(Response.json(body, { headers: { ETag: tag } }));
    vi.stubGlobal("fetch", request);
    return request;
  };

  it("uses only the versioned GET and keeps exact integer cents, null and zero distinct", async () => {
    const request = read(response);
    await expect(loadOrderWorkspace("17", signal)).resolves.toEqual(response);
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("/api/v1/procurement/orders/17", {
      headers: { Accept: "application/json", Prefer: 'include="order-progress"' }, redirect: "error", cache: "no-store", signal,
    });
  });

  it.each(["", "0", "01", "2.3", "17?", "2147483648", "17/../3"])("never requests malformed id %s", async id => {
    const request = read(response);
    await expect(loadOrderWorkspace(id, signal)).rejects.toMatchObject({ retryable: false });
    expect(request).not.toHaveBeenCalled();
    expect(parseProcurementRecord("/procurement/orders/" + id, "")).toBeNull();
  });

  it.each(["", "W/" + etag, version, '"other"'])("refuses unverified response version %s", async tag => {
    read(response, tag);
    await expect(loadOrderWorkspace("17", signal)).rejects.toMatchObject({ retryable: true });
  });

  it("refuses mismatched identity, owner, amount, destination or permissions", async () => {
    for (const patch of [
      { order: { ...response.order, id: "18" } },
      { order: { ...response.order, totalCents: Number.MAX_SAFE_INTEGER + 1 } },
      { balances: { ...response.balances, openPieces: -1 } },
      { actions: [{ ...response.actions[0], href: "/purchase-orders/99/edit" }] },
      { actions: [{ ...response.actions[0], owner: "inventory" }] },
      { actions: [], primaryActionId: "approve" },
      { sources: { ...response.sources, receipts: [{ id: "1", number: "R", status: "open", href: "https://other.invalid" }] } },
    ]) {
      read({ ...response, ...patch });
      await expect(loadOrderWorkspace("17", signal)).rejects.toMatchObject({ retryable: true });
    }
  });

  it.each([401, 403, 404, 503])("handles HTTP %i without displaying server response bodies", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Private internal details", { status })));
    await expect(loadOrderWorkspace("17", signal)).rejects.toMatchObject({
      retryable: status === 503, ownerReadAvailable: status === 503, message: expect.not.stringContaining("Private"),
    });
  });
});

describe("the owner grant matches the displayed terms", () => {
  const review = { expectedUpdatedAt: "2026-10-23T12:00:00.000Z", expectedTotalCents: 0, expectedLinesFingerprint: "a".repeat(64) };
  const line = { id: 3, sku: "SKU", productName: "Box", lineType: "product", orderQty: 12 };
  const detail = {
    id: 17, poNumber: "PO-17", vendorId: 5, vendor: { name: "Company" }, status: "draft", currency: "USD", totalCents: 0,
    updatedAt: review.expectedUpdatedAt, approvalLinesFingerprint: review.expectedLinesFingerprint, lines: [line],
  };
  const view: ProcurementWorkspace = {
    ...response, approvalReview: review, primaryActionId: "approve",
    actions: [{ id: "approve", owner: "purchasing", label: "Review approval", href: "/purchase-orders/17?tab=lifecycle" }],
    order: {
      ...response.order, vendorId: "5", vendorName: "Company", totalCents: 0,
      lines: [{ id: "3", productName: "Box", sku: "SKU", orderedPieces: 12, receivedPieces: 0, cancelledPieces: 0, assignedPieces: 0, openPieces: 12 }],
    },
  };

  it("retains the reviewed zero and original grant, including the server fingerprint", () => {
    expect(reviewedApproval(detail, view)).toEqual({ ...review, purchaseOrderId: 17, workspaceVersion: version });
  });

  it("does not approve changed supplier, amount, order, line or review evidence", () => {
    for (const patch of [
      { id: 18 }, { status: "pending_approval" }, { poNumber: "PO-X" }, { vendorId: 4 }, { vendor: { name: "Other" } },
      { currency: "CAD" }, { totalCents: 1 }, { updatedAt: "2026-10-23T12:01:00.000Z" }, { approvalLinesFingerprint: "b".repeat(64) },
      { lines: [] }, { lines: [line, line] }, { lines: [{ ...line, orderQty: 11 }] }, { lines: [{ ...line, id: 9 }] },
      { lines: [{ ...line, sku: "OTHER" }] }, { lines: [{ ...line, productName: "Other" }] },
    ]) expect(reviewedApproval({ ...detail, ...patch }, view)).toBeNull();
  });

  it("does not accept delegated command actions in the human browser", async () => {
    const delegated = { ...view, actions: [{ ...view.actions[0], method: "POST", href: "/api/v1/procurement/orders/17/approve" }] };
    expect(reviewedApproval(detail, procurementWorkspaceSchema.parse(delegated))).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(delegated, { headers: { ETag: '"' + version + '"' } })));
    try { await expect(loadOrderWorkspace("17", new AbortController().signal)).rejects.toThrow(/could not be verified/); }
    finally { vi.unstubAllGlobals(); }
  });
});

describe("order workspace journeys", () => {
  const filters = { scope: "all", search: "PO-17 & pack = 5", financial: "payment_due", physical: "sent" };
  const list = new URLSearchParams(filters).toString();

  it.each([
    "/purchase-orders/17/edit", "/purchase-orders/17?tab=lifecycle",
    "/shipments/42?tab=lines", "/receiving?open=31", "/receiving?tab=putaway", "/receiving?purchaseOrderId=17",
    "/ap-invoices/71?tab=lines", "/ap-payments?paymentId=8",
  ])("returns from %s to the selected control and original PO filters", destination => {
    const href = workspaceLink(path, list, destination, "action-review");
    const back = procurementBackHref(parts(href.destination)[1], "/purchase-orders");
    expect(parts(back)[0]).toBe(path);
    expect(new URLSearchParams(parts(back)[1]).get("focus")).toBe("action-review");
    expect(orderListFilters(parts(back)[1])).toEqual(filters);
    const listHref = orderListReturnHref(17, parts(back)[1]);
    expect(orderListFilters(parts(listHref)[1])).toEqual(filters);
    expect(new URLSearchParams(parts(listHref)[1]).get("focusOrder")).toBe("17");
  });

  it("returns to the original purchase tab without a circular back link", () => {
    const overview = procurementChildHref("/purchase-orders/17", "tab=history", path);
    const child = workspaceLink(...parts(overview), "/shipments/42?tab=lines", "shipments-42");
    const order = procurementBackHref(parts(child.destination)[1], "/shipments");
    const purchase = procurementBackHref(parts(order)[1], "/purchase-orders");
    expect(parts(order)[0]).toBe(path);
    expect(purchase).toBe("/purchase-orders/17?tab=history");
    expect(procurementBackHref(parts(purchase)[1], "/purchase-orders")).toBe("/purchase-orders");
  });

  it("retains the order page and expanded details without passing arbitrary costing parameters", () => {
    const search = orderDetailSearch(list + "&offset=50&expanded=20,20,9", "balances", true);
    const target = "/purchase-orders/17?tab=lifecycle&review=costing";
    const href = workspaceLink(path, search, target, "action-costing");
    expect(new URLSearchParams(parts(href.destination)[1]).get("review")).toBe("costing");
    const back = procurementBackHref(parts(href.destination)[1], "/purchase-orders");
    const params = new URLSearchParams(parts(back)[1]);
    expect(orderDetails(params)).toEqual(["20", "9", "balances"]);
    expect(orderListFilters(params.toString())).toEqual({ ...filters, offset: 50 });
    expect(orderDetails(new URLSearchParams(orderDetailSearch(params.toString(), "9", false)))).toEqual(["20", "balances"]);
    for (const invalid of [target + "&review=post", target.replace("17", "18")]) {
      const child = workspaceLink(path, "", invalid, "action-costing");
      expect(new URLSearchParams(parts(child.destination)[1]).has("review")).toBe(false);
    }
  });

  it("bounds list offsets and disclosure state copied across owner boundaries", () => {
    for (const offset of ["1", "-50", "2147483650", "50&offset=50"]) {
      expect(orderListFilters("offset=" + offset).offset).toBeUndefined();
    }
    expect(orderDetails(new URLSearchParams("expanded=1,a,2,0,20.0,-1,2,2147483648,balances"))).toEqual(["1", "2", "balances"]);
    expect(orderDetails(new URLSearchParams("expanded=1&expanded=2"))).toEqual([]);
    expect(orderDetails(new URLSearchParams("expanded=" + Array.from({ length: 100 }, (_, i) => i + 1).join(",")))).toHaveLength(32);
  });

  it("returns to the Buying Desk only from allowlisted pipeline filters", () => {
    const search = "from=pipeline&search=A%26B&horizon=30&arrival=unknown&stage=in_transit&page=2&redirect=evil";
    const order = orderOverviewHref(17, search);
    const child = workspaceLink(...parts(order), "/shipments/42?tab=lines", "shipments-42");
    const back = procurementBackHref(parts(child.destination)[1], "/shipments");
    const desk = orderListReturnHref(17, parts(back)[1]);
    expect(desk).toBe("/purchasing?from=pipeline&horizon=30&page=2&stage=in_transit&arrival=unknown&search=A%26B&focusOrder=17");
    expect(orderListReturnHref(17, "from=pipeline&from=bad")).toBe("/purchase-orders?focusOrder=17");
    expect(orderListFilters("status=draft").scope).toBe("draft");
  });

  it("discards arbitrary exit paths, corrupt filters and duplicate focus", () => {
    const params = "scope=unknown&returnTo=https://other.invalid&financial=no&physical=no&focus=a&focus=b";
    expect(orderOverviewHref(17, params)).toBe(path);
    expect(orderListReturnHref(17, params)).toBe("/purchase-orders?focusOrder=17");
    expect(() => workspaceLink(path, "", "//other.invalid/edit", "action-edit")).toThrow();
  });
});
