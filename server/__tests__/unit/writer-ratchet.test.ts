import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { scanWriterTopology } from "../../../scripts/writer-ratchet/scan";

/**
 * P2.1 — THE WRITER-RATCHET.
 *
 * The audit (ARCHITECTURE-AUDIT-2026-07.md) found 41 multi-writer tables and
 * 83 route-layer write sites — the root enabler of every double-writer bug
 * in the incident history. This test freezes the current writer topology as
 * the WORST it will ever be:
 *
 *  - A NEW (table ← writer) pair fails CI. Route the write through the
 *    owning module's API (see the ownership map in the audit §4.1). If a new
 *    writer is genuinely intended, regenerate the baseline in the same PR —
 *    the baseline diff is the review artifact.
 *  - A REMOVED pair also fails until the baseline is shrunk — so the
 *    baseline never rots and eliminated writers can't silently return.
 *
 *  Regenerate: npx tsx scripts/writer-ratchet/generate-baseline.ts
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

describe("writer-ratchet (P2.1)", () => {
  const baseline: Record<string, string[]> = JSON.parse(
    readFileSync(join(repoRoot, "scripts/writer-ratchet/baseline.json"), "utf8"),
  );
  const routeAndScriptBaseline: {
    routeWriters: Record<string, string[]>;
    scriptWriters: Record<string, string[]>;
  } = JSON.parse(
    readFileSync(join(repoRoot, "scripts/writer-ratchet/route-and-script-baseline.json"), "utf8"),
  );
  const { writers: current, routeWriters: currentRouteWriters } = scanWriterTopology(repoRoot);
  const { writers: currentIncludingScripts, scriptWriters: currentScriptWriters } = scanWriterTopology(repoRoot, {
    roots: ["server", "scripts", "script"],
  });
  it("staff credential state has only the Identity owning writer", () => {
    expect(current["identity.staff_credentials"]).toEqual(["modules/identity"]);
    expect(currentIncludingScripts["identity.staff_credentials"]).toEqual(["modules/identity"]);
    expect(baseline["identity.staff_credentials"]).toEqual(["modules/identity"]);
  });

  it("Catalog owns runtime image writes and the legacy direct import cannot write photos", () => {
    expect(current["catalog.product_assets"]).toEqual(["modules/catalog"]);
    expect(baseline["catalog.product_assets"]).toEqual(["modules/catalog"]);
    expect(currentIncludingScripts["catalog.product_assets"]).not.toContain("scripts/import_ebay_to_echelon.ts");
  });

  it.each([
    ["oms.channel_writeback_scan_checkpoint", "modules/oms"],
    ["oms.customer_order_actions", "modules/customer-account"],
    ["oms.customer_order_action_invalidations", "modules/customer-account"],
    ["wms.shipping_package_history_jobs", "modules/shipping"],
    ["wms.shipping_package_history_events", "modules/shipping"],
    ["wms.shipping_package_history_invalidations", "modules/shipping"],
    ["wms.shipping_package_history_backfills", "modules/shipping"],
    ["returns.customer_return_box_measurements", "modules/returns"],
    ["returns.customer_return_parcel_receipts", "modules/returns"],
    ["returns.customer_return_workflows", "modules/returns"],
    ["returns.customer_return_guest_challenges", "modules/returns"],
    ["returns.customer_return_guest_events", "modules/returns"],
    ["returns.customer_return_workflow_events", "modules/returns"],
    ["returns.customer_return_parcel_receipt_allocations", "modules/returns"],
    ["wms.picking_commands", "modules/wms"],
    ["wms.current_short_pick_receipts", "modules/wms"],
    ["procurement.receiving_custody_fence", "modules/procurement"],
    ["procurement.purchase_tax_types", "modules/procurement"],
    ["procurement.vendor_invoice_line_taxes", "modules/procurement"],
    ["procurement.receipt_invoice_cost_allocations", "modules/procurement"],
    ["procurement.ap_invoice_revision_alert_refresh", "modules/procurement"],
    ["procurement.ap_invoice_transition_reviews", "modules/procurement"],
    ["procurement.supplier_header_cost_reviews", "modules/procurement"],
    ["procurement.receiving_quarantine_observations", "modules/procurement"],
    ["procurement.receiving_quarantine_acceptances", "modules/procurement"],
    ["procurement.receiving_quarantine_dispositions", "modules/procurement"],
    ["inventory.replen_rules", "modules/inventory"],
    ["inventory.replen_followups", "modules/inventory"],
    ["inventory.replen_transfer_credits", "modules/inventory"],
    ["inventory.replen_trigger_receipts", "modules/inventory"],
    ["inventory.interwarehouse_transfer_events", "modules/inventory"],
    ["inventory.interwarehouse_transfer_lines", "modules/inventory"],
    ["inventory.interwarehouse_transfers", "modules/inventory"],
    ["inventory.transfer_followups", "modules/inventory"],
  ])("%s has only its warehouse operation owner, including scripts", (table, owner) => {
    expect(current[table]).toEqual([owner]);
    expect(currentIncludingScripts[table]).toEqual([owner]);
    expect(baseline[table]).toEqual([owner]);
  });

  it.each([
    ["catalog.product_asset_versions", "modules/catalog"],
    ["catalog.product_asset_renditions", "modules/catalog"],
    [
        "catalog.publication_media_references",
        "modules/catalog"
    ],
    [
        "catalog.publication_media_version_pins",
        "modules/catalog"
    ],
    [
        "marketplace.channel_sync_batches",
        "modules/marketplace-listings"
    ],
    [
        "marketplace.channel_sync_batch_members",
        "modules/marketplace-listings"
    ],
    [
        "marketplace.listing_intent_changes",
        "modules/marketplace-listings"
    ],
    [
        "marketplace.listing_intent_deliveries",
        "modules/marketplace-listings"
    ],
    [
        "marketplace.listing_intent_delivery_sources",
        "modules/marketplace-listings"
    ],
    [
        "marketplace.listing_intent_delivery_events",
        "modules/marketplace-listings"
    ]
])
    ("phase 2 %s has only its declared publication owner, including scripts", (table, owner) => {
      expect(current[table]).toEqual([owner]);
      expect(currentIncludingScripts[table]).toEqual([owner]);
      expect(baseline[table]).toEqual([owner]);
    });

  it.each([
    "inventory.stock_link_checks",
    "inventory.stock_link_destinations",
    "inventory.product_inventory_sync_requests",
    "inventory.availability_claim_pooled_shares",
  ])(
    "%s has only the inventory-planning engine as writer, including scripts (PLAN-CH2 §3)", (table) => {
      // The check rows gained their writer with the command (P4), the destination rows with the tick (P7).
      expect(current[table]).toEqual(["modules/inventory-planning"]);
      expect(currentIncludingScripts[table]).toEqual(["modules/inventory-planning"]);
      expect(baseline[table]).toEqual(["modules/inventory-planning"]);
    });

  it("wms.order_items has exactly one owning writer across runtime and operational scripts", () => {
    expect(current["wms.order_items"]).toEqual(["modules/wms"]);
    expect(currentIncludingScripts["wms.order_items"]).toEqual(["modules/wms"]);
    expect(baseline["wms.order_items"]).toEqual(["modules/wms"]);
  });

  it("the Archon order outbox has only the OMS owning writer, including operational scripts", () => {
    expect(current["oms.archon_order_outbox"]).toEqual(["modules/oms"]);
    expect(currentIncludingScripts["oms.archon_order_outbox"]).toEqual(["modules/oms"]);
    expect(baseline["oms.archon_order_outbox"]).toEqual(["modules/oms"]);
  });

  it("historical shipment cost decisions have only the Procurement writer, including scripts", () => {
    const table = "procurement.shipment_cost_exception_decisions";
    expect(current[table]).toEqual(["modules/procurement"]);
    expect(currentIncludingScripts[table]).toEqual(["modules/procurement"]);
    expect(baseline[table]).toEqual(["modules/procurement"]);
  });
  it.each([
    "procurement.supplier_credits",
    "procurement.supplier_credit_lines",
    "procurement.supplier_credit_applications",
    "procurement.supplier_credit_application_reversals",
  ])("%s has only the Procurement credit owner, including operational scripts", (table) => {
    expect(current[table]).toEqual(["modules/procurement"]);
    expect(currentIncludingScripts[table]).toEqual(["modules/procurement"]);
    expect(baseline[table]).toEqual(["modules/procurement"]);
  });

  it("historical receipt repair audit has only the Procurement command owner, including scripts", () => {
    const table = "inventory.cost_origin_repairs";
    expect(current[table]).toEqual(["modules/procurement"]);
    expect(currentIncludingScripts[table]).toEqual(["modules/procurement"]);
    expect(baseline[table]).toEqual(["modules/procurement"]);
  });
  it.each(["inventory.cost_reconciliation_approvals","inventory.cost_reconciliation_postings"])("%s has only the Inventory financial owner",table=>{
    expect(current[table]).toEqual(["modules/inventory"]);
    expect(currentIncludingScripts[table]).toEqual(["modules/inventory"]);
    expect(baseline[table]).toEqual(["modules/inventory"]);
  });

  it("keeps country-repair approval and audit writes in the Orders maintenance owner", () => {
    for (const table of ["oms.order_country_repair_operations", "oms.order_country_repairs"]) {
      expect(current[table]).toEqual(["modules/orders"]);
      expect(currentIncludingScripts[table]).toEqual(["modules/orders"]);
      expect(baseline[table]).toEqual(["modules/orders"]);
    }
  });

  it("channel product identities have only the Channels owning writer, including operational scripts", () => {
    expect(current["channels.channel_product_identities"]).toEqual(["modules/channels"]);
    expect(currentIncludingScripts["channels.channel_product_identities"]).toEqual(["modules/channels"]);
    expect(baseline["channels.channel_product_identities"]).toEqual(["modules/channels"]);
  });

  it("staff Shopify OAuth authorizations have only the Channels owning writer, including scripts", () => {
    const table = "channels.shopify_oauth_authorizations";
    expect(current[table]).toEqual(["modules/channels"]);
    expect(currentIncludingScripts[table]).toEqual(["modules/channels"]);
    expect(baseline[table]).toEqual(["modules/channels"]);
    expect(current["channels.channel_connections"]).not.toContain("server/routes/shopify.routes.ts");
    expect(currentIncludingScripts["channels.channel_connections"]).not.toContain("server/routes/shopify.routes.ts");
    expect(baseline["channels.channel_connections"]).not.toContain("server/routes/shopify.routes.ts");
  });
  it.each(["marketplace.channel_listing_presence", "marketplace.channel_listing_presence_events"])(
    "%s has only the Marketplace Listings owning writer", table => {
      expect(current[table]).toEqual(["modules/marketplace-listings"]);
      expect(currentIncludingScripts[table]).toEqual(["modules/marketplace-listings"]);
      expect(baseline[table]).toEqual(["modules/marketplace-listings"]);
    },
  );

  it.each([
    ["oms.order_edit_events", "modules/order-edits"],
    ["oms.order_edit_operations", "modules/order-edits"],
    ["oms.order_edit_settings", "modules/order-edits"],
    ["oms.order_edit_paid_projections", "modules/oms"],
    ["oms.order_edit_provider_holds", "modules/oms"],
  ])("%s has only its declared order-edit owner, including scripts", (table, owner) => {
    expect(current[table]).toEqual([owner]);
    expect(currentIncludingScripts[table]).toEqual([owner]);
    expect(baseline[table]).toEqual([owner]);
  });

  it("order edits cannot become another WMS order or OMS retry queue writer", () => {
    expect(currentIncludingScripts["wms.orders"]).not.toContain("modules/order-edits");
    expect(currentIncludingScripts["oms.webhook_retry_queue"]).toEqual(["modules/oms"]);
  });

  it("no table gains a writer that is not in the baseline", () => {
    const added: string[] = [];
    for (const [table, buckets] of Object.entries(current)) {
      const allowed = new Set(baseline[table] ?? []);
      for (const b of buckets) {
        if (!allowed.has(b)) added.push(`${table}  ←  ${b}`);
      }
    }
    expect(
      added,
      `NEW writer(s) detected outside the baseline. Writes belong in the table's ` +
        `owning module (ownership map: ARCHITECTURE-AUDIT-2026-07.md §4.1) — call its ` +
        `public API instead. If this new writer is genuinely intended and reviewed, ` +
        `regenerate the baseline in this PR:\n  npx tsx scripts/writer-ratchet/generate-baseline.ts\n\n` +
        added.join("\n"),
    ).toEqual([]);
  });

  it("cost follow-up and return evidence have only the Inventory owner, including scripts", () => {
    for (const table of ["inventory.lot_cost_follow_ups", "inventory.lot_cost_follow_up_attempts",
      "inventory.return_cost_allocations", "inventory.return_commands"]) {
      expect(current[table]).toEqual(["modules/inventory"]);
      expect(currentIncludingScripts[table]).toEqual(["modules/inventory"]);
      expect(baseline[table]).toEqual(["modules/inventory"]);
    }
  });

  it("keeps private return intake and label writes in their Returns owner", () => {
    const tables = [
      "returns.customer_login_challenges",
      "returns.return_policy_shipping",
      "returns.customer_return_label_controls",
      "returns.customer_return_label_control_events",
      "returns.customer_return_allocation_case_items",
      "returns.customer_return_case_links",
      "returns.customer_return_intakes",
      "returns.customer_return_label_attempts",
      "returns.customer_return_label_events",
      "returns.customer_return_parcel_items",
      "returns.customer_return_parcels",
      "returns.customer_return_quote_decisions",
      "returns.customer_return_submission_commands",
    ];
    for (const table of tables) {
      expect(current[table]).toEqual(["modules/returns"]);
      expect(currentIncludingScripts[table]).toEqual(["modules/returns"]);
      expect(baseline[table]).toEqual(["modules/returns"]);
    }
    for (const legacy of ["returns.customer_return_settings", "returns.customer_return_settings_events"]) {
      expect(current[legacy]).toBeUndefined();
      expect(currentIncludingScripts[legacy]).toBeUndefined();
      expect(baseline[legacy]).toBeUndefined();
    }
  });

  it("keeps Walmart connection writes in channels and order reconciliation writes in OMS", () => {
    for (const table of ["channels.walmart_connections", "channels.walmart_connection_events", "channels.walmart_order_receipts"]) {
      expect(current[table]).toEqual(["modules/channels"]);
    }
    for (const table of ["oms.oms_orders", "oms.oms_order_lines", "oms.oms_order_events"]) {
      expect(current[table]).toContain("modules/oms");
      expect(current[table]).not.toContain("modules/channels");
      expect(current[table]).not.toContain("modules/dropship");
      expect(currentIncludingScripts[table]).not.toContain("modules/dropship");
      expect(baseline[table]).not.toContain("modules/dropship");
    }
    expect(current["oms.oms_order_lines"]).toEqual(["modules/oms"]);
    expect(baseline["oms.oms_order_lines"]).toEqual(["modules/oms"]);
  });

  it("keeps selective listing publication and inventory membership with their owning modules", () => {
    const publicationOwners: Record<string, string[]> = {
      "modules/marketplace-listings": [
        "marketplace.channel_listing_drafts",
        "marketplace.channel_listing_item_claims",
        "marketplace.channel_listing_operations",
        "marketplace.channel_listing_publication_events",
        "marketplace.channel_listing_reviews",
        "marketplace.channel_listing_update_events",
        "marketplace.channel_listing_updates",
      ],
      "modules/inventory-planning": [
        "inventory.publication_initial_scope_receipts",
        "inventory.publication_listing_setup_identities",
        "inventory.publication_listing_setup_scopes",
        "inventory.publication_listing_recreation_stock_receipts",
        "inventory.publication_membership_applications",
        "inventory.publication_membership_heads",
        "inventory.publication_membership_versions",
      ],
    };
    for (const topology of [current, currentIncludingScripts, baseline]) {
      for (const [owner, tables] of Object.entries(publicationOwners)) {
        for (const table of tables) expect(topology[table]).toEqual([owner]);
      }
      // HTTP and import adapters delegate both pricing tables to Channels.
      // The legacy eBay route remains an API facade, never a second writer.
      expect(topology["channels.channel_pricing_rules"]).toEqual(["modules/channels"]);
      expect(topology["channels.channel_pricing"]).toEqual(["modules/channels"]);
    }
  });

  it("eliminated writers are removed from the baseline (no rot)", () => {
    const stale: string[] = [];
    for (const [table, buckets] of Object.entries(baseline)) {
      const now = new Set(current[table] ?? []);
      for (const b of buckets) {
        if (!now.has(b)) stale.push(`${table}  ←  ${b}`);
      }
    }
    expect(
      stale,
      `Writer(s) eliminated — nice. Shrink the baseline in this PR so the ` +
        `improvement is locked in:\n  npx tsx scripts/writer-ratchet/generate-baseline.ts\n\n` +
        stale.join("\n"),
    ).toEqual([]);
  });

  it("keeps the catalog cleanup's purchase and count mutations with their existing owners", () => {
    for (const topology of [current,currentIncludingScripts]) {
      for (const table of ["procurement.po_events","procurement.purchase_order_lines","procurement.vendor_products"]) {
        expect(topology[table]).toEqual(["modules/procurement"]);
      }
      expect(topology["inventory.cycle_count_items"]).not.toContain("modules/catalog");
      expect(topology["public.audit_events"]).not.toContain("modules/catalog");
      expect(topology["catalog.product_cleanup_receipts"]).toEqual(["modules/catalog"]);
    }
    expect(current["inventory.cycle_count_items"]).toEqual(["modules/inventory"]);
    // Existing QA fixture writer is unchanged; the production cleanup does not
    // add a second runtime owner or a new script writer.
    expect(currentIncludingScripts["inventory.cycle_count_items"]).toEqual(["modules/inventory","scripts/create-daily-replen-qa-counts.ts"]);
  });

  it("blocks any direct database writes in *.routes.ts files or server/routes/* across the entire repository (P2-1C)", () => {
    expect(
      routeAndScriptBaseline.routeWriters,
      "routeWriters in route-and-script-baseline.json must remain permanently empty ({}) — zero route DB writes allowed.",
    ).toEqual({});
    expect(
      currentRouteWriters,
      `Direct DB write(s) detected in *.routes.ts. Route files must be pure HTTP transport and delegate all writes to owning module .api.ts contracts:\n` +
        Object.entries(currentRouteWriters)
          .flatMap(([table, files]) => files.map((file) => `${table}  ←  ${file}`))
          .join("\n"),
    ).toEqual({});

    const serverRouteBuckets: string[] = [];
    for (const [table, buckets] of Object.entries(current)) {
      for (const bucket of buckets) {
        if (bucket.startsWith("server/routes/")) {
          serverRouteBuckets.push(`${table}  ←  ${bucket}`);
        }
      }
    }
    expect(
      serverRouteBuckets,
      `Direct DB write(s) detected inside server/routes/* (including route state/helper files). Delegate to owning module .api.ts contracts:\n` +
        serverRouteBuckets.join("\n"),
    ).toEqual([]);
  });

  it.each([
    "channels.channel_variant_overrides",
    "ebay.ebay_category_aspects",
    "ebay.ebay_category_mappings",
    "ebay.ebay_listing_rules",
    "ebay.ebay_product_aspect_overrides",
    "ebay.ebay_type_aspect_defaults",
  ])("%s has only the Channels owning writer, including operational scripts (P2-1C)", (table) => {
    expect(current[table]).toEqual(["modules/channels"]);
    expect(currentIncludingScripts[table]).toEqual(["modules/channels"]);
    expect(baseline[table]).toEqual(["modules/channels"]);
  });

  it.each([
    ["catalog.product_line_products", "modules/catalog"],
    ["catalog.product_variants", "modules/catalog"],
    ["catalog.products", "modules/catalog"],
    ["channels.channel_connections", "modules/channels"],
    ["channels.channel_feeds", "modules/channels"],
    ["channels.channel_listings", "modules/channels"],
    ["channels.channels", "modules/channels"],
    ["channels.sync_settings", "modules/channels"],
  ])("%s has only its sole runtime owning writer in Catalog or Channels (P2-2A)", (table, owner) => {
    expect(current[table]).toEqual([owner]);
    expect(baseline[table]).toEqual([owner]);
  });

  it.each([
    "channels.channel_connections",
    "channels.channels",
    "channels.sync_settings",
  ])("%s has only the Channels owning writer, including operational scripts (P2-2A)", (table) => {
    expect(currentIncludingScripts[table]).toEqual(["modules/channels"]);
  });

  it.each([
    ["inventory.adjustment_reasons", "modules/inventory"],
    ["inventory.inventory_levels", "modules/inventory"],
    ["inventory.inventory_transactions", "modules/inventory"],
    ["inventory.replen_tasks", "modules/inventory"],
    ["inventory.warehouse_settings", "modules/inventory"],
    ["warehouse.echelon_settings", "modules/warehouse"],
    ["warehouse.product_locations", "modules/warehouse"],
    ["warehouse.warehouse_locations", "modules/warehouse"],
    ["warehouse.warehouses", "modules/warehouse"],
  ])("%s has only its sole runtime owning writer in Inventory or Warehouse (P2-2B)", (table, owner) => {
    expect(current[table]).toEqual([owner]);
    expect(baseline[table]).toEqual([owner]);
  });

  it.each([
    ["inventory.adjustment_reasons", "modules/inventory"],
    ["inventory.warehouse_settings", "modules/inventory"],
    ["warehouse.echelon_settings", "modules/warehouse"],
    ["warehouse.warehouses", "modules/warehouse"],
  ])("%s has only its Inventory or Warehouse owning writer, including operational scripts (P2-2B)", (table, owner) => {
    expect(currentIncludingScripts[table]).toEqual([owner]);
  });

  it.each([
    ["public.audit_events", "server/infrastructure/transactional-audit.ts"],
    ["public.financial_command_operators", "server/platform/commands/command-results.repository.ts"],
    ["public.financial_command_results", "server/platform/commands/command-results.repository.ts"],
    ["public.idempotency_keys", "server/infrastructure/idempotency-keys.repository.ts"],
    ["shipping.pack_plan_parcels", "modules/cartonization"],
    ["shipping.pack_plans", "modules/cartonization"],
    ["wms.picking_logs", "modules/wms"],
    ["wms.reconciliation_exceptions", "modules/oms"],
  ])("%s has only its sole runtime owning writer (P2-2C)", (table, owner) => {
    expect(current[table]).toEqual([owner]);
    expect(baseline[table]).toEqual([owner]);
  });

  it.each([
    ["public.audit_events", "server/infrastructure/transactional-audit.ts"],
    ["public.financial_command_operators", "server/platform/commands/command-results.repository.ts"],
    ["public.financial_command_results", "server/platform/commands/command-results.repository.ts"],
    ["public.idempotency_keys", "server/infrastructure/idempotency-keys.repository.ts"],
    ["shipping.pack_plan_parcels", "modules/cartonization"],
    ["shipping.pack_plans", "modules/cartonization"],
    ["wms.reconciliation_exceptions", "modules/oms"],
  ])("%s has only its sole owning writer, including operational scripts (P2-2C)", (table, owner) => {
    expect(currentIncludingScripts[table]).toEqual([owner]);
  });

  it.each([
    "wms.allocation_exceptions",
    "wms.orders",
    "wms.outbound_shipment_items",
    "wms.outbound_shipments",
  ])("%s has only the WMS runtime owning writer (P2-2D)", (table) => {
    expect(current[table]).toEqual(["modules/wms"]);
    expect(baseline[table]).toEqual(["modules/wms"]);
  });

  it("enforces zero multi-writer tables across the entire runtime codebase and baseline (P2-2D)", () => {
    const baselineMultiWriters = Object.entries(baseline)
      .filter(([, buckets]) => buckets.length > 1)
      .map(([table, buckets]) => `${table}  ←  [${buckets.join(", ")}]`);
    const currentMultiWriters = Object.entries(current)
      .filter(([, buckets]) => buckets.length > 1)
      .map(([table, buckets]) => `${table}  ←  [${buckets.join(", ")}]`);

    expect(
      baselineMultiWriters,
      `baseline.json must permanently contain 0 multi-writer tables:\n` +
        baselineMultiWriters.join("\n"),
    ).toEqual([]);
    expect(
      currentMultiWriters,
      `Multi-writer table(s) detected! Every table in server/ must have at most ONE owning module/repository writer. Delegate cross-module writes through the owning module's .api.ts contract:\n` +
        currentMultiWriters.join("\n"),
    ).toEqual([]);
  });

  it("blocks any new direct database writes in scripts/ or script/ outside the frozen baseline", () => {
    const addedScriptWrites: string[] = [];
    for (const [table, files] of Object.entries(currentScriptWriters)) {
      const allowed = new Set(routeAndScriptBaseline.scriptWriters[table] ?? []);
      for (const file of files) {
        if (!allowed.has(file)) addedScriptWrites.push(`${table}  ←  ${file}`);
      }
    }
    expect(
      addedScriptWrites,
      `NEW direct DB write(s) detected in scripts/ or script/. Operational scripts must delegate writes to owning module use-cases:\n` +
        addedScriptWrites.join("\n"),
    ).toEqual([]);
  });
});
