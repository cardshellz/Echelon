/** OMS owner: positive, durable Shopify refund attribution for a historical
 * custody-only exception. Local zero refund/return counters do not prove that
 * a provider supplied line detail. No external calls or writes. Caller owns
 * the same SERIALIZABLE snapshot and the locked OMS order on apply. */
import type { PoolClient } from "pg";
import { extractRefundLineAdjustments } from "./application/refund-line-disposition";

function requireProof(condition: unknown): asserts condition {
  if (!condition) throw Object.assign(new Error("Complete provider-attributed sibling refund evidence is required"),
    { code: "HISTORICAL_DISPATCH_REFUND_ATTRIBUTION_UNPROVEN" });
}
const digits = (value: unknown): value is string => typeof value === "string" && /^[0-9]+$/.test(value);
const externalOrder = (value: unknown): string => String(value ?? "").replace(/^gid:\/\/shopify\/Order\//, "");

export async function readHistoricalSiblingRefundAttribution(client: PoolClient,
  input: { omsOrderId: string; omsOrderLineId: string }) {
  const order = (await client.query(`SELECT o.id::text, o.external_order_id, o.channel_id,
    o.refund_amount_cents::text, o.financial_status, c.provider
    FROM oms.oms_orders o JOIN channels.channels c ON c.id=o.channel_id WHERE o.id=$1`,
  [input.omsOrderId])).rows[0];
  requireProof(order?.provider === "shopify" && order.financial_status === "partially_refunded"
    && digits(order.refund_amount_cents) && BigInt(order.refund_amount_cents)>BigInt(0) && /^[1-9][0-9]*$/.test(externalOrder(order.external_order_id)));
  const lines=(await client.query(`SELECT id::text,external_line_item_id,refunded_quantity FROM oms.oms_order_lines
    WHERE order_id=$1 ORDER BY id LIMIT 1001`,[input.omsOrderId])).rows;
  const target=lines.find(x=>x.id===input.omsOrderLineId);
  requireProof(lines.length>1 && lines.length<=1000 && target?.refunded_quantity===0 && !!target.external_line_item_id);
  const events=(await client.query(`SELECT id::text,details->>'source' AS source,details->>'refundId' AS refund_id,
    details->>'thisRefundCents' AS cents,details->>'cumulativeRefundCents' AS cumulative,
    details->>'refundedLineItems' AS line_count FROM oms.oms_order_events
    WHERE order_id=$1 AND event_type='refunded' ORDER BY id LIMIT 101`,[input.omsOrderId])).rows;
  requireProof(events.length>0 && events.length<=100 && new Set(events.map(x=>x.refund_id)).size===events.length);
  const adjustments=(await client.query(`SELECT a.id::text,a.order_line_id::text,a.external_line_item_id,a.source_event_id,
    a.source,a.adjustment_type,a.quantity,a.restock_policy FROM oms.order_line_adjustments a
    WHERE a.order_id=$1 AND a.adjustment_type='refund' ORDER BY a.id LIMIT 1001`,[input.omsOrderId])).rows;
  requireProof(adjustments.length>0&&adjustments.length<=1000&&adjustments.every(a=>a.source==='shopify_webhook'&&
    a.order_line_id!==input.omsOrderLineId&&a.external_line_item_id!==target.external_line_item_id&&
    events.some(e=>e.refund_id===a.source_event_id)));
  // One bounded provider-inbox scan for all exact refund identities. Failed or
  // duplicate receipts are not silently filtered out: either makes attribution
  // incomplete. Select only the refund line array and relevant identity fields.
  const inboxRows=(await client.query(`SELECT i.id,i.status,i.processed_at IS NOT NULL AS processed,
    i.payload->>'id' AS refund_id,i.payload->>'order_id' AS external_order_id,i.payload->'refund_line_items' AS lines
    FROM oms.webhook_inbox i WHERE i.provider='shopify' AND i.topic='refunds/create'
      AND i.payload->>'id'=ANY($1::text[])
      AND EXISTS(SELECT 1 FROM channels.channel_connections cc WHERE cc.channel_id=$2
        AND lower(cc.shop_domain)=lower(i.source_domain)) ORDER BY i.id LIMIT 101`,
    [events.map(x=>x.refund_id),order.channel_id])).rows;
  requireProof(inboxRows.length===events.length && inboxRows.every(i=>i.status==='succeeded'&&i.processed));
  let cumulative=BigInt(0);
  const proof=[];
  for(const event of events){
    requireProof(event.source==='shopify_webhook' && digits(event.refund_id) && /^[1-9][0-9]*$/.test(event.refund_id) && digits(event.cents) && digits(event.cumulative)
      && digits(event.line_count) && Number(event.line_count)>0 && Number(event.line_count)<=1000);
    cumulative+=BigInt(event.cents);requireProof(cumulative===BigInt(event.cumulative));
    const inbox=inboxRows.filter(i=>i.refund_id===event.refund_id);
    requireProof(inbox.length===1 && externalOrder(inbox[0].external_order_id)===externalOrder(order.external_order_id)
      && Array.isArray(inbox[0].lines) && inbox[0].lines.length===Number(event.line_count));
    let providerLines:ReturnType<typeof extractRefundLineAdjustments>;
    try { providerLines=extractRefundLineAdjustments(inbox[0].lines); } catch { requireProof(false); }
    const recorded=adjustments.filter(a=>a.source_event_id===event.refund_id);
    requireProof(recorded.length===providerLines.length&&providerLines.every(p=>{
      const matches=recorded.filter(a=>a.external_line_item_id===p.externalLineItemId);
      const lineMatches=lines.filter(l=>l.external_line_item_id===p.externalLineItemId);
      return Number.isSafeInteger(p.quantity)&&p.restockPolicy!=="unknown"&&matches.length===1&&lineMatches.length===1&&
        matches[0].order_line_id===lineMatches[0].id&&matches[0].quantity===p.quantity&&matches[0].restock_policy===p.restockPolicy&&
        matches[0].order_line_id!==input.omsOrderLineId;
    }));
    proof.push({eventId:event.id,inboxId:inbox[0].id,refundId:event.refund_id,cents:event.cents,cumulative:event.cumulative,
      lines:recorded.map(a=>({adjustmentId:a.id,orderLineId:a.order_line_id,externalLineItemId:a.external_line_item_id,
        quantity:a.quantity,restockPolicy:a.restock_policy}))});
  }
  requireProof(cumulative===BigInt(order.refund_amount_cents)&&lines.every(line=>{
    const qty=adjustments.filter(a=>a.order_line_id===line.id).reduce((sum,a)=>sum+a.quantity,0);
    return Number.isSafeInteger(qty)&&line.refunded_quantity===qty;
  }));
  return {policy:"historical_shopify_sibling_refund_attribution_v1" as const,orderId:input.omsOrderId,targetLineId:input.omsOrderLineId,
    channelId:order.channel_id,totalRefundCents:order.refund_amount_cents,proof};
}
