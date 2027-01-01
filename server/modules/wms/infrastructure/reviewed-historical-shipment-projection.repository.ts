import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { canonicalJson } from "@shared/utils/canonical-json";
import { assertWholeCarrierConfirmedPhysicalSource, assertQueuedSplitProjectionMember } from "./canonical-claim-dispatch-source";
import { markOutboundShipmentShippedRowInWms } from "./outbound-shipments-mutations.repository";
import { assertShipmentNotRetiredPg } from "../../inventory-planning/cutover-retired-work.api";
import { assertNoOpenPickCorrectionPg } from "../pick-corrections-and-holds.api";

export type HistoricalProjectionInput = {
  shipmentId: number;
  labelId: number;
  actor: string;
  reason: string;
  splitChildProjection?: true;
};
type ProofRecord = Record<string, unknown>;
type ProjectionHeader = ProofRecord & { tracking_url: string | null; service_code: string | null };
type ProjectionPackage = ProofRecord & { id: string; provider_physical_shipment_id: string; carrier: string; service_code: string | null;
  tracking_number: string; ship_date: Date };
type ProjectionMember = {source_id:number; variant_id:number; quantity:number; physical_item_id:string; source:ProofRecord;
  line:ProofRecord;commercial:ProofRecord;physicalEvidence:unknown};
type ProjectionProof = {policy:string;input:HistoricalProjectionInput;order:ProofRecord;header:ProjectionHeader;package:ProjectionPackage;
  label:ProofRecord;links:ProofRecord[];packageLinks:ProofRecord[];commercialOrder:ProofRecord;carrier:ProofRecord;
  members:ProjectionMember[];providerWorkHash:string};
type ProjectionEffect = {warehouseHeaderOnly:true;stockDelta:"0";reservedDelta:"0";providerWrite:false;createsCogs:false};
export type HistoricalProjectionResult =
  | {status:"ready";reviewHash:string;proof:ProjectionProof;effect:ProjectionEffect}
  | {status:"already_projected";shipmentId:number;reviewHash:string;committedAt:Date|string}
  | {status:"projected";shipmentId:number;reviewHash:string;committedAt:string;effect:ProjectionEffect};
type PublicationFence = (client: PoolClient, variantIds: readonly number[]) => Promise<() => Promise<void>>;
function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}
function need(ok: unknown, code: string, message: string): asserts ok {
  if (!ok) fail(code, message);
}
const hash = (x: unknown) => createHash("sha256").update(canonicalJson(x)).digest("hex");
const validId = (x: number) => Number.isSafeInteger(x) && x > 0;
const nonempty = (x: unknown) => typeof x === "string" && x.trim().length > 0;
const terminalOrder = (x: string) => x === "shipped" || x === "completed";

/**
 * Narrow WMS owner repair: a historical queued header can be corrected only
 * after a parked reviewed carrier observation and the complete single-package
 * source/physical/commerce bijection. No order, source line, physical package,
 * carrier command, stock, cost, or provider interaction is performed here.
 */
export class ReviewedHistoricalShipmentProjectionRepository {
  constructor(private readonly pool: Pick<Pool, "connect">, private readonly publicationFence: PublicationFence) {}

  async run(input: HistoricalProjectionInput, expectedReviewHash?: string): Promise<HistoricalProjectionResult> {
    need(validId(input.shipmentId) && validId(input.labelId) && nonempty(input.actor) &&
      nonempty(input.reason) && input.actor.length <= 200 && input.reason.length <= 500,
      "HISTORICAL_PROJECTION_INVALID_INPUT", "Exact header, label and bounded audit identity required");
    const apply = expectedReviewHash !== undefined;
    if (apply) need(/^[a-f0-9]{64}$/.test(expectedReviewHash), "HISTORICAL_PROJECTION_INVALID_INPUT", "Exact reviewed hash required");
    const client = await this.pool.connect();
    let began=false; let releaseError:Error|undefined=new Error("Projection transaction BEGIN unconfirmed");
    try {
      await client.query(`BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE ${apply ? "READ WRITE" : "READ ONLY"}`);
      began=true; releaseError=undefined;
      await client.query(`SET LOCAL statement_timeout='${apply ? "30s" : "5s"}'; SET LOCAL lock_timeout='500ms'; SET LOCAL TIME ZONE 'UTC'`);
      const previous = (await client.query(`SELECT shipment_id, label_id::text, review_hash, evidence, committed_at
        FROM wms.historical_shipment_projection_receipts WHERE shipment_id=$1`, [input.shipmentId])).rows[0];
      if (previous) {
        need(previous.label_id === String(input.labelId) && previous.evidence?.input?.actor === input.actor &&
          previous.evidence?.input?.reason === input.reason && previous.evidence?.input?.splitChildProjection === input.splitChildProjection && previous.review_hash === hash(previous.evidence) &&
          (!apply || previous.review_hash === expectedReviewHash),
        "HISTORICAL_PROJECTION_RECEIPT_CONFLICT", "Existing projection receipt belongs to different review");
        const current = (await client.query("SELECT status,tracking_number,carrier,service_code,shipped_at FROM wms.outbound_shipments WHERE id=$1",
          [input.shipmentId])).rows[0];
        need(current?.status === "shipped" && current.tracking_number === previous.evidence?.package?.tracking_number &&
          current.carrier === previous.evidence?.package?.carrier &&
          (current.service_code ?? null) === (previous.evidence?.package?.service_code ?? previous.evidence?.header?.service_code ?? null) &&
          new Date(current.shipped_at).toISOString() === new Date(previous.evidence?.package?.ship_date).toISOString(),
        "HISTORICAL_PROJECTION_RECEIPT_CONFLICT", "Stored historical projection no longer agrees with current header");
        await client.query("COMMIT"); began=false;
        return { status: "already_projected" as const, shipmentId: input.shipmentId, reviewHash: previous.review_hash, committedAt: previous.committed_at };
      }
      const proof = await readProjectionProof(client, input, apply);
      const reviewHash = hash(proof);
      if (!apply) {
        await client.query("COMMIT"); began=false;
        return { status: "ready" as const, reviewHash, proof,
          effect: { warehouseHeaderOnly: true, stockDelta: "0", reservedDelta: "0", providerWrite: false, createsCogs: false } };
      }
      need(reviewHash === expectedReviewHash, "HISTORICAL_PROJECTION_REVIEW_CHANGED", "Reviewed package scope or evidence changed");
      need(typeof this.publicationFence === "function", "HISTORICAL_PROJECTION_FENCE_REQUIRED", "Inventory publication owner fence required");
      const verifyUnchanged = await this.publicationFence(client, [...new Set(proof.members.map(m => Number(m.variant_id)))]);
      const now = new Date();
      // Only this existing WMS writer owns the header transition. No Orders
      // shipment rollup, fulfillment push, label notification or scheduler.
      const dialect = new PgDialect();
      const executor = {execute: (statement: SQL) => {
        const query=dialect.sqlToQuery(statement);
        return client.query(query.sql,query.params);
      }};
      await markOutboundShipmentShippedRowInWms(executor, {
        shipmentId: input.shipmentId,
        carrier: proof.package.carrier,
        serviceCode: proof.package.service_code,
        trackingNumber: proof.package.tracking_number,
        trackingUrl: proof.header.tracking_url,
        shipDate: new Date(proof.package.ship_date),
        hasCarrierCost: false,
        carrierCostCents: null,
        carrierCostSource: null,
        now,
      });
      const updated = (await client.query(`SELECT status,tracking_number,carrier,service_code,shipped_at,
        external_fulfillment_id,tracking_url,carrier_cost_cents,carrier_cost_source,carrier_cost_recorded_at,
        dunnage_cost_cents,shopify_fulfillment_id FROM wms.outbound_shipments WHERE id=$1`, [input.shipmentId])).rows[0];
      need(updated?.status === "shipped" && updated.tracking_number === proof.package.tracking_number &&
        updated.carrier === proof.package.carrier &&
        updated.service_code === (proof.package.service_code ?? proof.header.service_code) &&
        new Date(updated.shipped_at).toISOString() === new Date(proof.package.ship_date).toISOString() &&
        ["external_fulfillment_id","tracking_url","carrier_cost_cents","carrier_cost_source","carrier_cost_recorded_at",
          "dunnage_cost_cents","shopify_fulfillment_id"].every(k => canonicalJson(updated[k]) === canonicalJson(proof.header[k])),
      "HISTORICAL_PROJECTION_EFFECT_CHANGED", "Header writer changed unapproved fields");
      need(await providerWorkFingerprint(client,proof.package.id,proof.package.provider_physical_shipment_id,input.labelId)===proof.providerWorkHash,
        "HISTORICAL_PROJECTION_EFFECT_CHANGED","Related provider work changed during header projection");
      await verifyUnchanged();
      await client.query(`INSERT INTO wms.historical_shipment_projection_receipts
        (shipment_id,physical_shipment_id,label_id,carrier_command_id,review_hash,evidence,committed_at)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [input.shipmentId,proof.package.id,input.labelId,proof.carrier.command_id,reviewHash,canonicalJson(proof),now]);
      await client.query("COMMIT"); began=false;
      return {status:"projected" as const,shipmentId:input.shipmentId,reviewHash,committedAt:now.toISOString(),effect:{warehouseHeaderOnly:true,stockDelta:"0",reservedDelta:"0",providerWrite:false,createsCogs:false}};
    } catch (error) {
      if(began) {
        try{await client.query("ROLLBACK")}
        catch(rollbackError){
          releaseError=rollbackError instanceof Error?rollbackError:new Error("Historical projection rollback failed");
          throw new AggregateError([error,rollbackError],"Historical projection and rollback both failed");
        }
      }
      throw error;
    } finally {client.release(releaseError);}
  }
}

/** Scoped durable work comparison. No new provider work is authorized. */
async function providerWorkFingerprint(client:PoolClient,packageId:string,providerPackageId:string,labelId:number) {
  const data=await client.query(`SELECT
    (SELECT md5(COALESCE(string_agg(md5(to_jsonb(p)::text),',' ORDER BY p.id),''))
      FROM oms.channel_fulfillment_pushes p WHERE p.physical_shipment_id=$1) AS pushes,
    (SELECT md5(COALESCE(string_agg(md5(to_jsonb(v)::text),',' ORDER BY v.id),''))
      FROM oms.shopify_label_void_work v WHERE v.physical_shipment_id=$1) AS voids,
    (SELECT md5(COALESCE(string_agg(md5(to_jsonb(r)::text),',' ORDER BY r.provider_label_id),''))
      FROM oms.shipstation_label_recovery_work r WHERE r.provider_label_id::text=$2) AS recovery,
    (SELECT md5(COALESCE(string_agg(md5(to_jsonb(w)::text),',' ORDER BY w.shipping_provider_label_id),''))
      FROM wms.ebay_label_replacement_work w WHERE w.shipping_provider_label_id=$3) AS replacements,
    (SELECT md5(COALESCE(string_agg(md5(to_jsonb(c)::text),',' ORDER BY c.id),''))
      FROM wms.carrier_dispatch_commands c WHERE c.shipping_provider_label_id=$3) AS carrier_commands`,
    [packageId,providerPackageId,labelId]);
  return hash(data.rows);
}
async function readProjectionProof(client: PoolClient,input:HistoricalProjectionInput,locked:boolean): Promise<ProjectionProof> {
  const lock = locked ? " FOR UPDATE" : "";
  const splitMode=input.splitChildProjection===true;
  const hint=(await client.query("SELECT order_id FROM wms.outbound_shipments WHERE id=$1",[input.shipmentId])).rows[0];
  need(hint?.order_id,"HISTORICAL_PROJECTION_HEADER_UNPROVEN","Exact warehouse header missing");
  const order=(await client.query(`SELECT id,warehouse_status,on_hold,order_edit_operation_id,cancelled_at,
    oms_fulfillment_order_id FROM wms.orders WHERE id=$1${lock}`,[hint.order_id])).rows[0];
  need(order && terminalOrder(order.warehouse_status) && order.on_hold===0 && order.order_edit_operation_id===null &&
    order.cancelled_at===null && nonempty(order.oms_fulfillment_order_id),
  "HISTORICAL_PROJECTION_ORDER_NOT_TERMINAL","Order must be terminal and unheld, with exact OMS identity");
  // Maintain source owner's lock order: order, order-lines, header, source-lines,
  // physical package/items, allocation group, label/event/command.
  const orderLines=(await client.query(`SELECT id,order_id,oms_order_line_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold
    FROM wms.order_items WHERE order_id=$1 ORDER BY id${lock}`,[order.id])).rows;
  const header=(await client.query(`SELECT id,order_id,status,held,requires_review,address_changed_after_label,
    shipment_purpose,replaces_shipment_id,cancelled_at,voided_at,returned_at,lost_at,
    shipping_engine,engine_order_ref,shipstation_order_id,tracking_number,tracking_url,carrier,service_code,shipped_at,
    external_fulfillment_id,shopify_fulfillment_id,carrier_cost_cents,carrier_cost_source,carrier_cost_recorded_at,dunnage_cost_cents
    FROM wms.outbound_shipments WHERE id=$1${lock}`,[input.shipmentId])).rows[0];
  need(header?.order_id===order.id && header.status==="queued" && !header.held && !header.requires_review &&
    !header.address_changed_after_label && header.shipment_purpose==="customer_fulfillment" && header.replaces_shipment_id===null &&
    !header.cancelled_at && !header.voided_at && !header.returned_at && !header.lost_at &&
    header.shipping_engine==="shipstation" && validId(header.shipstation_order_id) &&
    header.engine_order_ref===String(header.shipstation_order_id),
  "HISTORICAL_PROJECTION_HEADER_UNPROVEN","Exact queued unflagged customer shipment required");
  const sources=(await client.query(`SELECT id,shipment_id,order_item_id,product_variant_id,qty,commercial_requested_qty,
    provider_membership_state,shipment_item_purpose,replacement_for_order_item_id,correction_for_shipment_item_id,
    split_root_shipment_item_id,tracking_id
    FROM wms.outbound_shipment_items WHERE shipment_id=$1 ORDER BY id${lock}`,[header.id])).rows;
  need(sources.length>0 && sources.length<=100 && new Set(sources.map(s=>s.order_item_id)).size===sources.length &&
    sources.every(s=>validId(s.id)&&validId(s.order_item_id)&&validId(s.product_variant_id)&&validId(s.qty)&&
      (s.commercial_requested_qty===null||s.commercial_requested_qty===s.qty)&&s.provider_membership_state==="authoritative"&&
      s.shipment_item_purpose==="customer_fulfillment"&&s.replacement_for_order_item_id===null&&
      s.correction_for_shipment_item_id===null&&(splitMode||s.split_root_shipment_item_id===null||s.split_root_shipment_item_id===s.id)),
  "HISTORICAL_PROJECTION_SOURCE_UNPROVEN","Only complete, unique unadjusted customer source lines are eligible");
  const sourceIds=sources.map(s=>s.id);
  need((await client.query("SELECT id FROM wms.outbound_shipment_items WHERE split_root_shipment_item_id=ANY($1::int[]) AND id<>split_root_shipment_item_id LIMIT 1",[sourceIds])).rowCount===0,
    "HISTORICAL_PROJECTION_SOURCE_UNPROVEN","Split source cannot be the whole-package projection");
  // The separate split policy accepts only ONE child of an already shipped
  // duplicate-order-key repaired root. No general competing-source exception.
  const splitChildren=sources.filter(s=>s.split_root_shipment_item_id!==null&&s.split_root_shipment_item_id!==s.id);
  let splitRootHeaderId:number|null=null;
  const competing=splitMode?(await client.query(`SELECT other.id,other.order_item_id,other.shipment_id,other.qty,oh.order_id,
      oh.status,oh.requires_review,oh.review_reason,oh.returned_at,oh.lost_at,oh.address_changed_after_label
    FROM wms.outbound_shipment_items other JOIN wms.outbound_shipments oh ON oh.id=other.shipment_id
    WHERE other.order_item_id=ANY($1::int[]) AND other.shipment_id<>$2 AND oh.status NOT IN ('cancelled','voided')
    ORDER BY other.id LIMIT 101${locked?" FOR UPDATE OF other,oh":""}`,
    [sources.map(s=>s.order_item_id),header.id])).rows:(await client.query(`SELECT other.id FROM wms.outbound_shipment_items other
    JOIN wms.outbound_shipments oh ON oh.id=other.shipment_id
    WHERE other.order_item_id=ANY($1::int[]) AND other.shipment_id<>$2 AND oh.status NOT IN ('cancelled','voided') LIMIT 1`,
    [sources.map(s=>s.order_item_id),header.id])).rows;
  if(splitMode){
    const child=splitChildren[0],root=competing[0];
    need(splitChildren.length===1 && competing.length===1 && root.id===child.split_root_shipment_item_id &&
      root.order_item_id===child.order_item_id && root.order_id===order.id && root.status==="shipped" &&
      root.requires_review && root.review_reason==="shipstation_duplicate_order_key_repaired" &&
      !root.returned_at && !root.lost_at && !root.address_changed_after_label && validId(root.qty),
    "HISTORICAL_PROJECTION_SPLIT_UNPROVEN","Exactly one reviewed shipped root must own the other split portion");
    splitRootHeaderId=root.shipment_id;
  }else need(competing.length===0,
    "HISTORICAL_PROJECTION_SOURCE_UNPROVEN","Another live or shipped source header owns a line in this package");
  for(const source of sources){
    await assertShipmentNotRetiredPg(client,header.id,source.id);
    await assertNoOpenPickCorrectionPg(client,source.order_item_id);
  }
  const label=(await client.query(`SELECT id::text,provider,provider_label_id,tracking_number,provider_order_id,carrier,service_code
    FROM wms.shipping_provider_labels WHERE id=$1 AND provider='shipstation' AND label_status='active'
      AND label_direction='outbound' AND voided_at IS NULL`,[input.labelId])).rows[0];
  need(label && nonempty(label.tracking_number) && nonempty(label.provider_label_id) &&
    (label.provider_order_id===String(header.shipstation_order_id)||(!splitMode&&label.provider_order_id===null)),
  "HISTORICAL_PROJECTION_LABEL_UNPROVEN","Exact active label and provider identity required");
  const links=(await client.query(`SELECT legacy_wms_shipment_id,source FROM wms.shipping_provider_label_links
    WHERE shipping_provider_label_id=$1 AND legacy_wms_shipment_id IS NOT NULL ORDER BY legacy_wms_shipment_id`,[input.labelId])).rows;
  const allowedLegacyLink=(link:{legacy_wms_shipment_id:number|null;source:string}) =>
    link.legacy_wms_shipment_id===null||link.legacy_wms_shipment_id===header.id||
    (splitMode&&link.legacy_wms_shipment_id===splitRootHeaderId&&link.source==="legacy_provider_order_key");
  if(splitMode) need(links.length===2&&links.filter(l=>l.legacy_wms_shipment_id===header.id&&l.source==="legacy_provider_physical_identity").length===1&&
    links.filter(l=>l.legacy_wms_shipment_id===splitRootHeaderId&&l.source==="legacy_provider_order_key").length===1,
    "HISTORICAL_PROJECTION_LABEL_UNPROVEN","Split projection needs the exact physical link and only the reviewed root's legacy order-key link");
  else need(links.length===1&&links[0].legacy_wms_shipment_id===header.id,
    "HISTORICAL_PROJECTION_LABEL_UNPROVEN","One exclusive legacy shipment header must own this label");
  const packages=(await client.query(`SELECT id::text,provider,provider_physical_shipment_id,tracking_number,carrier,service_code,ship_date,status,shipment_request_id::text,shipping_engine_order_id::text
    FROM wms.physical_shipments WHERE provider=$1 AND provider_physical_shipment_id=$2 AND tracking_number=$3${lock}`,
    [label.provider,label.provider_label_id,label.tracking_number])).rows;
  const pkg=packages[0];
  need(packages.length===1&&pkg.status==="shipped"&&nonempty(pkg.carrier)&&pkg.ship_date instanceof Date&&
    (header.tracking_number===null||header.tracking_number===pkg.tracking_number)&&
    (header.carrier===null||header.carrier.toLowerCase()===pkg.carrier.toLowerCase())&&
    (header.service_code===null||pkg.service_code===null||header.service_code===pkg.service_code)&&
    (header.shipped_at===null||new Date(header.shipped_at).toISOString()===pkg.ship_date.toISOString())&&
    (header.external_fulfillment_id==="shipstation_shipment:"+pkg.provider_physical_shipment_id||(!splitMode&&header.external_fulfillment_id===null)),
  "HISTORICAL_PROJECTION_PACKAGE_UNPROVEN","One complete shipped physical package with compatible existing metadata required");
  need((await client.query("SELECT id FROM wms.outbound_shipments WHERE id<>$1 AND order_id=$2 AND status='shipped' AND tracking_number=$3 LIMIT 1",
    [header.id,order.id,pkg.tracking_number])).rowCount===0,"HISTORICAL_PROJECTION_PACKAGE_UNPROVEN","Competing shipped header owns this tracking number");
  const packageLinks=(await client.query(`SELECT l.id::text,${splitMode?"l.source,":""}l.shipment_request_id::text,l.shipping_engine_order_id::text,
    l.physical_shipment_id::text,l.legacy_wms_shipment_id,
    direct.wms_order_id AS direct_order,engine_request.wms_order_id AS engine_order,
    physical_request.wms_order_id AS physical_order,legacy.order_id AS legacy_order,
    direct.legacy_wms_shipment_id AS direct_legacy_header,
    engine.provider AS engine_provider,engine.provider_order_id AS engine_provider_order_id,
    EXISTS(SELECT 1 FROM wms.physical_shipment_items pi JOIN wms.shipment_request_items ri ON ri.id=pi.shipment_request_item_id
      WHERE pi.physical_shipment_id=$2 AND ri.shipment_request_id=l.shipment_request_id) AS direct_package_member
    FROM wms.shipping_provider_label_links l
    LEFT JOIN wms.shipment_requests direct ON direct.id=l.shipment_request_id
    LEFT JOIN wms.shipping_engine_orders engine ON engine.id=l.shipping_engine_order_id
    LEFT JOIN wms.shipment_requests engine_request ON engine_request.id=engine.shipment_request_id
    LEFT JOIN wms.physical_shipments physical ON physical.id=l.physical_shipment_id
    LEFT JOIN wms.shipment_requests physical_request ON physical_request.id=physical.shipment_request_id
    LEFT JOIN wms.outbound_shipments legacy ON legacy.id=l.legacy_wms_shipment_id
    WHERE l.shipping_provider_label_id=$1 ORDER BY l.id`,[input.labelId,pkg.id])).rows;
  need(packageLinks.every(l=>
    [l.direct_order,l.engine_order,l.physical_order,l.legacy_order].every(o=>o===null||o===order.id)&&
    // The package's header request pointer is a compatibility projection.
    // A retained canonical request is equally exact only if it belongs to
    // the same WMS order/header AND an actual current package member.
    (l.shipment_request_id===null||(l.direct_order===order.id&&
      (l.shipment_request_id===pkg.shipment_request_id||((l.direct_legacy_header===header.id||(splitMode&&l.source==="canonical_request_identity"&&l.direct_legacy_header===splitRootHeaderId))&&l.direct_package_member===true))))&&
    (l.shipping_engine_order_id===null||(l.shipping_engine_order_id===pkg.shipping_engine_order_id&&l.engine_provider===pkg.provider&&
      l.engine_provider_order_id===String(header.shipstation_order_id)))&&
    (l.physical_shipment_id===null||l.physical_shipment_id===pkg.id)&&
    allowedLegacyLink(l)&&
    (l.shipment_request_id!==null||l.shipping_engine_order_id!==null||l.physical_shipment_id!==null||l.legacy_wms_shipment_id!==null)),
  "HISTORICAL_PROJECTION_LABEL_UNPROVEN","All current label links must resolve to this exact package/header");
  need((await client.query("SELECT provider_label_id FROM oms.shipstation_label_recovery_work WHERE provider_label_id::text=$1 AND state<>'complete' LIMIT 1",
    [pkg.provider_physical_shipment_id])).rowCount===0&&
    (await client.query("SELECT shipping_provider_label_id FROM wms.ebay_label_replacement_work WHERE shipping_provider_label_id=$1 LIMIT 1",[input.labelId])).rowCount===0&&
    (await client.query("SELECT id FROM oms.channel_fulfillment_pushes WHERE physical_shipment_id=$1 AND push_status NOT IN ('success','ignored') LIMIT 1",[pkg.id])).rowCount===0,
  "HISTORICAL_PROJECTION_PROVIDER_WORK_OPEN","Related recovery, replacement or channel push work requires separate review");
  need((await client.query("SELECT id FROM wms.shipment_requests WHERE wms_order_id=$1 AND request_status NOT IN ('shipped','cancelled') LIMIT 1",
    [order.id])).rowCount===0,"HISTORICAL_PROJECTION_ORDER_NOT_TERMINAL","Current shipment request remains open");
  const items=(await client.query(`SELECT pi.id::text,pi.wms_order_item_id,pi.product_variant_id,pi.quantity_shipped,pi.shipment_item_purpose,
    pi.replacement_for_order_item_id,pi.correction_for_physical_shipment_item_id::text,pi.label_replacement_source_item_id,
    COALESCE(pi.legacy_wms_shipment_item_id,src.source_wms_shipment_item_id) AS source_id
    FROM wms.physical_shipment_items pi LEFT JOIN wms.package_allocation_entries ent ON ent.id=pi.package_allocation_entry_id
    LEFT JOIN wms.package_allocation_source_lines src ON src.id=ent.package_allocation_source_line_id
    WHERE pi.physical_shipment_id=$1 ORDER BY pi.id${locked?" FOR UPDATE OF pi":""}`,[pkg.id])).rows;
  const physicalSourceIds=sources.map(s=>splitMode&&s.split_root_shipment_item_id!==null?s.split_root_shipment_item_id:s.id);
  need(items.length===sources.length&&new Set(items.map(x=>x.source_id)).size===sources.length&&
    items.every(x=>physicalSourceIds.includes(x.source_id)&&x.shipment_item_purpose==="customer_fulfillment"&&
      x.replacement_for_order_item_id===null&&x.correction_for_physical_shipment_item_id===null&&x.label_replacement_source_item_id===null),
  "HISTORICAL_PROJECTION_PACKAGE_UNPROVEN","All package items must map bijectively to the entire source header");
  const allPhysical=(await client.query("SELECT id::text FROM wms.physical_shipment_items WHERE wms_order_item_id=ANY($1::int[]) ORDER BY id",
    [sources.map(s=>s.order_item_id)])).rows;
  if(!splitMode) need(allPhysical.length===items.length&&allPhysical.every(x=>items.some(pi=>pi.id===x.id)),
    "HISTORICAL_PROJECTION_PACKAGE_UNPROVEN","Additional physical package rows require separate review");
  const expectedPhysicalIds=new Set(items.map(x=>x.id));
  const commercialOrder=(await client.query(`SELECT id::text,status,fulfillment_status,financial_status,cancelled_at,refunded_at
    FROM oms.oms_orders WHERE id::text=$1${locked?" FOR SHARE":""}`,[order.oms_fulfillment_order_id])).rows[0];
  need(commercialOrder?.fulfillment_status==="fulfilled"&&!["cancelled","refunded"].includes(commercialOrder.status)&&
    !["refunded","voided"].includes(commercialOrder.financial_status)&&!commercialOrder.cancelled_at&&!commercialOrder.refunded_at,
  "HISTORICAL_PROJECTION_COMMERCIAL_UNPROVEN","Exact OMS order is not fully terminal");
  need((await client.query("SELECT id FROM oms.shopify_label_void_work WHERE physical_shipment_id=$1 AND oms_order_id=$2::bigint LIMIT 1",
    [pkg.id,commercialOrder.id])).rowCount===0,"HISTORICAL_PROJECTION_COMMERCIAL_UNPROVEN","Label void work exists");
  const members:ProjectionMember[]=[];
  let carrier:Record<string,unknown>|undefined;
  for(const source of sources){
    const child=splitMode&&source.split_root_shipment_item_id!==null&&source.split_root_shipment_item_id!==source.id;
    const item=items.find(x=>x.source_id===(child?source.split_root_shipment_item_id:source.id)),line=orderLines.find(x=>x.id===source.order_item_id);
    const fullQuantity=child?source.qty+competing[0].qty:source.qty;
    need(item&&line&&line.order_id===order.id&&item.wms_order_item_id===line.id&&item.product_variant_id===source.product_variant_id&&
      item.quantity_shipped===source.qty&&line.quantity===fullQuantity&&line.picked_quantity===fullQuantity&&line.fulfilled_quantity===fullQuantity&&
      line.status==="completed"&&!line.on_hold&&
      (source.tracking_id===pkg.provider_physical_shipment_id||(!splitMode&&(source.tracking_id===null||source.tracking_id===pkg.tracking_number))),
    "HISTORICAL_PROJECTION_SOURCE_UNPROVEN","Each exact physical and warehouse source must be fully picked and fulfilled");
    need((await client.query("SELECT id FROM wms.physical_shipment_item_quantity_adjustments WHERE physical_shipment_item_id=$1 LIMIT 1",[item.id])).rowCount===0,
      "HISTORICAL_PROJECTION_SOURCE_UNPROVEN","Adjusted physical item requires separate review");
    const commercial=(await client.query(`SELECT id::text,order_id::text,product_variant_id,fulfillment_status,authority_fulfillable_quantity,
      cancelled_quantity,refunded_quantity FROM oms.oms_order_lines WHERE id=$1${locked?" FOR SHARE":""}`,[line.oms_order_line_id])).rows[0];
    need(commercial?.order_id===commercialOrder.id&&commercial.product_variant_id===source.product_variant_id&&
      commercial.fulfillment_status==="fulfilled"&&commercial.authority_fulfillable_quantity===fullQuantity&&
      commercial.cancelled_quantity===0&&commercial.refunded_quantity===0,
    "HISTORICAL_PROJECTION_COMMERCIAL_UNPROVEN","Exact complete non-refunded OMS line required");
    const partition=child?await assertQueuedSplitProjectionMember(client,{
      sourceShipmentItemId:source.id,orderItemId:source.order_item_id,productVariantId:source.product_variant_id,quantity:source.qty
    },locked,{headerId:header.id,labelId:String(input.labelId),physicalShipmentId:pkg.id,
      providerPhysicalId:pkg.provider_physical_shipment_id,trackingNumber:pkg.tracking_number}):null;
    if(partition) {
      need(partition.target.physicalShipmentItemId===item.id &&
        partition.members.reduce((sum,m)=>sum+m.quantity,0)===fullQuantity,
      "HISTORICAL_PROJECTION_SPLIT_UNPROVEN","Exact split member and full commercial quantity must be conserved");
      for(const m of partition.members) expectedPhysicalIds.add(m.physicalShipmentItemId);
    }
    const evidence=partition?{...partition,carrier:partition.target.carrier,reviewedCarrierEvidence:null}:
      await assertWholeCarrierConfirmedPhysicalSource(client,{sourceShipmentItemId:source.id,orderItemId:source.order_item_id,
      productVariantId:source.product_variant_id,physicalShipmentItemId:item.id,physicalShipmentId:pkg.id,quantity:source.qty},locked,true);
    need(evidence.carrier.label_id===String(input.labelId)&&
      (splitMode?evidence.carrier.status==="review_required"&&evidence.carrier.last_error_code==="CARRIER_DISPATCH_APPLICATION_FAILED":
        evidence.carrier.last_error_code==="HISTORICAL_CUSTODY_EVIDENCE_ONLY"&&evidence.reviewedCarrierEvidence),
      "HISTORICAL_PROJECTION_CARRIER_UNPROVEN","Exact parked reviewed carrier evidence required");
    if(carrier) need(carrier.command_id===evidence.carrier.command_id,"HISTORICAL_PROJECTION_CARRIER_UNPROVEN","Package has inconsistent carrier proof");
    carrier=evidence.carrier;
    members.push({source_id:source.id,variant_id:source.product_variant_id,quantity:source.qty,physical_item_id:item.id,
      source,line,commercial,physicalEvidence:evidence});
  }
  need(carrier,"HISTORICAL_PROJECTION_CARRIER_UNPROVEN","Carrier observation required");
  let reviewedCarrier:Record<string,unknown>=carrier;
  if(splitMode){
    need(allPhysical.length===expectedPhysicalIds.size&&allPhysical.every(x=>expectedPhysicalIds.has(x.id)),
      "HISTORICAL_PROJECTION_SPLIT_UNPROVEN","Every physical package for each source line must match the full reviewed partition");
    const exact=(await client.query(`SELECT command.id::text AS command_id,event.event_hash,matched.id::text AS match_id
      FROM wms.carrier_dispatch_commands command
      JOIN wms.carrier_tracking_events event ON event.id=command.carrier_tracking_event_id
      JOIN wms.carrier_tracking_event_matches matched ON matched.carrier_tracking_event_id=event.id
        AND matched.shipping_provider_label_id=command.shipping_provider_label_id AND matched.match_status='matched'
      WHERE command.id=$1 AND command.shipping_provider_label_id=$2 AND command.status='review_required'
        AND command.last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED' AND command.result_evidence->>'sourceCode'='23505'
        AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL AND event.dispatch_evidence='confirmed'
        AND event.event_hash ~ '^[a-f0-9]{64}$'
        AND matched.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest WHERE latest.carrier_tracking_event_id=event.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)`,
      [carrier.command_id,input.labelId])).rows;
    need(exact.length===1,"HISTORICAL_PROJECTION_CARRIER_UNPROVEN","Split projection is restricted to the exact parked duplicate-key failure");
    reviewedCarrier={...carrier,...exact[0]};
  }
  const providerWorkHash=await providerWorkFingerprint(client,pkg.id,pkg.provider_physical_shipment_id,input.labelId);
  return {policy:splitMode?"historical_split_child_header_projection_v1":"historical_single_package_header_projection_v1",input,order,header,package:pkg,label,links,packageLinks,commercialOrder,carrier:reviewedCarrier,members,providerWorkHash};
}