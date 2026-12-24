import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { OrderEditDiagnosticEvidence } from "@shared/types/order-edit-diagnostic";
import { AuditReadError, auditLane } from "./technicalAuditExport";

export function useOrderEditEvidence(authorized:boolean){
  const [input,setInput]=useState("");const [target,setTarget]=useState<string|null>(null);
  const query=useQuery({queryKey:["technical-audit-order-edit",target],enabled:authorized&&!!target,retry:false,queryFn:async()=>{
    const result=await fetch(`/api/operations/diagnostics/order-edit/${target}`,{credentials:"same-origin"});
    if(!result.ok)throw new AuditReadError(result.status);
    return result.json() as Promise<OrderEditDiagnosticEvidence>;
  }});
  const valid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.trim());
  function load(){if(!valid||!authorized)return;const id=input.trim().toLowerCase();if(target===id)void query.refetch();else setTarget(id);}
  return {input,setInput,target,valid,load,lane:auditLane(query,!!target,authorized)};
}
export default function OrderEditEvidenceCard({state}:{state:ReturnType<typeof useOrderEditEvidence>}){
  const {lane,target}=state;const data=lane.data;
  return <Card><CardHeader><CardTitle role="heading" aria-level={3}>Exact order-edit evidence</CardTitle></CardHeader><CardContent className="space-y-3">
    <p className="text-sm text-muted-foreground">Enter the operation reference from the edit page. This reads stored edit status, current WMS edit locks and provider-hold receipts. It does not retry, release, reconcile or verify a provider.</p>
    <form className="flex flex-wrap gap-2 items-end" onSubmit={e=>{e.preventDefault();state.load();}}>
      <div className="space-y-1 w-full sm:max-w-md"><Label htmlFor="audit-order-edit-id">Order edit operation reference</Label><Input id="audit-order-edit-id" value={state.input} onChange={e=>state.setInput(e.target.value)}/></div>
      <Button type="submit" disabled={!state.valid}>Inspect edit operation</Button>
    </form>
    {target&&<section className="space-y-2"><p className="text-sm break-all font-medium">Operation {target}</p>
      {lane.status==="loading"?<p>Loading order-edit evidence…</p>:lane.status==="not_authorized"?<p role="alert">Order-edit evidence not authorized.</p>:
       lane.status==="not_found"?<p role="alert">Operation not found.</p>:!data?<p role="alert">Order-edit evidence unavailable.</p>:<>
        <p className="font-medium">Recorded status: {data.operation.status} · version {data.operation.version}</p>
        <p className="text-sm break-all">OMS order {data.operation.omsOrderId} · {data.operation.errorCode??"No error code recorded"}</p>
        {!data.operation.documentStatusMatches&&<p role="alert">Stored document status disagrees with operation status; do not infer completion.</p>}
        <p className="text-sm">Commit intent: {data.operation.commitIntentRecorded?"recorded":"not recorded"} · Refund intent: {data.operation.refundIntentRecorded?"recorded":"not recorded"} · Provider snapshot: {data.operation.providerSnapshotRecorded?"recorded":"not recorded"} · Paid projection: {data.operation.paidProjection}</p>
        <p className="text-xs text-muted-foreground">Stored update {data.operation.updatedAt} · Diagnostic snapshot {data.observedAt}. Recorded evidence is not current provider confirmation.</p>
        <h3 className="font-medium">Current WMS edit locks ({data.currentWarehouseLocks.length})</h3>
        {data.currentWarehouseLocks.map(row=><p key={row.wmsOrderId} className="rounded border p-2 text-sm">WMS order {row.wmsOrderId} · {row.status} · {row.manualHold?"manual hold also set":"no manual hold"}</p>)}
        {data.currentWarehouseLocks.length===0&&<p className="text-sm text-muted-foreground">No current lock owned by this edit was observed. Historical locks and other operations are not covered.</p>}
        <h3 className="font-medium">Provider-hold receipts ({data.providerHoldReceipts.length})</h3>
        {data.providerHoldReceipts.map(row=><p key={row.shipmentId} className="rounded border p-2 text-sm">Shipment {row.shipmentId} · {row.wasHeldBeforeEdit?"already held before edit":"not held before edit"} · {row.releasedAt?`release recorded ${row.releasedAt}`:"no release recorded"}</p>)}
        {data.providerHoldReceipts.length===0&&<p className="text-sm text-muted-foreground">No hold receipts observed; not proof that the provider is unheld.</p>}
        <p className="text-xs text-muted-foreground">{Object.entries(data.coverage).map(([key,value])=>`${key}: ${value}`).join(" · ")}</p>
      </>}
    </section>}
  </CardContent></Card>;
}
