import { afterEach, describe, expect, it, vi } from "vitest";
import { EbayApiClient } from "../../adapters/ebay/ebay-api.client";
import { replaceEbayPackageTracking } from "../../adapters/ebay/ebay-package-tracking-replacement";

afterEach(() => vi.unstubAllEnvs());

const pkg = (trackingNumber: string, quantity: number, lineItemId = "line-A") => ({
  trackingNumber,
  shippingCarrierCode: "UPS",
  shippedDate: "2026-09-17T12:00:00Z",
  lineItems: [{ lineItemId, quantity }],
});
const remote = (value: ReturnType<typeof pkg>) => ({
  fulfillmentId: `id-${value.trackingNumber}`,
  shipmentTrackingNumber: value.trackingNumber,
  shippingCarrierCode: value.shippingCarrierCode,
  lineItems: value.lineItems,
});

function fixture(shape: "split" | "merge" | "sibling" = "split") {
  const before =
    shape === "merge"
      ? [pkg("OLD-A", 1), pkg("OLD-B", 1)]
      : [pkg("OLD-A", shape === "sibling" ? 1 : 2)];
  const targets =
    shape === "split"
      ? [pkg("NEW-A", 1), pkg("NEW-B", 1)]
      : [pkg("NEW-A", shape === "merge" ? 2 : 1)];
  const siblings = shape === "sibling" ? [pkg("KEEP", 1)] : [];
  // Other order lines are deliberately unfulfilled. Line-scoped REST fulfillment
  // submission must never mark unshipped-B as fulfilled.
  const order = {
    orderId: "order-1",
    cancelStatus: { cancelState: "NONE_REQUESTED", cancelRequests: [] },
    lineItems: [
      { lineItemId: "line-A", legacyItemId: "listing-A", quantity: 2 },
      { lineItemId: "unshipped-B", legacyItemId: "listing-B", quantity: 7 },
    ],
  };
  let packages = [...before, ...siblings].map(remote);
  const oldSet = new Set(before.map((item) => item.trackingNumber));
  let clearedPredecessors = false;

  const read = vi.fn(async (path: string) =>
    path.endsWith("/shipping_fulfillment")
      ? { fulfillments: structuredClone(packages) }
      : structuredClone(order),
  );
  const submitFulfillment = vi.fn(
    async (submitted: {
      lineItems: Array<{ lineItemId: string; quantity: number }>;
      trackingNumber: string;
      shippingCarrierCode: string;
      shippedDate?: string;
    }) => {
    expect(submitted.lineItems.every((l) => l.lineItemId === "line-A")).toBe(true);
    if (!clearedPredecessors) {
      packages = packages.filter((existing) => !oldSet.has(existing.shipmentTrackingNumber));
      clearedPredecessors = true;
    }
    packages = [
      ...packages.filter((existing) => existing.shipmentTrackingNumber !== submitted.trackingNumber),
      remote({
        trackingNumber: submitted.trackingNumber,
        shippingCarrierCode: submitted.shippingCarrierCode ?? "UPS",
        shippedDate: submitted.shippedDate ?? "2026-09-17T12:00:00Z",
        lineItems: submitted.lineItems.map((l) => ({
          lineItemId: l.lineItemId,
          quantity: l.quantity,
        })),
      }),
    ];
  });
  const input = {
    orderId: "order-1",
    current: targets[0],
    previousTrackingNumbers: before.map((item) => item.trackingNumber),
    batch: { packages: targets },
    read,
    submitFulfillment,
  };
  return {
    input,
    order,
    read,
    submitFulfillment,
    targets,
    get packages() {
      return packages;
    },
    set packages(value) {
      packages = value;
    },
  };
}

describe("line-scoped eBay tracking corrections (Modernized REST Fulfillment API)", () => {
  it("routes the real adapter through authenticated REST shipping_fulfillment requests and exact readback", async () => {
    vi.stubEnv("DRY_RUN", "false");
    const f = fixture();
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe("https://api.sandbox.ebay.com");
      expect(parsed.pathname).not.toBe("/ws/api.dll");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer test-token");
      if (init?.method === "POST") {
        expect(parsed.pathname).toBe("/sell/fulfillment/v1/order/order-1/shipping_fulfillment");
        await f.submitFulfillment(JSON.parse(String(init.body)));
        return new Response(null, { status: 201 });
      }
      expect(init?.method ?? "GET").toBe("GET");
      return Response.json(await f.read(parsed.pathname));
    });
    const client = new EbayApiClient(
      { getAccessToken: vi.fn().mockResolvedValue("test-token") },
      67,
      "sandbox",
      { request, strictFulfillmentReadback: true },
    );
    for (const current of f.targets) {
      expect(
        await client.replaceShippingFulfillmentTracking(
          f.input.orderId,
          current,
          f.input.previousTrackingNumbers,
          f.input.batch,
        ),
      ).toEqual({ fulfillmentId: `id-${current.trackingNumber}` });
    }
    expect(f.submitFulfillment).toHaveBeenCalledTimes(2);
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(2);
  });

  it.each(["split", "merge", "sibling"] as const)(
    "amends a %s, preserves other tracking and replays without another write",
    async (shape) => {
      const f = fixture(shape);
      expect(await replaceEbayPackageTracking(f.input)).toEqual({ fulfillmentId: "id-NEW-A" });
      const initialWrites = f.submitFulfillment.mock.calls.length;
      expect(initialWrites).toBe(shape === "split" ? 2 : 1);
      for (const current of f.targets) {
        expect(await replaceEbayPackageTracking({ ...f.input, current })).toEqual({
          fulfillmentId: `id-${current.trackingNumber}`,
        });
      }
      expect(f.submitFulfillment).toHaveBeenCalledTimes(initialWrites);
      expect(f.packages.flatMap((p) => p.lineItems).every((line) => line.lineItemId === "line-A")).toBe(
        true,
      );
    },
  );

  it("adopts a lost response from exact readback without repeating applied members", async () => {
    const f = fixture("merge");
    const original = f.submitFulfillment.getMockImplementation()!;
    f.submitFulfillment.mockImplementationOnce(async (submitted) => {
      await original(submitted);
      throw new Error("lost response");
    });
    await expect(replaceEbayPackageTracking(f.input)).rejects.toThrow("lost response");
    await expect(replaceEbayPackageTracking(f.input)).resolves.toEqual({
      fulfillmentId: "id-NEW-A",
    });
    expect(f.submitFulfillment).toHaveBeenCalledTimes(1);
  });

  it("creates unsent batch members normally without repeating a completed member", async () => {
    const f = fixture();
    f.packages = [];
    const create = vi.fn(async () => {
      f.packages = [remote(f.targets[0])];
      return { fulfillmentId: "id-NEW-A" };
    });
    expect(await replaceEbayPackageTracking({ ...f.input, create })).toEqual({
      fulfillmentId: "id-NEW-A",
    });
    expect(await replaceEbayPackageTracking({ ...f.input, create })).toEqual({
      fulfillmentId: "id-NEW-A",
    });
    expect(create).toHaveBeenCalledOnce();
    const createSecond = vi.fn(async () => {
      f.packages.push(remote(f.targets[1]));
      return { fulfillmentId: "id-NEW-B" };
    });
    expect(
      await replaceEbayPackageTracking({
        ...f.input,
        current: f.targets[1],
        create: createSecond,
      }),
    ).toEqual({ fulfillmentId: "id-NEW-B" });
    expect(f.submitFulfillment).not.toHaveBeenCalled();
  });

  it("does not mark a partially fulfilled line fully shipped while changing tracking", async () => {
    const f = fixture();
    f.order.lineItems[0].quantity = 3;
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_PARTIAL_LINE_UNSUPPORTED",
    });
    expect(f.submitFulfillment).not.toHaveBeenCalled();
  });

  it("rejects duplicate order lineItemIds rather than guessing line identity", async () => {
    const f = fixture();
    f.order.lineItems.push({ lineItemId: "line-A", legacyItemId: "listing-dup", quantity: 2 });
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_LINE_IDENTITY_AMBIGUOUS",
    });
    expect(f.submitFulfillment).not.toHaveBeenCalled();
  });

  it("rejects unknown package quantities instead of apportioning them", async () => {
    const f = fixture();
    delete (f.packages[0].lineItems[0] as { quantity?: number }).quantity;
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_PACKAGE_QUANTITIES_UNPROVEN",
    });
    expect(f.submitFulfillment).not.toHaveBeenCalled();
  });

  it("does not accept an HTTP 201 acknowledgement without the complete conserved readback", async () => {
    const f = fixture();
    f.submitFulfillment.mockImplementation(async () => {});
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_AMENDMENT_UNVERIFIED",
      failureClass: "transient",
    });
  });

  it("refuses provider package changes between admission and write", async () => {
    const f = fixture();
    let fulfillmentReads = 0;
    f.read.mockImplementation(async (path: string) => {
      if (path.endsWith("/shipping_fulfillment")) {
        fulfillmentReads += 1;
        if (fulfillmentReads === 2) {
          f.packages.push(remote(pkg("foreign", 1, "foreign-line")));
        }
        return { fulfillments: structuredClone(f.packages) };
      }
      return structuredClone(f.order);
    });
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_READBACK_CHANGED",
    });
    expect(f.submitFulfillment).not.toHaveBeenCalled();
  });

  it("rechecks cancellation immediately before an amendment", async () => {
    const f = fixture();
    let orderReads = 0;
    f.read.mockImplementation(async (path: string) => {
      if (path.endsWith("/shipping_fulfillment")) {
        return { fulfillments: structuredClone(f.packages) };
      }
      orderReads += 1;
      if (orderReads === 2) {
        f.order.cancelStatus.cancelState = "CANCEL_REQUESTED";
      }
      return structuredClone(f.order);
    });
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_READBACK_CHANGED",
    });
    expect(f.submitFulfillment).not.toHaveBeenCalled();
  });

  it("rejects extra target quantity and foreign current commands", async () => {
    const f = fixture();
    f.targets[0].lineItems[0].quantity = 2;
    await expect(replaceEbayPackageTracking(f.input)).rejects.toMatchObject({
      code: "EBAY_TRACKING_PREDECESSOR_CONFLICT",
    });
    await expect(
      replaceEbayPackageTracking({ ...f.input, current: pkg("foreign", 1) }),
    ).rejects.toMatchObject({ code: "EBAY_TRACKING_REPLACEMENT_INVALID" });
  });
});
