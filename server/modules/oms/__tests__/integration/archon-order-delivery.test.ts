import { test, expect } from "vitest";
import { Client, Pool } from "pg";
import { readFile } from "node:fs/promises";
import {
  loadArchonSnapshot,
  createArchonOrderDelivery,
} from "../../application/archon-order-delivery";
import {
  queueHistoricalArchonOrders,
  requeueArchonOrdersRequiringReview,
} from "../../application/archon-order-replay";
const url =
  process.env.ECHELON_TEST_DATABASE_URL ?? process.env.ARCHON_TEST_DATABASE_URL;
test(
  "durable Archon delivery: rollback, all connectors, revisions, retry, leases and permanent failures",
  { skip: !url },
  async () => {
    if (
      (process.env.ECHELON_TEST_DATABASE_DISPOSABLE ??
        process.env.ARCHON_TEST_DATABASE_DISPOSABLE) !== "true"
    )
      throw Error("Disposable fixture required");
    const parsed = new URL(url!);
    expect(["127.0.0.1", "localhost"]).toContain(parsed.hostname);
    expect(parsed.pathname).toMatch(
      /^\/(?:archon_segments_test(?:_[a-z0-9_]+)?|echelon_ci_s[1-8]_[0-9a-f]{32})$/,
    );
    const name = parsed.pathname.slice(1) + "_echelon_origin";
    const admin = new Client({ connectionString: url });
    await admin.connect();
    let pool: Pool | undefined,
      owned = false;
    try {
      expect(
        (
          await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [
            name,
          ])
        ).rowCount,
      ).toBe(0);
      await admin.query('CREATE DATABASE "' + name + '"');
      owned = true;
      parsed.pathname = "/" + name;
      pool = new Pool({ connectionString: parsed.href });
      await pool.query(`CREATE SCHEMA oms;CREATE SCHEMA channels;
   CREATE TABLE channels.channels(id integer PRIMARY KEY,name text,provider text,shipping_config jsonb);
   INSERT INTO channels.channels VALUES(36,'Shopify','shopify','{}'),(37,'Ebay','ebay','{}'),(80,'Dropship OMS','manual','{"dropship":{"omsChannel":true}}');
   CREATE TABLE oms.oms_orders(id serial PRIMARY KEY,channel_id integer,external_order_id text,external_order_number text,customer_email text,customer_name text,customer_phone text,external_customer_id text,raw_payload jsonb,total_cents bigint DEFAULT 1200,subtotal_cents bigint DEFAULT 1000,shipping_cents bigint DEFAULT 100,tax_cents bigint DEFAULT 100,discount_cents bigint DEFAULT 0,refund_amount_cents bigint DEFAULT 0,currency text DEFAULT 'USD',financial_status text DEFAULT 'paid',fulfillment_status text DEFAULT 'unfulfilled',status text DEFAULT 'confirmed',ordered_at timestamptz DEFAULT '2026-09-14T12:00:00Z',tracking_number text,tracking_carrier text,tags text);
   CREATE TABLE oms.oms_order_lines(id serial PRIMARY KEY,order_id integer REFERENCES oms.oms_orders(id),sku text,title text,quantity integer,retail_price_cents bigint,total_discount_cents bigint,external_product_id text,fulfillment_status text,
      catalog_product_id integer, inventory_tracking boolean
    );
   INSERT INTO oms.oms_orders(channel_id,external_order_id,raw_payload) VALUES(36,'historic','{"source_name":"tiktok"}');`);
      const migration = await readFile(
        new URL(
          "../../../../../migrations/0672_archon_order_projection.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await pool.query(migration);
      await pool.query(migration);
      expect(
        (await pool.query("SELECT count(*) FROM oms.archon_order_outbox"))
          .rows[0].count,
      ).toBe("0");
      const tx = await pool.connect();
      await tx.query("BEGIN");
      await tx.query(
        "INSERT INTO oms.oms_orders(channel_id,external_order_id) VALUES(37,'rollback')",
      );
      await tx.query("ROLLBACK");
      tx.release();
      expect(
        (await pool.query("SELECT count(*) FROM oms.archon_order_outbox"))
          .rows[0].count,
      ).toBe("0");
      await pool.query(
        `INSERT INTO oms.oms_orders(channel_id,external_order_id,raw_payload) VALUES(36,'shopify-1','{"source_name":"tiktok"}'),(37,'ebay-1','{}'),(80,'dropship:1:one','{"dropship":{"vendorId":1}}')`,
      );
      await pool.query(
        "UPDATE oms.oms_orders SET raw_payload=raw_payload || $1::jsonb WHERE external_order_id='shopify-1'",
        [
          JSON.stringify({
            currency: "USD",
            line_items: [
              {
                price: "10.00",
                quantity: 1,
                discount_allocations: [
                  { amount: "1.00", discount_application_index: 0 },
                ],
              },
            ],
            discount_applications: [
              {
                type: "discount_code",
                code: "WELCOME",
                target_type: "line_item",
              },
            ],
            shipping_lines: [],
          }),
        ],
      );
      const payloads: any[] = [],
        errors: string[] = [];
      let duringSend: (() => Promise<void>) | undefined;
      let lease = 0,
        now = new Date("2027-01-01T00:00:00Z"),
        fail = false;
      const tick = createArchonOrderDelivery({
        pool,
        clock: () => now,
        leaseId: () => String(++lease),
        log: (code) => errors.push(code),
        send: async (payload) => {
          if (fail) throw Error("ARCHON_HTTP_REJECTED");
          payloads.push(payload);
          if (duringSend) {
            const update = duringSend;
            duringSend = undefined;
            await update();
          }
        },
      });
      await Promise.all([tick(), tick()]);
      expect(payloads).toHaveLength(3);
      expect(
        payloads.find((p) => p.order.commerce_origin.connector === "shopify")
          .order.discount_evidence,
      ).toMatchObject({
        status: "complete",
        grossMerchandiseCents: 1000,
        merchandiseDiscountCents: 100,
        shippingDiscountCents: 0,
        applications: [{ code: "WELCOME", amountCents: 100 }],
      });
      expect(
        payloads.find((p) => p.order.commerce_origin.connector === "ebay").order
          .discount_evidence,
      ).toBeUndefined();
      expect(
        new Set(payloads.map((p) => p.order.commerce_origin.connector)),
      ).toEqual(new Set(["shopify", "ebay", "dropship"]));
      expect(
        payloads.find((p) => p.order.commerce_origin.connector === "shopify")
          .order.commerce_origin.salesChannel,
      ).toBe("tiktok_shop");
      expect(
        payloads.find((p) => p.order.commerce_origin.connector === "dropship")
          .order.customer_email,
      ).toBe(null);
      expect(
        (
          await pool.query(
            "SELECT count(*) FROM oms.archon_order_outbox WHERE revision>delivered_revision",
          )
        ).rows[0].count,
      ).toBe("0");
      const id = payloads[0].order.echelon_order_id;
      await pool.query(
        "UPDATE oms.oms_orders SET total_cents=1300 WHERE id=$1",
        [id],
      );
      fail = true;
      await tick();
      expect(errors).toContain("ARCHON_HTTP_REJECTED");
      expect(
        (
          await pool.query(
            "SELECT count(*) FROM oms.archon_order_outbox WHERE revision>delivered_revision",
          )
        ).rows[0].count,
      ).toBe("1");
      fail = false;
      now = new Date(now.getTime() + 600000);
      await tick();
      expect(payloads.at(-1).order.total_cents).toBe(1300);
      duringSend = async () => {
        await pool!.query(
          "UPDATE oms.oms_orders SET total_cents=1500 WHERE id=$1",
          [id],
        );
      };
      await pool.query(
        "UPDATE oms.oms_orders SET total_cents=1400 WHERE id=$1",
        [id],
      );
      await tick();
      expect(payloads.at(-1).order.total_cents).toBe(1500);
      expect(
        (
          await pool.query(
            "SELECT count(*) FROM oms.archon_order_outbox WHERE revision>delivered_revision",
          )
        ).rows[0].count,
      ).toBe("0");
      duringSend = async () => {
        await pool!.query(
          "UPDATE oms.oms_orders SET total_cents=1700 WHERE id=$1",
          [id],
        );
        throw new Error("ARCHON_SNAPSHOT_INVALID");
      };
      await pool.query(
        "UPDATE oms.oms_orders SET total_cents=1600 WHERE id=$1",
        [id],
      );
      await tick();
      expect(payloads.at(-1).order.total_cents).toBe(1700);
      expect(
        (
          await pool.query(
            "SELECT count(*) FROM oms.archon_order_outbox WHERE revision>delivered_revision",
          )
        ).rows[0].count,
      ).toBe("0");
      await pool.query("UPDATE oms.oms_orders SET channel_id=999 WHERE id=$1", [
        id,
      ]);
      await tick();
      expect(errors).toContain("OMS_CHANNEL_MISSING");
      expect(
        (
          await pool.query(
            "SELECT next_attempt_at::text FROM oms.archon_order_outbox WHERE order_id=$1",
            [id],
          )
        ).rows[0].next_attempt_at,
      ).toBe("infinity");
      const beforeReplay = (
        await pool.query(
          "SELECT * FROM oms.archon_order_outbox ORDER BY order_id",
        )
      ).rows;
      const replayRange = {
        from: "2026-09-14",
        to: "2026-09-15",
        apply: false,
      };
      expect(
        (await queueHistoricalArchonOrders(pool, replayRange)).orders,
      ).toBe("4");
      expect(
        (
          await pool.query(
            "SELECT * FROM oms.archon_order_outbox ORDER BY order_id",
          )
        ).rows,
      ).toEqual(beforeReplay);
      expect(
        (
          await queueHistoricalArchonOrders(pool, {
            ...replayRange,
            from: "2026-09-15",
            to: "2026-09-16",
          })
        ).orders,
      ).toBe("0");
      await expect(
        queueHistoricalArchonOrders(pool, {
          ...replayRange,
          to: replayRange.from,
        }),
      ).rejects.toThrow("INVALID_REPLAY_RANGE");
      const beforeOrders = (
        await pool.query("SELECT * FROM oms.oms_orders ORDER BY id")
      ).rows;
      await queueHistoricalArchonOrders(pool, { ...replayRange, apply: true });
      await queueHistoricalArchonOrders(pool, { ...replayRange, apply: true });
      expect(
        (
          await pool.query(
            "SELECT count(*) FROM oms.archon_order_outbox WHERE revision>delivered_revision",
          )
        ).rows[0].count,
      ).toBe("4");
      expect(
        (await pool.query("SELECT * FROM oms.oms_orders ORDER BY id")).rows,
      ).toEqual(beforeOrders);
      const providerRaw = {
        id: 101,
        source_name: "web",
        currency: "USD",
        updated_at: "2026-09-23T14:00:00Z",
        taxes_included: false,
        subtotal_price: "30.43",
        total_price: "41.42",
        total_tax: "0.00",
        original_total_duties_set: null,
        original_total_additional_fees_set: null,
        total_tip_received: "0.00",
        line_items: [{ price: "30.43", quantity: 1, discount_allocations: [] }],
        shipping_lines: [
          {
            price: "10.99",
            discounted_price: "10.99",
            discount_allocations: [],
          },
        ],
        discount_applications: [],
      };
      const inserted = await pool.query(
        "INSERT INTO oms.oms_orders(channel_id,external_order_id,total_cents,subtotal_cents,raw_payload) VALUES(36,'101',3742,2643,$1) RETURNING id",
        [JSON.stringify(providerRaw)],
      );
      const correctedId = inserted.rows[0].id;
      const reader = await pool.connect();
      let corrected;
      try {
        await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        corrected = await loadArchonSnapshot(reader, correctedId, "1");
        await reader.query("COMMIT");
      } finally {
        reader.release();
      }
      expect(corrected.order.total_cents).toBe(4142);
      expect(corrected.order.subtotal_cents).toBe(3043);
      expect(corrected.order.line_items).toMatchObject([
        { quantity: 1, price_cents: 3043, discount_cents: 0 },
      ]);
      expect(
        corrected.order.discount_evidence?.financials?.orderTotalCents,
      ).toBe(4142);
      expect(
        (
          await pool.query(
            "SELECT total_cents FROM oms.oms_orders WHERE id=$1",
            [correctedId],
          )
        ).rows[0].total_cents,
      ).toBe("3742");
    } finally {
      await pool?.end();
      if (owned) await admin.query('DROP DATABASE "' + name + '"');
      await admin.end();
    }
  },
);

/** Runs `use` against a fresh database next to the disposable fixture, then drops it. */
async function withDisposableDatabase(
  suffix: string,
  use: (pool: Pool) => Promise<void>,
) {
  if (
    (process.env.ECHELON_TEST_DATABASE_DISPOSABLE ??
      process.env.ARCHON_TEST_DATABASE_DISPOSABLE) !== "true"
  )
    throw Error("Disposable fixture required");
  const parsed = new URL(url!);
  expect(["127.0.0.1", "localhost"]).toContain(parsed.hostname);
  expect(parsed.pathname).toMatch(
    /^\/(?:archon_segments_test(?:_[a-z0-9_]+)?|echelon_ci_s[1-8]_[0-9a-f]{32})$/,
  );
  const name = parsed.pathname.slice(1) + suffix;
  // PostgreSQL silently truncates longer names, which would break the cleanup.
  expect(name.length).toBeLessThanOrEqual(63);
  const admin = new Client({ connectionString: url });
  await admin.connect();
  let pool: Pool | undefined,
    owned = false;
  try {
    expect(
      (await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]))
        .rowCount,
    ).toBe(0);
    await admin.query('CREATE DATABASE "' + name + '"');
    owned = true;
    parsed.pathname = "/" + name;
    pool = new Pool({ connectionString: parsed.href });
    await use(pool);
  } finally {
    await pool?.end();
    if (owned) await admin.query('DROP DATABASE "' + name + '"');
    await admin.end();
  }
}

const OMS_ORDER_TABLES = `CREATE SCHEMA oms;CREATE SCHEMA channels;
   CREATE TABLE channels.channels(id integer PRIMARY KEY,name text,provider text,shipping_config jsonb);
   INSERT INTO channels.channels VALUES(37,'Ebay','ebay','{}');
   CREATE TABLE oms.oms_orders(id serial PRIMARY KEY,channel_id integer,external_order_id text,external_order_number text,customer_email text,customer_name text,customer_phone text,external_customer_id text,raw_payload jsonb,total_cents bigint DEFAULT 1200,subtotal_cents bigint DEFAULT 1000,shipping_cents bigint DEFAULT 100,tax_cents bigint DEFAULT 100,discount_cents bigint DEFAULT 0,refund_amount_cents bigint DEFAULT 0,currency text DEFAULT 'USD',financial_status text DEFAULT 'paid',fulfillment_status text DEFAULT 'unfulfilled',status text DEFAULT 'confirmed',ordered_at timestamptz DEFAULT '2026-09-14T12:00:00Z',tracking_number text,tracking_carrier text,tags text);
   CREATE TABLE oms.oms_order_lines(id serial PRIMARY KEY,order_id integer REFERENCES oms.oms_orders(id),sku text,title text,quantity integer,retail_price_cents bigint,total_discount_cents bigint,external_product_id text,fulfillment_status text,catalog_product_id integer,inventory_tracking boolean);`;

// Production types (migrations/baseline/schema.sql) of every column the cost
// lookups read. wms.outbound_shipments.status is an enum, not text.
const WMS_COST_TABLES = `CREATE SCHEMA wms;CREATE SCHEMA inventory;
   CREATE TYPE wms.shipment_status AS ENUM ('planned','queued','labeled','shipped','on_hold','voided','cancelled','returned','lost');
   CREATE TABLE wms.orders(id serial PRIMARY KEY,source character varying(20) DEFAULT 'shopify' NOT NULL,oms_fulfillment_order_id character varying(128),source_table_id character varying(100));
   CREATE INDEX ON wms.orders(oms_fulfillment_order_id) WHERE oms_fulfillment_order_id IS NOT NULL;
   CREATE INDEX ON wms.orders(source_table_id);
   CREATE TABLE wms.outbound_shipments(id serial PRIMARY KEY,order_id integer,status wms.shipment_status DEFAULT 'planned' NOT NULL,carrier_cost_cents integer DEFAULT 0);
   CREATE TABLE inventory.inventory_lots(id serial PRIMARY KEY,unit_cost_cents bigint DEFAULT 0 NOT NULL,cost_provisional integer DEFAULT 0 NOT NULL,unit_cost_mills bigint DEFAULT 0 NOT NULL,po_unit_cost_mills bigint DEFAULT 0 NOT NULL,packaging_cost_mills bigint DEFAULT 0 NOT NULL,landed_cost_mills bigint DEFAULT 0 NOT NULL,total_unit_cost_mills bigint DEFAULT 0 NOT NULL,cost_basis_qty integer,product_total_cost_mills bigint,packaging_total_cost_mills bigint,landed_total_cost_mills bigint);
   CREATE TABLE oms.order_item_costs(id serial PRIMARY KEY,order_id integer NOT NULL,inventory_lot_id integer NOT NULL,qty integer NOT NULL,unit_cost_cents bigint NOT NULL,total_cost_cents bigint NOT NULL,unit_cost_mills bigint DEFAULT 0 NOT NULL,total_cost_mills bigint DEFAULT 0 NOT NULL,product_total_cost_mills bigint,packaging_total_cost_mills bigint,landed_total_cost_mills bigint);
   CREATE TABLE inventory.return_cost_allocations(returned_lot_id integer NOT NULL,source_order_item_cost_id integer,wms_order_id integer,quantity integer NOT NULL);
   CREATE TABLE inventory.inventory_transactions(id serial PRIMARY KEY,inventory_lot_id integer,transaction_type character varying(30) NOT NULL,target_state character varying(20),reference_type character varying(30));`;

async function installArchonOutbox(pool: Pool) {
  await pool.query(
    await readFile(
      new URL(
        "../../../../../migrations/0672_archon_order_projection.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

test(
  "Archon snapshot costs read the production column types (shipment status is an enum)",
  { skip: !url },
  async () => {
    await withDisposableDatabase("_archon_costs", async (pool) => {
      await pool.query(OMS_ORDER_TABLES);
      await pool.query(WMS_COST_TABLES);
      await installArchonOutbox(pool);
      const orderId = (
        await pool.query(
          "INSERT INTO oms.oms_orders(channel_id,external_order_id,raw_payload) VALUES(37,'ebay-costs','{}') RETURNING id",
        )
      ).rows[0].id;
      const wmsOrder = async (source: string, omsReference: string | null, legacyReference: string | null) =>
        (
          await pool.query(
            "INSERT INTO wms.orders(source,oms_fulfillment_order_id,source_table_id) VALUES($1,$2::text,$3::text) RETURNING id",
            [source, omsReference, legacyReference],
          )
        ).rows[0].id as number;
      const direct = await wmsOrder("oms", String(orderId), null);
      const legacy = await wmsOrder("shopify", null, String(orderId));
      // References that are not this OMS order, including non-numeric ones.
      const provider = await wmsOrder("ebay", null, "12-34567-89012");
      const dropship = await wmsOrder("oms", "dropship:1:one", null);
      await pool.query(
        `INSERT INTO wms.outbound_shipments(order_id,status,carrier_cost_cents) VALUES
         ($1,'shipped',489),($1,'voided',999),($2,'labeled',11),($3,'shipped',7000),($4,'shipped',8000)`,
        [direct, legacy, provider, dropship],
      );
      const [soldLot, restockedLot, quarantinedLot] = (
        await pool.query(
          `INSERT INTO inventory.inventory_lots(unit_cost_cents,unit_cost_mills,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills,cost_provisional)
           VALUES (13,1300,1000,100,200,1300,1),(13,1300,1000,100,200,1300,0),(13,1300,1000,100,200,1300,0) RETURNING id`,
        )
      ).rows.map((row) => row.id as number);
      const costId = (
        await pool.query(
          `INSERT INTO oms.order_item_costs(order_id,inventory_lot_id,qty,unit_cost_cents,total_cost_cents,unit_cost_mills,total_cost_mills)
           VALUES ($1,$2,2,13,26,1300,2600) RETURNING id`,
          [direct, soldLot],
        )
      ).rows[0].id;
      await pool.query(
        `INSERT INTO oms.order_item_costs(order_id,inventory_lot_id,qty,unit_cost_cents,total_cost_cents,unit_cost_mills,total_cost_mills)
         VALUES ($1,$2,5,13,65,1300,6500)`,
        [provider, soldLot],
      );
      // One sellable return comes off COGS; a quarantined return does not.
      await pool.query(
        `INSERT INTO inventory.return_cost_allocations(returned_lot_id,source_order_item_cost_id,wms_order_id,quantity)
         VALUES ($1,$3,$4,1),($2,$3,$4,1)`,
        [restockedLot, quarantinedLot, costId, direct],
      );
      await pool.query(
        "INSERT INTO inventory.inventory_transactions(inventory_lot_id,transaction_type,target_state,reference_type) VALUES($1,'return','damaged','return_quarantine')",
        [quarantinedLot],
      );

      const payloads: any[] = [],
        errors: string[] = [];
      let lease = 0;
      await createArchonOrderDelivery({
        pool,
        clock: () => new Date("2100-01-01T00:00:00Z"),
        leaseId: () => "costs-" + ++lease,
        log: (code, _orderId, failure) =>
          errors.push(code + ": " + (failure?.cause?.message ?? "")),
        send: async (payload) => {
          payloads.push(payload);
        },
      })();

      expect(errors).toEqual([]);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].order).toMatchObject({
        echelon_order_id: orderId,
        carrier_cost_cents: 500,
        cogs_cents: 13,
        cogs_mills: "1300",
        cost_evidence: {
          version: 1,
          total_cogs_mills: "1300",
          total_cogs_cents: 13,
          product_cost_mills: "1000",
          packaging_cost_mills: "100",
          landed_cost_mills: "200",
          provisional_lot_count: 1,
          carrier_cost_cents: 500,
        },
      });
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS pending FROM oms.archon_order_outbox WHERE delivered_revision<revision",
          )
        ).rows[0].pending,
      ).toBe(0);
    });
  },
);

test(
  "failed Archon deliveries back off, park for review at the attempt cap, and requeue on a new revision or on request",
  { skip: !url },
  async () => {
    await withDisposableDatabase("_archon_retry", async (pool) => {
      await pool.query(OMS_ORDER_TABLES);
      await installArchonOutbox(pool);
      const [changed, untouched] = (
        await pool.query(
          "INSERT INTO oms.oms_orders(channel_id,external_order_id,raw_payload) VALUES(37,'ebay-retry-1','{}'),(37,'ebay-retry-2','{}') RETURNING id",
        )
      ).rows.map((row) => row.id as number);
      const start = new Date("2100-01-01T00:00:00Z");
      let now = start,
        lease = 0,
        failing = true;
      const at = (ms: number) => new Date(start.getTime() + ms);
      const sent: any[] = [],
        logged: Array<[number, string, string, number]> = [];
      const tick = createArchonOrderDelivery({
        pool,
        clock: () => now,
        leaseId: () => "retry-" + ++lease,
        send: async (payload) => {
          if (failing) throw new TypeError("fetch failed");
          sent.push(payload);
        },
        log: (code, orderId, failure) =>
          logged.push([orderId, code, failure.outcome, failure.attempt]),
        retryPolicy: { baseDelayMs: 60_000, maxDelayMs: 120_000, maxAttempts: 3 },
      });
      const outbox = async (orderId: number) =>
        (
          await pool.query(
            "SELECT attempts,last_error,lease_id,next_attempt_at,next_attempt_at::text AS next_text FROM oms.archon_order_outbox WHERE order_id=$1",
            [orderId],
          )
        ).rows[0];

      await tick();
      expect(await outbox(changed)).toMatchObject({
        attempts: 1,
        last_error: "ARCHON_DELIVERY_FAILED",
        lease_id: null,
      });
      expect((await outbox(changed)).next_attempt_at.toISOString()).toBe(at(60_000).toISOString());

      now = at(30_000);
      await tick();
      expect((await outbox(changed)).attempts).toBe(1);

      now = at(60_000);
      await tick();
      expect((await outbox(changed)).next_attempt_at.toISOString()).toBe(at(180_000).toISOString());

      now = at(180_000);
      await tick();
      for (const orderId of [changed, untouched])
        expect(await outbox(orderId)).toMatchObject({
          attempts: 3,
          last_error: "ARCHON_DELIVERY_FAILED",
          next_text: "infinity",
        });
      expect(logged.filter(([orderId]) => orderId === changed)).toEqual([
        [changed, "ARCHON_DELIVERY_FAILED", "retry_scheduled", 1],
        [changed, "ARCHON_DELIVERY_FAILED", "retry_scheduled", 2],
        [changed, "ARCHON_DELIVERY_FAILED", "requires_review", 3],
      ]);
      expect(logged).toHaveLength(6);

      // A parked row is not claimed again, however much later.
      now = new Date("2101-01-01T00:00:00Z");
      await tick();
      expect((await outbox(untouched)).attempts).toBe(3);
      expect(logged).toHaveLength(6);

      // A new revision requeues its row with a fresh attempt budget.
      await pool.query("UPDATE oms.oms_orders SET total_cents=1300 WHERE id=$1", [changed]);
      expect(await outbox(changed)).toMatchObject({ attempts: 0, last_error: null });

      // The other row stays parked until an operator requeues it; preview changes nothing.
      expect(
        await requeueArchonOrdersRequiringReview(pool, { apply: false }),
      ).toEqual({
        apply: false,
        orders: "1",
        codes: [{ code: "ARCHON_DELIVERY_FAILED", orders: "1" }],
      });
      expect(
        await requeueArchonOrdersRequiringReview(pool, { apply: true, code: "OMS_CHANNEL_MISSING" }),
      ).toMatchObject({ orders: "0", requeued: "0" });
      expect(await outbox(untouched)).toMatchObject({ attempts: 3, next_text: "infinity" });
      expect(
        await requeueArchonOrdersRequiringReview(pool, { apply: true }),
      ).toMatchObject({ orders: "1", requeued: "1" });
      expect(await outbox(untouched)).toMatchObject({ attempts: 0, last_error: null });

      failing = false;
      await tick();
      expect(
        sent.map((payload) => payload.order.echelon_order_id).sort((a, b) => a - b),
      ).toEqual([changed, untouched].sort((a, b) => a - b));
      expect(sent.find((payload) => payload.order.echelon_order_id === changed).order.total_cents).toBe(1300);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS pending FROM oms.archon_order_outbox WHERE delivered_revision<revision",
          )
        ).rows[0].pending,
      ).toBe(0);
    });
  },
);
