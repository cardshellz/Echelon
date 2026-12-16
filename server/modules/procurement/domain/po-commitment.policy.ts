import type { PoCommitment } from "../infrastructure/po-commitment-history.repository";

type Fulfillment = {
  receivedQty: number | null;
  damagedQty: number | null;
  returnedQty: number | null;
  status: string | null;
};

export function hasFulfilledLine(lines: readonly Fulfillment[]) {
  return lines.some(line => (line.receivedQty ?? 0) !== 0 || (line.damagedQty ?? 0) !== 0
    || (line.returnedQty ?? 0) !== 0 || line.status === "received" || line.status === "partially_received");
}

export function cancellationBlock(lines: readonly Fulfillment[], evidence: readonly PoCommitment[]) {
  if (hasFulfilledLine(lines) || evidence.some(row => row.source === "posting" && row.quantity !== 0)) {
    return { code: "PO_CANCEL_FULFILLED", message: "This order has posted receipts. Use Close Short for the remaining quantity." };
  }
  const shipment = evidence.find(row => row.source === "shipment" && row.status !== "cancelled" && row.status !== "closed");
  if (shipment) return { code: "PO_CANCEL_SHIPMENT_PENDING", documentId: shipment.id, message: "Resolve the inbound shipment before cancelling this order." };
  const bill = evidence.find(row => row.source === "invoice" && row.status !== "voided");
  if (bill) return { code: "PO_CANCEL_INVOICE_PENDING", documentId: bill.id, message: "Resolve the supplier invoice in AP before cancelling this order." };
  const payment = evidence.find(row => row.source === "payment" && row.status !== "voided");
  if (payment) return { code: "PO_CANCEL_PAYMENT_PENDING", documentId: payment.id, message: "Resolve the payment or advance in AP before cancelling this order." };
  return null;
}
