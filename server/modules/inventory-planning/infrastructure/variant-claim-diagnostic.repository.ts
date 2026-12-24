import { z } from "zod";
import type { PoolClient } from "pg";
import { positiveWorkflowId as id } from "@shared/types/workflow-observability";
import { inventoryRuntimeAuthoritySchema, liveAllocatorForAuthority } from "@shared/types/inventory-runtime-authority";

const bigint = z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value => BigInt(value) <= BigInt("9223372036854775807"));
const durableId = bigint.refine(value => value !== "0");
const authoritySchema=z.object({
  authority:inventoryRuntimeAuthoritySchema, revision:durableId, activation_run_id:durableId.nullable(),
}).refine(row => (row.authority === "canonical") === (row.activation_run_id !== null));
const resourceSchema=z.object({
  id:durableId, claim_id:durableId, status:z.enum(["active","released","cancelled","superseded","failed"]),
  inventory_level_id:id, warehouse_location_id:id, claimed_qty:bigint,released_qty:bigint,consumed_qty:bigint,
});
const allocationSchema=z.object({
  id:durableId,claim_resource_id:durableId,inventory_lot_id:id,claimed_qty:bigint,released_qty:bigint,consumed_qty:bigint,
});
const cap=100;
function quantities(row:{claimed_qty:string;released_qty:string;consumed_qty:string}) {
  return {claimed:row.claimed_qty,released:row.released_qty,consumed:row.consumed_qty,
    remaining:(BigInt(row.claimed_qty)-BigInt(row.released_qty)-BigInt(row.consumed_qty)).toString()};
}

/** Planning owns recorded runtime mode and claims. Do not infer channel ATP
 * from outstanding claim quantities, or export order identifiers or costs. */
export async function readVariantClaimEvidence(client:Pick<PoolClient,"query">,variantId:number,warehouseId:number) {
  id.parse(variantId);id.parse(warehouseId);
  const authorityRows=(await client.query(`
    SELECT authority,revision::text,activation_run_id::text FROM inventory.availability_runtime_authority
    WHERE singleton_key=true LIMIT 2`)).rows;
  if(authorityRows.length!==1) throw new Error("Inventory runtime authority is not uniquely recorded");
  const authority=authoritySchema.parse(authorityRows[0]);
  const resources=z.array(resourceSchema).parse((await client.query(`
    SELECT r.id::text,r.claim_id::text,c.status,r.inventory_level_id,r.warehouse_location_id,
      r.claimed_qty::text,r.released_qty::text,r.consumed_qty::text
    FROM inventory.availability_claim_resources r JOIN inventory.availability_claims c ON c.id=r.claim_id
    WHERE r.source_variant_id=$1 AND r.warehouse_id=$2 AND r.claimed_qty<>r.released_qty+r.consumed_qty
    ORDER BY r.id LIMIT $3`,[variantId,warehouseId,cap+1])).rows);
  const selected=resources.slice(0,cap);
  const allocations=z.array(allocationSchema).parse((await client.query(`
    SELECT id::text,claim_resource_id::text,inventory_lot_id,claimed_qty::text,released_qty::text,consumed_qty::text
    FROM inventory.availability_claim_lot_allocations
    WHERE claim_resource_id=ANY($1::bigint[]) AND claimed_qty<>released_qty+consumed_qty ORDER BY id LIMIT $2`,
    [selected.map(row=>row.id),cap+1])).rows);
  return {
    authority:{authority:authority.authority,liveAllocator:liveAllocatorForAuthority(authority.authority),
      revision:authority.revision,activationRunId:authority.activation_run_id},
    resourcesTruncated:resources.length>cap,allocationsTruncated:resources.length>cap||allocations.length>cap,
    outstandingClaimResources:selected.map(r=>({resourceId:r.id,claimId:r.claim_id,claimStatus:r.status,
      levelId:r.inventory_level_id,locationId:r.warehouse_location_id,...quantities(r)})),
    lotAllocations:allocations.slice(0,cap).map(r=>({allocationId:r.id,resourceId:r.claim_resource_id,lotId:r.inventory_lot_id,...quantities(r)})),
  };
}
