import { z } from "zod";
import { ChannelFulfillmentProviderError } from "../../domain/channel-fulfillment-provider.error";
import type { EbayShippingFulfillmentRequest, EbayShippingFulfillmentResponse } from "./ebay-types";

const text = z.string().trim().min(1).max(200);
const quantity = z.number().int().positive().max(2_147_483_647);
const lineSchema = z.object({ lineItemId: text, quantity });
const packageSchema = z.object({
  trackingNumber: text,
  shippingCarrierCode: text,
  shippedDate: z.string().trim().min(1).max(100).optional(),
  lineItems: z.array(lineSchema).min(1).max(500),
});
const providerPackageSchema = z.object({
  fulfillmentId: text,
  shipmentTrackingNumber: text,
  shippingCarrierCode: text,
  lineItems: z.array(lineSchema).min(1).max(500),
});
const collectionSchema = z.object({
  fulfillments: z.array(providerPackageSchema).max(100),
  total: z.number().int().nonnegative().optional(),
  next: z.string().nullish(),
});
const orderSchema = z.object({
  orderId: text,
  lineItems: z.array(lineSchema).min(1).max(500),
  cancelStatus: z.object({
    cancelState: z.literal("NONE_REQUESTED"),
    cancelRequests: z.array(z.unknown()).length(0),
  }),
});

type Package = z.infer<typeof packageSchema>;
type ProviderPackage = z.infer<typeof providerPackageSchema>;

export interface EbayTrackingReplacementBatch {
  readonly packages: readonly EbayShippingFulfillmentRequest[];
}

function fail(code: string, transient = false): never {
  throw new ChannelFulfillmentProviderError(
    code,
    "eBay package tracking replacement requires exact, unchanged line and quantity evidence",
    transient ? "transient" : "permanent",
  );
}

function lines(value: readonly z.infer<typeof lineSchema>[]): string {
  if (new Set(value.map((line) => line.lineItemId)).size !== value.length) {
    fail("EBAY_TRACKING_LINE_IDENTITY_AMBIGUOUS");
  }
  return JSON.stringify([...value].sort((a, b) => a.lineItemId.localeCompare(b.lineItemId)));
}

function totals(packages: readonly Package[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const pkg of packages) {
    lines(pkg.lineItems);
    for (const line of pkg.lineItems) {
      const value = (result.get(line.lineItemId) ?? 0) + line.quantity;
      if (!Number.isSafeInteger(value)) fail("EBAY_TRACKING_QUANTITY_INVALID");
      result.set(line.lineItemId, value);
    }
  }
  return result;
}

function asPackage(pkg: ProviderPackage): Package {
  return {
    trackingNumber: pkg.shipmentTrackingNumber,
    shippingCarrierCode: pkg.shippingCarrierCode,
    lineItems: pkg.lineItems,
  };
}

function normalizedIdentity(pkg: Package): Package {
  return {
    trackingNumber: pkg.trackingNumber,
    shippingCarrierCode: pkg.shippingCarrierCode,
    lineItems: pkg.lineItems,
  };
}

function signature(packages: readonly Package[]): string {
  return JSON.stringify(
    packages
      .map((pkg) => [pkg.trackingNumber, pkg.shippingCarrierCode, lines(pkg.lineItems)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

/**
 * Replace voided shipment tracking via eBay's Modernized REST Sell Fulfillment API
 * (`POST /sell/fulfillment/v1/order/{orderId}/shipping_fulfillment`), replacing the
 * deprecated Trading XML `GetOrders` + `CompleteSale` calls (decommissioned June 30, 2027).
 *
 * Pre-reads live order + fulfillment quantities, refuses partial-line rewrites or
 * cancellation requests, submits only unapplied replacement packages with REST `lineItemId`s,
 * and requires exact full-collection REST readback conservation before returning success.
 */
export async function replaceEbayPackageTracking(dependencies: {
  orderId: string;
  current: EbayShippingFulfillmentRequest;
  previousTrackingNumbers: readonly string[];
  batch: EbayTrackingReplacementBatch;
  read(path: string): Promise<unknown>;
  create?(): Promise<EbayShippingFulfillmentResponse>;
  submitFulfillment(fulfillment: {
    lineItems: Array<{ lineItemId: string; quantity: number }>;
    trackingNumber: string;
    shippingCarrierCode: string;
    shippedDate?: string;
  }): Promise<void>;
}): Promise<EbayShippingFulfillmentResponse> {
  const { orderId, current } = dependencies;
  text.parse(orderId);
  const parsed = z.array(packageSchema).min(1).max(100).safeParse(dependencies.batch.packages);
  if (!parsed.success) fail("EBAY_TRACKING_REPLACEMENT_INVALID");
  const targets = parsed.data;
  const oldTracking = z.array(text).min(1).max(500).parse(dependencies.previousTrackingNumbers);
  const targetTracking = new Set(targets.map((pkg) => pkg.trackingNumber));
  if (
    targetTracking.size !== targets.length ||
    oldTracking.some((value) => targetTracking.has(value))
  ) {
    fail("EBAY_TRACKING_REPLACEMENT_INVALID");
  }
  const currentParsed = packageSchema.safeParse(current);
  if (!currentParsed.success) fail("EBAY_TRACKING_REPLACEMENT_INVALID");
  const currentTarget = targets.find((pkg) => pkg.trackingNumber === currentParsed.data.trackingNumber);
  if (
    !currentTarget ||
    signature([normalizedIdentity(currentTarget)]) !==
      signature([normalizedIdentity(currentParsed.data)])
  ) {
    fail("EBAY_TRACKING_REPLACEMENT_INVALID");
  }

  const path = `/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}`;
  const read = async (): Promise<ProviderPackage[]> => {
    const result = collectionSchema.safeParse(await dependencies.read(`${path}/shipping_fulfillment`));
    if (!result.success) fail("EBAY_TRACKING_PACKAGE_QUANTITIES_UNPROVEN");
    const value = result.data;
    if (
      value.next ||
      (value.total !== undefined && value.total !== value.fulfillments.length) ||
      new Set(value.fulfillments.map((pkg) => pkg.shipmentTrackingNumber)).size !==
        value.fulfillments.length ||
      new Set(value.fulfillments.map((pkg) => pkg.fulfillmentId)).size !== value.fulfillments.length
    ) {
      fail("EBAY_TRACKING_READBACK_INVALID", true);
    }
    for (const pkg of value.fulfillments) lines(pkg.lineItems);
    return value.fulfillments;
  };

  const before = await read();
  const replaced = before.filter(
    (pkg) =>
      oldTracking.includes(pkg.shipmentTrackingNumber) ||
      targetTracking.has(pkg.shipmentTrackingNumber),
  );
  const retained = before.filter((pkg) => !replaced.includes(pkg));
  const replacedTotals = totals(replaced.map(asPackage));
  const targetTotals = totals(targets);

  if (!before.some((pkg) => oldTracking.includes(pkg.shipmentTrackingNumber)) && dependencies.create) {
    // The voided label may never have reached eBay. Admit unsent members one
    // at a time through normal fulfillment creation, only after proving that
    // all batch members plus unaffected packages fit the live order quantities.
    for (const existing of replaced) {
      const target = targets.find((pkg) => pkg.trackingNumber === existing.shipmentTrackingNumber);
      if (!target || signature([asPackage(existing)]) !== signature([normalizedIdentity(target)])) {
        fail("EBAY_TRACKING_PREDECESSOR_CONFLICT");
      }
    }
    const observed = orderSchema.safeParse(await dependencies.read(path));
    const wanted = totals([...retained.map(asPackage), ...targets]);
    if (
      !observed.success ||
      observed.data.orderId !== orderId ||
      [...wanted].some(([id, amount]) => {
        const matches = observed.data.lineItems.filter((line) => line.lineItemId === id);
        return matches.length !== 1 || amount > matches[0].quantity;
      })
    ) {
      fail("EBAY_TRACKING_PREDECESSOR_CONFLICT");
    }
    const existing = before.find((pkg) => pkg.shipmentTrackingNumber === current.trackingNumber);
    return existing ? { fulfillmentId: existing.fulfillmentId } : dependencies.create();
  }

  if (
    replacedTotals.size !== targetTotals.size ||
    [...targetTotals].some(([id, amount]) => replacedTotals.get(id) !== amount)
  ) {
    fail("EBAY_TRACKING_PREDECESSOR_CONFLICT");
  }

  const desired = [...retained.map(asPackage), ...targets.map(normalizedIdentity)];
  // A lost response is adopted only from exact provider quantities. No POST on
  // replay, including commands for other labels of this same atomic repack.
  if (signature(before.map(asPackage)) === signature(desired)) {
    return {
      fulfillmentId: before.find((pkg) => pkg.shipmentTrackingNumber === current.trackingNumber)!
        .fulfillmentId,
    };
  }

  const order = orderSchema.safeParse(await dependencies.read(path));
  if (!order.success || order.data.orderId !== orderId) fail("EBAY_TRACKING_ORDER_UNPROVEN");
  if (new Set(order.data.lineItems.map((line) => line.lineItemId)).size !== order.data.lineItems.length) {
    fail("EBAY_TRACKING_LINE_IDENTITY_AMBIGUOUS");
  }

  const desiredTotals = totals(desired);
  for (const [id] of targetTotals) {
    const matches = order.data.lineItems.filter((line) => line.lineItemId === id);
    if (matches.length !== 1 || desiredTotals.get(id) !== matches[0].quantity) {
      fail("EBAY_TRACKING_PARTIAL_LINE_UNSUPPORTED");
    }
  }

  // Re-verify fulfillments and order cancellation immediately before writing so
  // concurrent seller or cancellation updates cannot race admission.
  const orderRecheck = orderSchema.safeParse(await dependencies.read(path));
  if (!orderRecheck.success || JSON.stringify(orderRecheck.data) !== JSON.stringify(order.data)) {
    fail("EBAY_TRACKING_READBACK_CHANGED", true);
  }
  if (signature((await read()).map(asPackage)) !== signature(before.map(asPackage))) {
    fail("EBAY_TRACKING_READBACK_CHANGED", true);
  }

  const pendingTargets = targets.filter(
    (target) =>
      !before.some(
        (existing) => signature([asPackage(existing)]) === signature([normalizedIdentity(target)]),
      ),
  );
  for (const pkg of pendingTargets) {
    await dependencies.submitFulfillment({
      lineItems: pkg.lineItems.map((line) => ({
        lineItemId: line.lineItemId,
        quantity: line.quantity,
      })),
      trackingNumber: pkg.trackingNumber,
      shippingCarrierCode: pkg.shippingCarrierCode,
      ...(pkg.shippedDate ? { shippedDate: pkg.shippedDate } : {}),
    });
  }

  const after = await read();
  if (signature(after.map(asPackage)) !== signature(desired)) {
    fail("EBAY_TRACKING_AMENDMENT_UNVERIFIED", true);
  }
  return {
    fulfillmentId: after.find((pkg) => pkg.shipmentTrackingNumber === current.trackingNumber)!
      .fulfillmentId,
  };
}
