import { relationshipSnapshotSchema } from "../../shared/procurement/document-relationships";
import { poQuantityAmendmentContextSchema } from "../../shared/procurement/po-quantity-amendment";
import { poFinancialWorkflowSchema } from "../../shared/procurement/po-financial-workflow";
import { poShipmentCostsSchema } from "../../shared/procurement/po-shipment-costs";
import { procurementWorkspaceSchema, type ProcurementWorkspace, type WorkspaceLineCosts } from "../../shared/procurement/workspace";

// The JIN OU screenshot supplies the document numbers, supplier, product labels,
// invoice quantities, order and invoice totals, amount paid and zero receipts.
// IDs, missing SKUs, matching order quantities by line, prices, packaging and
// payment reference are synthetic. Example deliveries and credits are separate.
const products = [
  // SKU, product, pieces, product price (1/10,000 USD), packaging (cents)
  ["TICKET-37", '3"x7" Toploader Ticket/Currency - Premium UV Shield - Blue Hint', 12500, 1664, 8000],
  ["TOP-57", '5"x7" Toploader - Blue Hint', 10000, 1400, 5000],
  ["TOP-810", '8"x10" Toploader - Blue Hint', 25000, 3100, 32290],
  ["MAG-260", "Magnetic Holder 260PT", 2000, 8900, 6000],
  ["EG-VINTAGE", "Easy Glide Soft Sleeves Vintage", 125000, 54, 4000],
  ["GLV-SGC", "Glove-Fit Sleeve Graded SGC - MODERN SLABS", 125000, 99, 9000],
  ["SHLZ-TOP-55PT-BLU", "55PT 3x4 Premium Toploader - UV Shield - Blue Hint", 70400, 760, 61600],
  ["SHLZ-TOP-55PT-CLR", "55PT 3x4 Premium Toploader - UV Shield - Clear", 70400, 760, 61600],
  ["TEAM-BAG", "Sleeves Team Bag", 125000, 160, 15000],
  ["TOP-23", '2"x3" Tobacco/Mini Toploader - Blue UV Hint', 10000, 315, 1500],
  ["SHLZ-TOP-75PT-BLU", null, 28800, 890, 28560],
  ["SHLZ-TOP-75PT-CLR", null, 28800, 890, 28560],
] as const;

export type JinOuStage = "before" | "partial" | "short" | "credit";
const invoiceNumber = "INV-20261108-001";
const poNumber = "PO-20261108-001";
const paidCents = 1070274;
const version = "d".repeat(64);

export function makeLines(stage: JinOuStage) {
  return products.map(([sku, productName, orderQty, unitCostMills, packagingCostCents], index) => {
    const delivered = (stage === "partial" || stage === "short") && sku !== "SHLZ-TOP-75PT-CLR";
    const receivedQty = delivered ? orderQty : 0;
    const totalProductCostCents = Number(BigInt(orderQty) * BigInt(unitCostMills) / BigInt(100));
    const lineTotalCents = totalProductCostCents + packagingCostCents;
    return {
      id: index + 1, lineNumber: index + 1, productId: 200 + index, lineType: "product", sku, productName,
      orderQty, receivedQty, unitCostMills, packagingCostCents, totalProductCostCents, discountCents: 0, taxCents: 0,
      lineTotalCents, status: delivered ? "received" : stage === "short" ? "closed" : "open",
    };
  });
}

// The illustrative first shipment allocates $0.001 per delivered piece.
function inboundCharge(pieces: number) {
  if (pieces % 10 !== 0) throw new Error("Synthetic freight must allocate to whole cents");
  return Number(BigInt(pieces) / BigInt(10));
}

function lineCost(line: ReturnType<typeof makeLines>[number]): WorkspaceLineCosts["lines"][number] {
  const { id, lineTotalCents, unitCostMills, orderQty, receivedQty, totalProductCostCents, packagingCostCents } = line;
  const inboundCents = receivedQty ? inboundCharge(receivedQty) : null;
  const landedCents = inboundCents === null ? null : lineTotalCents + inboundCents;
  return {
    lineId: String(id), orderCents: lineTotalCents, unitMills: unitCostMills,
    billing: {
      invoiceIds: ["71"], billedPieces: orderQty, unmatchedPieces: orderQty - receivedQty, billedCents: lineTotalCents,
      unitMills: unitCostMills, differenceCents: 0, priceVariance: false,
      receiptState: receivedQty ? "matched" : line.status === "closed" ? "review" : "waiting",
    },
    landed: landedCents === null ? null : { totalCents: landedCents, pieces: orderQty },
    components: { source: "invoice", status: landedCents === null ? "shipping_pending" : "estimate",
      pieces: orderQty, productCents: totalProductCostCents, packagingCents: packagingCostCents, adjustmentCents: 0,
      inboundCents, landedCents },
  };
}

export function jinOuOrderStatus(stage: JinOuStage) {
  const lines = makeLines(stage);
  const received = lines.filter(line => line.receivedQty > 0);
  const orderedPieces = lines.reduce((sum, line) => sum + line.orderQty, 0);
  const receivedPieces = received.reduce((sum, line) => sum + line.receivedQty, 0);
  const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  if (orderedPieces !== 632900 || totalCents !== 3567580) throw new Error("JIN OU fixture no longer reconciles");
  const closed = stage === "short";
  const openPieces = closed ? 0 : orderedPieces - receivedPieces;
  const creditedCents = stage === "credit" ? 5000 : 0;
  const outstandingCents = totalCents - paidCents - creditedCents;
  const invoice = { id: 71, invoiceNumber, status: "partially_paid", currency: "USD", invoicedAmountCents: totalCents,
    paidAmountCents: paidCents, creditedAmountCents: creditedCents, balanceCents: outstandingCents };
  const payment = { allocationId: 5, paymentNumber: "TEST-PAY-5", invoiceNumber, appliedAmountCents: paidCents,
    paymentDate: "2026-11-08", paymentMethod: "wire" };
  const financialWorkflow = poFinancialWorkflowSchema.parse({
    purchaseOrderId: 17, state: "payment_due",
    evidence: { purchaseOrderId: 17, currency: "USD", state: "complete", invoiceCount: 1, reviewReasons: [],
      invoicedAmountCents: totalCents, paidAmountCents: paidCents, creditedAmountCents: creditedCents,
      settledAmountCents: paidCents + creditedCents, outstandingAmountCents: outstandingCents },
  });
  const summary: ProcurementWorkspace = {
    version, approvalReview: null, exceptions: [],
    order: { id: "17", vendorId: "2", vendorName: "JIN OU HP CO LTD", poNumber, totalCents, currency: "USD",
      status: closed ? "closed" : receivedPieces ? "partially_received" : "approved",
      physicalStatus: closed ? "short_closed" : receivedPieces ? "receiving" : "draft",
      financialStatus: financialWorkflow.state,
      lines: lines.map(line => ({ id: String(line.id), sku: line.sku, productName: line.productName,
        orderedPieces: line.orderQty, receivedPieces: line.receivedQty, openPieces: closed ? 0 : line.orderQty - line.receivedQty,
        assignedPieces: 0, cancelledPieces: 0 })),
    },
    balances: { orderedPieces, receivedPieces, openPieces, assignedPieces: 0, cancelledPieces: 0, unassignedPieces: openPieces,
      pendingPutawayPieces: 0, billedCents: totalCents, paidCents, creditedCents, outstandingCents,
      advanceCents: 0, unappliedAdvanceCents: 0 },
    sources: {
      invoices: [{ id: "71", number: invoiceNumber, status: invoice.status, href: "/ap-invoices/71?tab=lines" }],
      payments: [{ id: "5", number: payment.paymentNumber, status: "completed", href: "/ap-payments?paymentId=5" }],
      shipments: receivedPieces ? [{ id: "42", number: "TEST-SHIP-42", status: "closed", href: "/shipments/42?tab=lines" }] : [],
      receipts: receivedPieces ? [{ id: "31", number: "TEST-RCV-31", status: "closed", href: "/receiving?open=31" }] : [],
    },
    costing: { status: "no_requests", pendingCount: 0 },
    // Preserve the actual closure gates. A held quantity still prevents financial close.
    completion: { state: "review_required", label: "Needs review",
      financial: { state: "review_required", label: "Check bills", detail: "Settle the supplier invoice.", actionId: "invoices" },
      physical: closed
        ? { state: "complete", label: "Closed short", detail: "All pieces are accounted for.", actionId: null }
        : { state: "open", label: "Awaiting goods", detail: "Receive the outstanding pieces or review a short delivery.", actionId: null },
      costing: { state: "open", label: "Provisional", detail: "Review and approve final costs.", actionId: "costing" } },
    lineCosts: {
      lines: lines.map(lineCost), adjustmentCents: 0, landedIssue: null, awaitingReceipts: !closed,
      billingReview: closed ? { code: "AP_UNMATCHED_INVOICE", message: "Reconcile unmatched invoice quantities or held amounts." } : null,
    },
    primaryActionId: receivedPieces ? "invoices" : "dispatch",
    actions: [
      receivedPieces ? { id: "review", owner: "purchasing", label: "Open purchase order", href: "/purchase-orders/17?tab=lifecycle" }
        : { id: "dispatch", owner: "purchasing", label: "PO sending options", href: "/purchase-orders/17?tab=lifecycle" },
      { id: "invoices", owner: "ap", label: "Review bills", href: "/purchase-orders/17?tab=invoices" },
      { id: "payments", owner: "ap", label: "Payments", href: "/purchase-orders/17?tab=payments" },
      { id: "shipments", owner: "shipping", label: "Shipments and costs", href: "/purchase-orders/17?tab=shipments" },
      { id: "costing", owner: "costing", label: "Review final costs", href: "/purchase-orders/17?tab=lifecycle&review=costing" },
      { id: "history", owner: "purchasing", label: "Order history", href: "/purchase-orders/17?tab=history" },
    ],
  };
  const freightCents = inboundCharge(receivedPieces);
  const relationships = relationshipSnapshotSchema.parse({
    root: { kind: "purchase", id: 17 }, purchases: [{ id: 17, number: poNumber }],
    purchaseLines: lines.map(line => ({ id: line.id, purchaseId: 17, lineNumber: line.lineNumber, sku: line.sku,
      product: line.productName, orderedPieces: line.orderQty, receivedPieces: line.receivedQty, cancelledPieces: 0 })),
    shipments: receivedPieces ? [{ id: 42, number: "TEST-SHIP-42", status: "closed" }] : [],
    shipmentLines: received.map(line => ({ id: line.id, shipmentId: 42, purchaseId: 17, purchaseLineId: line.id,
      sku: line.sku, product: line.productName, shippedPieces: line.receivedQty })),
    receipts: receivedPieces ? [{ id: 31, number: "TEST-RCV-31", status: "closed", purchaseId: 17, shipmentId: 42 }] : [],
    receiptLines: received.map(line => ({ id: line.id, receiptId: 31, purchaseLineId: line.id, shipmentLineId: line.id,
      sku: line.sku, receivedUnits: line.receivedQty, reversedUnits: 0, piecesPerUnit: 1 })),
    charges: receivedPieces ? [{ id: 501, shipmentId: 42, currency: "USD", cents: freightCents }] : [],
    allocations: received.map(line => ({ costId: 501, shipmentLineId: line.id, currency: "USD", cents: inboundCharge(line.receivedQty) })),
    costIssues: [],
  });
  const combinedCostCents = totalCents + freightCents;
  const shipmentCosts = poShipmentCostsSchema.parse({
    summary: {
      currency: "USD", shipmentCount: relationships.shipments.length, chargeCount: relationships.charges.length,
      freightCents, dutyCents: 0, otherCents: 0, totalCents: freightCents, poAmountCents: totalCents, combinedCostCents,
      estimatedCents: freightCents, unallocatedChargeCount: 0, unsupportedCurrencyCount: 0,
      appliedLines: 0, reviewLines: 0, pendingLines: received.length, inventoryCosting: received.length ? "pending" : "no_costs",
    },
    supplier: { freightCents: 0, dutyCents: 0 },
    totals: { freightCents, dutyCents: 0, combinedCostCents },
    lines: received.map(line => ({
      lineId: line.id, purchaseOrderLineId: line.id, shipmentId: 42, shipmentNumber: "TEST-SHIP-42", shipmentStatus: "closed",
      sku: line.sku, allocatedCents: inboundCharge(line.receivedQty), status: "pending", applicationId: null, recordedAt: null, issues: [],
    })),
  });
  const editor = poQuantityAmendmentContextSchema.parse({
    purchaseOrderId: 17, currency: "USD", sourceVersion: version, vendorId: 2, totalCents,
    canApprove: true, blockedReason: null,
    lines: lines.map(line => ({ ...line, name: line.productName ?? line.sku, invoicedQty: line.orderQty, blockedReason: null,
      pricing: { basis: "per_piece", quantityPieces: line.orderQty, unitCostMills: line.unitCostMills },
      componentTotalCents: line.lineTotalCents, removalBlockedReason: "An invoice references this line.",
      productChangeBlockedReason: "An invoice references this line." })),
  });
  const order = { ...summary.order, id: 17, vendorId: 2, vendor: { id: 2, name: summary.order.vendorName },
    source: "manual", subtotalCents: totalCents, updatedAt: "2026-11-08T12:00:00.000Z", lines, financialWorkflow };
  return { view: procurementWorkspaceSchema.parse(summary), order, editor, invoice, payment, relationships, shipmentCosts };
}
