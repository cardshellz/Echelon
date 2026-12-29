import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { dispatchShipStationHoldSyncRetry } from "../../../oms/application/webhook-retry.worker";

const PICKING_ROUTES_SRC = readFileSync(resolve(__dirname, "../../interfaces/http/picking.routes.ts"), "utf8");

describe("picking routes ShipStation hold sync", () => {
  it("rechecks the current state and excludes independently blocked shipments even with a saved provider ID", async () => {
    const releaseHold = vi.fn();
    const hold = vi.fn();
    const db = {
      __shippingEngine: { engineName: "shipstation", releaseHold, hold },
      execute: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [{ id: 99, on_hold: 0, warehouse_status: "ready", order_edit_operation_id: null }],
        })
        .mockResolvedValueOnce({
          rows: [
            { shipping_engine: "shipstation", engine_order_ref: "open" },
            { shipping_engine: "shipstation", engine_order_ref: "quarantine", requires_review: true },
            { shipping_engine: "shipstation", engine_order_ref: "manual", held: true },
          ],
        }),
      update: () => ({ set: () => ({ where: async () => ({ rowCount: 1 }) }) }),
    };
    const outcome = await dispatchShipStationHoldSyncRetry(db, {
      id: 8,
      provider: "internal",
      topic: "shipstation_hold_sync",
      payload: { wmsOrderId: 99, requestedMode: "hold" },
      attempts: 0,
    });
    expect(outcome).toBe("success");
    expect(hold).not.toHaveBeenCalled();
    expect(releaseHold).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engineOrderRef: "open" }));
  });

  it("queues durable hold/release sync and mirrors through WMS shipment-level ShipStation pointers", () => {
    const service = readFileSync(resolve(__dirname, "../../application/warehouse-holds.service.ts"), "utf8");
    const worker = readFileSync(resolve(__dirname, "../../../oms/application/webhook-retry.worker.ts"), "utf8");
    const channels = readFileSync(
      resolve(__dirname, "../../../channels/interfaces/http/channels.routes.ts"),
      "utf8",
    );
    expect(service).toContain('topic: "shipstation_hold_sync"');
    expect(service).toContain('requestedMode: holding ? "hold" : "release"');
    expect(service).toContain('topic: "shipstation_sort_rank_sync"');
    expect(PICKING_ROUTES_SRC).toContain('queueShipStationSortRankSync(id, "PrioritySortRank")');
    expect(PICKING_ROUTES_SRC).not.toMatch(/shippingEngine\.(hold|releaseHold)\(/);
    expect(channels).toContain("HOLD_REVIEW_REQUIRED");
    expect(worker).toContain("await eng.releaseHold(ref)");
    expect(worker).toContain("await eng.hold(ref)");
    expect(worker).toContain("engineRefFromRow");
    expect(worker).toContain("releasing && (row.held === true || row.requires_review === true)");
  });
});
