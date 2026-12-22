import type {
  OrderEditConnection,
  OrderEditOperation,
  OrderEditQuoteInput,
  OrderEditSettingsInput,
  OrderEditStatus,
} from "@shared/order-edits/order-edit.contract";
import type {
  OrderEditQuote,
  OrderEditRefundIntent,
  OrderEditSnapshot,
} from "./order-edit-provider";

export interface OrderEditOrderReference {
  omsOrderId: number;
  channelId: number;
  connectionId: number;
  externalOrderId: string;
  externalCustomerId: string | null;
  orderNumber: string;
  customerName: string;
  customerEmail: string | null;
  activeOperationId: string | null;
}
export interface OrderEditRecord {
  kind?: "cancel_order";
  cancellation?: import("zod").infer<typeof import("@shared/customer-account/order-cancellation").orderCancellationDocumentSchema>;
  id: string;
  omsOrderId: number;
  connectionId: number;
  requestKey: string;
  requestHash: string;
  actorId: string;
  status: OrderEditStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  input: OrderEditQuoteInput;
  baseline: OrderEditSnapshot;
  quote: OrderEditQuote | null;
  paymentWindowMinutes: number;
  quoteDeadline: string;
  paymentDeadline: string | null;
  commitKey: string | null;
  commitStartedAt: string | null;
  refundIntent: OrderEditRefundIntent | null;
  refundStartedAt: string | null;
  lastSnapshot: OrderEditSnapshot | null;
  recoveryStartedAt: string | null;
  error: OrderEditOperation["error"];
}
export interface OrderEditReleaseProof {
  wmsOrderIds: number[];
  shipmentIds: number[];
  contentFingerprint: string;
  ownership?: "owned" | "none";
  allocationRequired?: boolean;
  fulfilledCancellation?: boolean;
  cancelledOrder?: boolean;
  /** Exact shipments and provider identities observed cancelled by the shipping owner. */
  verifiedCancellationShipments?: Array<{ shipmentId: number; providerOrderId: number }>;
  /** No Shopify financial command was sent; only this operation's hold is removed. */
  unsubmitted?: boolean;
}
/** One-use evidence for a held edit. This cannot authorize a hold release. */
export interface OrderEditShipmentReviewProof {
  fingerprint: string;
  reviewedShipments: Array<{
    shipmentId: number;
    providerOrderId: number;
    retryId: number;
  }>;
}
export interface OrderEditStore {
  connections(): Promise<OrderEditConnection[]>;
  settings(connectionId: number): Promise<OrderEditConnection>;
  saveSettings(
    connectionId: number,
    input: OrderEditSettingsInput,
    actorId: string,
    now: Date,
  ): Promise<OrderEditConnection>;
  findOrders(
    connectionId: number,
    search: string,
  ): Promise<OrderEditOrderReference[]>;
  orderReference(
    connectionId: number,
    omsOrderId: number,
  ): Promise<OrderEditOrderReference>;
  withOrderLock<T>(omsOrderId: number, work: () => Promise<T>): Promise<T>;
  findByRequestKey(key: string): Promise<OrderEditRecord | null>;
  get(id: string): Promise<OrderEditRecord>;
  create(record: OrderEditRecord): Promise<void>;
  save(
    record: OrderEditRecord,
    previousVersion: number,
    actorId: string | null,
    action: string,
    releaseProof?: OrderEditReleaseProof,
    shipmentReview?: OrderEditShipmentReviewProof,
  ): Promise<void>;
  pending(limit: number, now: Date): Promise<string[]>;
}
export interface OrderEditWarehouse {
  verifyShipmentReview?(record: OrderEditRecord): Promise<OrderEditShipmentReviewProof | null>;
  inspect(
    omsOrderId: number,
    operationId?: string,
  ): Promise<{ editable: boolean; reasons: string[]; cancellationReasons?: string[]; wmsOrderIds: number[]; fulfillment?: import("@shared/customer-account/order-fulfillment").CustomerOrderFulfillment }>;
  acquire(omsOrderId: number, operationId: string): Promise<void>;
  assertHeld(omsOrderId: number, operationId: string, settledRefund?: OrderEditSnapshot): Promise<void>;
  releaseUnsubmitted(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof>;
  reconcileAndRelease(
    omsOrderId: number,
    operationId: string,
    snapshot: OrderEditSnapshot,
  ): Promise<OrderEditReleaseProof>;
  releaseUnchanged(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof>;
  releaseFulfilledUnsubmitted(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof>;
  cancellationReleaseProof?(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof>;
}
