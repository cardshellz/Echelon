import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { VariantInventoryDiagnostic } from "@shared/types/variant-inventory-diagnostic";
import { AuditReadError, auditLane } from "./technicalAuditExport";

type Target = { variantId: string; warehouseId: string };
const validId = (value: string) => /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 2147483647;

export function useVariantInventoryEvidence(authorized: boolean) {
  const [variantId, setVariantId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [target, setTarget] = useState<Target | null>(null);
  const query = useQuery({
    queryKey: ["technical-audit-inventory", target?.variantId, target?.warehouseId],
    enabled: authorized && !!target, retry: false,
    queryFn: async () => {
      const result = await fetch(`/api/operations/diagnostics/inventory/${target!.variantId}/${target!.warehouseId}`, {credentials:"same-origin"});
      if (!result.ok) throw new AuditReadError(result.status);
      return result.json() as Promise<VariantInventoryDiagnostic>;
    },
  });
  const valid = validId(variantId) && validId(warehouseId);
  function load() {
    if (!valid || !authorized) return;
    if (target?.variantId === variantId && target.warehouseId === warehouseId) void query.refetch();
    else setTarget({variantId,warehouseId});
  }
  return {variantId,setVariantId,warehouseId,setWarehouseId,target,valid,load,lane:auditLane(query,!!target,authorized)};
}

function EvidenceRows({title,rows,empty}: {title:string;rows:ReactNode[];empty?:string}) {
  return <section className="space-y-1">
    <h3 className="font-medium">{title} ({rows.length})</h3>
    {rows.length===0 && <p className="text-sm text-muted-foreground">{empty??"No records returned."}</p>}
    {rows.slice(0,5)}
    {rows.length>5 && <details className="space-y-1"><summary className="cursor-pointer text-sm text-muted-foreground">Show {rows.length-5} more</summary>{rows.slice(5)}</details>}
  </section>;
}

export default function VariantInventoryEvidenceCard({state}: {state: ReturnType<typeof useVariantInventoryEvidence>}) {
  const {target,lane}=state;
  const data=lane.data;
  return <Card><CardHeader><CardTitle role="heading" aria-level={3}>Exact variant inventory evidence</CardTitle></CardHeader><CardContent className="space-y-3">
    <p className="text-sm text-muted-foreground">Inspect one variant in one warehouse: recorded stock balances, nonzero lots, outstanding claims, their lot allocations and recent movements. All quantities are in variant units. This is not an ATP calculation.</p>
    <form className="flex flex-wrap gap-2 items-end" onSubmit={event=>{event.preventDefault();state.load();}}>
      <div className="space-y-1"><Label htmlFor="audit-variant">Inventory variant ID</Label>
        <Input id="audit-variant" inputMode="numeric" value={state.variantId} onChange={e=>state.setVariantId(e.target.value)}/></div>
      <div className="space-y-1"><Label htmlFor="audit-warehouse">Inventory warehouse ID</Label>
        <Input id="audit-warehouse" inputMode="numeric" value={state.warehouseId} onChange={e=>state.setWarehouseId(e.target.value)}/></div>
      <Button type="submit" disabled={!state.valid}>Inspect inventory</Button>
    </form>
    {target && <div className="space-y-2">
      <p className="font-medium">Variant {target.variantId} · Warehouse {target.warehouseId}</p>
      {lane.status==="loading" ? <p>Loading inventory evidence…</p> :
       lane.status==="not_authorized" ? <p role="alert">Inventory evidence not authorized.</p> :
       !data ? <p role="alert">Inventory evidence unavailable.</p> : <>
        <p className="text-sm">Runtime authority {data.authority.authority} · revision {data.authority.revision} · {data.authority.liveAllocator}</p>
        <p className="text-xs text-muted-foreground">Snapshot {data.observedAt} · {Object.entries(data.coverage).map(([key,value])=>`${key}: ${value}`).join(" · ")}</p>
        <EvidenceRows title="Recorded location balances" empty="No balances returned for these IDs; variant/warehouse identity and ATP are not established."
          rows={data.levels.map(row=><div key={row.levelId} className="rounded border p-2 text-sm break-all">Level {row.levelId} · location {row.locationId} ({row.locationType}) · on hand {row.onHand} · reserved {row.reserved} · picked {row.picked} · packed {row.packed} · backorder {row.backorder} · {row.pickable?"pickable":"not pickable"} · {row.countFrozen?"count frozen":"not count frozen"}</div>)}/>
        <EvidenceRows title="Recorded nonzero lots"
          rows={data.lots.map(row=><div key={row.lotId} className="rounded border p-2 text-sm break-all">Lot {row.lotId} · location {row.locationId} · {row.status??"unknown status"} · on hand {row.onHand} · reserved {row.reserved} · picked {row.picked} · packed {row.packed} · {row.costProvisional?"provisional cost":"not marked provisional"}</div>)}/>
        <EvidenceRows title="Outstanding claim resources"
          rows={data.outstandingClaimResources.map(row=><div key={row.resourceId} className="rounded border p-2 text-sm break-all">Resource {row.resourceId} · claim {row.claimId} ({row.claimStatus}) · level {row.levelId} · claimed {row.claimed} · released {row.released} · consumed {row.consumed} · remaining {row.remaining}</div>)}/>
        <EvidenceRows title="Outstanding lot allocations"
          rows={data.lotAllocations.map(row=><div key={row.allocationId} className="rounded border p-2 text-sm break-all">Allocation {row.allocationId} · resource {row.resourceId} · lot {row.lotId} · remaining {row.remaining}</div>)}/>
        <EvidenceRows title="Latest 50 movements (not full ledger)"
          rows={data.recentMovements.map(row=><div key={row.transactionId} className="rounded border p-2 text-sm break-all">Transaction {row.transactionId} · {row.kind} · {row.variantDelta} variant units · reserved delta {row.reservedDelta??"unknown"} · {row.voided?"voided":"not voided"}</div>)}/>
      </>}
    </div>}
  </CardContent></Card>;
}
