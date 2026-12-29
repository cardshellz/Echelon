import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/lib/auth";
import { compareObserverRevisions, type TechnicalAuditCatalog, type TechnicalAuditRuntime } from "@shared/types/technical-audit";
import type { ShortPickReviewEvidence } from "@shared/types/short-pick-review-evidence";
import type { ReceivingDiagnosticEvidence } from "@shared/types/receiving-diagnostic";
import { AuditReadError, auditLane } from "./technicalAuditExport";
import VariantInventoryEvidenceCard, { useVariantInventoryEvidence } from "./VariantInventoryEvidenceCard";
import OrderEditEvidenceCard, { useOrderEditEvidence } from "./OrderEditEvidenceCard";

async function read<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) throw new AuditReadError(response.status);
  return response.json();
}
function downloadAudit(filename: string, evidence: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], {type: "application/json"}));
  const link = document.createElement("a");
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
type PickingEvidence = {
  observedAt: string; coverage: Record<string, string>; commands: {
    operationId: string; commandState: string; stockEvidence: string; followupState: string;
  }[];
  replenishment: unknown[]; replenTriggers: unknown[];
  shortPickCountReviews?: ShortPickReviewEvidence[];
  foundStockAdjustments?: {operationId:string;transactionId:number;orderItemId:number;variantId:number;locationId:number;
    quantityDelta:number;quantityBefore:number;quantityAfter:number;quantityReceiptLinked:boolean;voided:boolean}[];
};
type ShipmentEvidence = { found: boolean; order: {status: string; manualHold: boolean; editLocked: boolean} | null;
  shipments: {id: number; status: string; requiresReview: boolean; reviewReason: string | null;
    shippingEngine: string | null; held: boolean; hasTracking: boolean; hasShipped: boolean}[];
  truncated: boolean };
export default function TechnicalAuditPanel() {
  const { hasPermission } = useAuth();
  const canView = hasPermission("operations", "view") && hasPermission("operations", "view_technical");
  const canPick = hasPermission("orders", "view") && hasPermission("picking", "view") && hasPermission("inventory", "view");
  const canShip = hasPermission("orders", "view") && hasPermission("shipments", "view");
  const canReceive = hasPermission("purchasing","view") && hasPermission("inventory","view");
  const [module, setModule] = useState("orders");
  const [routeFilter, setRouteFilter] = useState("");
  const [input, setInput] = useState("");
  const [orderId, setOrderId] = useState<string | null>(null);
  const [receiptInput,setReceiptInput]=useState("");
  const [receiptId,setReceiptId]=useState<string|null>(null);
  const catalog = useQuery({ queryKey: ["technical-audit-catalog"], queryFn: () => read<TechnicalAuditCatalog>("/api/operations/technical-audit/catalog"), enabled: canView, staleTime: 60_000, retry: false });
  const runtime = useQuery({ queryKey: ["technical-audit-runtime"], queryFn: () => read<TechnicalAuditRuntime>("/api/operations/technical-audit/runtime"), enabled: canView, retry: false });
  const picking = useQuery({ queryKey: ["technical-audit-picking", orderId], queryFn: () => read<PickingEvidence>(`/api/operations/diagnostics/picking/${orderId}`), enabled: canView && canPick && !!orderId, retry: false });
  const shipping = useQuery({ queryKey: ["technical-audit-shipping", orderId], queryFn: () => read<ShipmentEvidence>(`/api/oms/ops/wms-orders/${orderId}/shipment-review`), enabled: canView && canShip && !!orderId, retry: false });
  const receiving=useQuery({queryKey:["technical-audit-receiving",receiptId],queryFn:()=>read<ReceivingDiagnosticEvidence>(`/api/operations/diagnostics/receiving/${receiptId}`),
    enabled:canView&&canReceive&&!!receiptId,retry:false});
  const receiptLane=auditLane(receiving,!!receiptId,canView&&canReceive);
  const canInventory=hasPermission("inventory","view");
  const inventoryEvidence=useVariantInventoryEvidence(canView&&canInventory);
  const canEditEvidence=canShip&&hasPermission("orders","edit");
  const editEvidence=useOrderEditEvidence(canView&&canEditEvidence);
  if (!canView) return null;
  const currentModule = catalog.data?.modules.find(row => row.module === module);
  const routes = catalog.data?.routes.filter(row => row.owner === module &&
    `${row.method} ${row.template ?? "dynamic"} ${row.templateReference ?? ""} ${row.file} ${row.permissionHints.join(" ")} ${row.middlewareDeclarations?.flatMap(entry => [entry.shape, entry.name ?? "", ...(entry.capability?.grants ?? []), ...(entry.capability?.argumentReferences ?? []), entry.capability?.unresolved ? "unresolved" : ""]).join(" ") ?? ""}`.toLowerCase().includes(routeFilter.toLowerCase())) ?? [];
  const unknownRoutes = catalog.data?.routes.filter(row => row.template === null).length ?? 0;
  const groups = [...(runtime.data?.groups ?? [])].sort((a,b) => b.failed + b.rejected + b.disconnected - a.failed - a.rejected - a.disconnected || b.maxDurationMs - a.maxDurationMs).slice(0, 25);
  const catalogLane = auditLane(catalog, true, canView);
  const runtimeLane = auditLane(runtime, true, canView);
  const catalogObserverComparison = runtimeLane.data?.observer.sourceCommitProvenance === "conflict" ? "mismatch" :
    compareObserverRevisions(catalogLane.data?.sourceCommit, runtimeLane.data?.observer.sourceCommit);
  const orderInputValid = /^[1-9][0-9]{0,9}$/.test(input) && Number(input) <= 2147483647;
  const receiptInputValid=/^[1-9][0-9]{0,9}$/.test(receiptInput)&&Number(receiptInput)<=2147483647;
  function loadReceipt(){
    if(!receiptInputValid||!canReceive)return;
    if(receiptId===receiptInput)void receiving.refetch();else setReceiptId(receiptInput);
  }
  function loadOrder() {
    if (!orderInputValid) return;
    if (orderId === input) { if (canPick) void picking.refetch(); if (canShip) void shipping.refetch(); }
    else setOrderId(input);
  }
  return <div className="min-h-0 flex-1 overflow-auto p-4 lg:p-6 space-y-4" data-testid="technical-audit-panel">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-lg font-semibold">Technical audit &amp; system map</h2>
        <p className="text-sm text-muted-foreground">Source inventory, dependency evidence, runtime attempts and owner diagnostics. Technical completion is not proof of business commit.</p></div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => { void catalog.refetch(); void runtime.refetch(); }}>Refresh snapshot</Button>
        <Button onClick={() => downloadAudit("echelon-technical-audit.json", {
          version: 2, exportedAt: new Date().toISOString(),
          catalog: catalogLane, runtime: runtimeLane, catalogObserverComparison,
          orderEvidence: { wmsOrderId: orderId, picking: auditLane(picking, !!orderId, canView && canPick),
            shipment: auditLane(shipping, !!orderId, canView && canShip) },
          receivingEvidence: {receivingOrderId:receiptId,receipt:receiptLane},
          inventoryEvidence: {target:inventoryEvidence.target,variant:inventoryEvidence.lane},
          orderEditEvidence: {operationId:editEvidence.target,edit:editEvidence.lane},
        })}>Download AI evidence (JSON)</Button>
      </div>
    </div>
    <Card><CardHeader><CardTitle>Codebase coverage</CardTitle></CardHeader><CardContent className="space-y-3">
      {catalog.isLoading ? <p>Loading source inventory…</p> : catalog.isError ? <p role="alert">Source catalog unavailable. Verify the build artifact and your permission.</p> : catalog.data && <>
        <div className="flex flex-wrap gap-2"><Badge variant="outline">{catalog.data.workflows.length} business systems</Badge>
          <Badge variant="outline">{catalog.data.modules.length} code modules</Badge><Badge variant="outline">{catalog.data.routes.length} route declarations</Badge>
          <Badge variant="outline">{unknownRoutes} dynamic route declarations</Badge><Badge variant="outline">{catalog.data.clientRoutes.length} client routes</Badge></div>
        <p className="text-sm text-muted-foreground">The map covers every module, but no workflow has completed formal verification. Dynamic or indirect evidence is not inferred. Catalog source: {catalog.data.sourceCommit}.</p>
        {catalog.data.verification
          ? <p className="text-sm text-muted-foreground">Verification obligations mapped to test and model source. This is not an executed test report or deployed acceptance.</p>
          : <p className="text-sm text-muted-foreground">Verification register unavailable in this catalog revision.</p>}
          {catalog.data.modelReceiptManifest && <p className="text-xs text-muted-foreground">Expected checks: {catalog.data.modelReceiptManifest.checks.filter(check=>check.expected==="pass").length} positive models · {catalog.data.modelReceiptManifest.checks.filter(check=>check.expected==="violation").length} deliberate counterexamples. Source hashes are in the JSON; compare the exact CI artifact {catalog.data.modelReceiptManifest.artifactName}. Not an execution result.</p>}
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {catalog.data.workflows.map(row => {
            const verification = catalog.data?.verification?.domains.find(entry => entry.domain === row.domain);
            return <div className="rounded-md border p-3" key={row.domain}>
            <div className="flex flex-wrap justify-between gap-2"><span className="font-medium">{row.domain}</span><Badge variant="outline">Business evidence: {row.status}</Badge></div>
            <p className="text-xs text-muted-foreground">{row.implementationModules.join(", ") || "No dedicated module"}</p>
            <p className="mt-1 text-sm">{row.scope.join(" · ")}</p>
            {row.auditStartingPoints.length > 0 && <details className="mt-2 text-xs"><summary className="cursor-pointer text-muted-foreground">Audit starting points</summary><ul className="mt-1 space-y-1 break-all">{row.auditStartingPoints.map(file => <li key={file}>{file}</li>)}</ul></details>}
            {verification && <details className="mt-2 text-xs space-y-2">
              <summary className="cursor-pointer font-medium">Formal verification · {verification.acceptance === "deferred" ? "Deferred" : "Deployment not verified"}</summary>
              {verification.requirements.map(requirement => <div key={requirement.invariant} className="space-y-1 border-t pt-2">
                <p className="font-medium">{requirement.invariant}</p>
                {requirement.evidence.map(evidence => <div key={evidence.file + evidence.caseName} className="break-all pl-2">
                  <p>{evidence.kind === "bounded_model" ? "Bounded model source" : evidence.kind === "postgres" ? "PostgreSQL test source" : "Unit test source"}: {evidence.caseName}</p>
                  <p className="text-muted-foreground">{evidence.file}</p>
                  {"configuration" in evidence && <p className="text-muted-foreground">{evidence.configuration}</p>}
                </div>)}
                <p className="text-muted-foreground">Remaining proof: {requirement.remainingProof}</p>
              </div>)}
            </details>}
          </div>})}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1"><Label>Inspect module</Label>
            <Select value={module} onValueChange={setModule}><SelectTrigger className="w-56" aria-label="Inspect module"><SelectValue /></SelectTrigger>
              <SelectContent>{[...catalog.data.modules.map(m => m.module), "legacy-routes", "platform"].map(name => <SelectItem value={name} key={name}>{name}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1"><Label htmlFor="technical-route-filter">Filter routes</Label><Input id="technical-route-filter" value={routeFilter} onChange={e => setRouteFilter(e.target.value)} /></div>
        </div>
        {currentModule && <div className="grid gap-3 md:grid-cols-2">
          <div><h3 className="font-medium">Public interfaces &amp; tests</h3><p className="text-sm text-muted-foreground">{currentModule.sourceFiles} source files · {currentModule.tests.unit} unit / {currentModule.tests.integration} integration / {currentModule.tests.other} other test files</p>
            <ul className="mt-2 space-y-1 text-xs break-all">{currentModule.publicInterfaces.map(file => <li key={file}>{file}</li>)}</ul></div>
          <div><h3 className="font-medium">Direct module dependencies</h3><ul className="mt-2 space-y-1 text-sm">{currentModule.dependencies.map(dep => <li key={dep.module}>{dep.module} · {dep.references} import reference{dep.references === 1 ? "" : "s"}</li>)}</ul></div>
        </div>}
        <details className="text-sm"><summary className="font-medium cursor-pointer">Client route and access inventory ({catalog.data.clientRoutes.length})</summary>
          <div className="mt-2 max-h-80 overflow-auto divide-y rounded-md border">
            {catalog.data.clientRoutes.map((route, i) => <div className="p-2" key={i}>
              <p className="font-medium break-all">{route.template ?? "(dynamic or fallback route)"}</p><p className="text-xs text-muted-foreground break-all">{route.components.map(c => c.source ?? c.name).join(", ")} · {route.permissionHints.join(", ") || "Review UI guard"}</p>
            </div>)}
          </div>
        </details>
        <h3 className="font-medium">HTTP declaration inventory ({routes.length})</h3>
        <p className="text-xs text-muted-foreground">Search paths, files, middleware names or capabilities. Direct syntax only; mounted, wrapper and handler-internal guards require review. Full inventory included in JSON.</p>
        <div className="max-h-80 overflow-auto divide-y rounded-md border">
          {routes.slice(0, 100).map((route, i) => <div className="p-2 text-sm" key={`${route.file}:${route.method}:${route.template}:${i}`}>
            <p className="font-medium break-all">{route.method} {route.template ?? (route.templateReference ? `(dynamic: ${route.templateReference})` : "(dynamic declaration)")}</p>
            <p className="text-xs text-muted-foreground break-all">{route.file} · {route.permissionHints.join(", ") || "Review middleware chain"}</p>
            {route.middlewareDeclarations && <p className="text-xs text-muted-foreground break-all">Direct middleware: {route.middlewareDeclarations.length ? route.middlewareDeclarations.map(entry => {
              const label = entry.name ?? `(${entry.shape})`;
              if (!entry.capability) return label;
              const {mode, grants, unresolved, argumentReferences} = entry.capability;
              return `${label} (${mode}: ${[...grants, ...(unresolved ? [`unresolved arguments${argumentReferences.length ? `: ${argumentReferences.join(", ")}` : ""}`] : [])].join(mode === "any" ? " or " : ", ")})`;
            }).join(" → ") : "None listed; review mounted and handler-level guards."}</p>}
          </div>)}
          {routes.length === 0 && <p className="p-2 text-sm text-muted-foreground">No matching declarations.</p>}
        </div>
      </>}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Runtime evidence</CardTitle></CardHeader><CardContent className="space-y-3">
      {runtime.isLoading ? <p>Loading runtime snapshot…</p> : runtime.isError ? <p role="alert">Runtime evidence unavailable.</p> : runtime.data && <>
        <p className="text-sm text-muted-foreground">Current web process since {new Date(runtime.data.since).toLocaleString()}. Not a cluster-wide or durable history. Release {runtime.data.observer.releaseVersion} · commit {runtime.data.observer.sourceCommit}.</p>
        <p className="text-xs text-muted-foreground">Catalog/observer revision: {catalogObserverComparison} · Observer source: {runtime.data.observer.sourceCommitProvenance ?? "unknown"} · Packaged/runtime metadata: {runtime.data.observer.packagedRuntimeComparison ?? "unknown"}.</p>
        <div className="flex flex-wrap gap-2"><Badge variant="outline">{runtime.data.groups.length} observed groups</Badge><Badge variant="outline">{runtime.data.registeredJobs.length} registered jobs in process</Badge><Badge variant="outline">{runtime.data.overflowAttempts} overflow attempts</Badge><Badge variant="outline">{runtime.data.logBackpressureSkips} log backpressure skips</Badge></div>
        <div className="divide-y rounded-md border max-h-72 overflow-auto">{groups.map(group => <div className="p-2 text-sm" key={`${group.kind}:${group.name}`}><p className="font-medium break-all">{group.name}</p><p className="text-xs text-muted-foreground">Completed {group.completed} · Rejected {group.rejected} · Failed {group.failed} · Disconnected {group.disconnected} · Max {group.maxDurationMs} ms</p></div>)}
          {groups.length === 0 && <p className="text-sm text-muted-foreground p-2">No attempts observed in this process.</p>}</div>
        <details className="text-sm"><summary className="font-medium cursor-pointer">Registered background jobs ({runtime.data.registeredJobs.length})</summary>
          <p className="mt-2 text-xs text-muted-foreground">Registry and worker-wrapper observations are separate process-local evidence. Nested observations may describe the same work; do not add their counts. Wrapper completion is not proof of business recovery. Durable last-success history is not queried here.</p>
          <div className="mt-2 divide-y rounded-md border max-h-72 overflow-auto">{runtime.data.registeredJobs.map(job => {
            const localOutcome = job.lastOutcome === "never_run" || job.lastOutcome === "not_observed_in_process"
              ? "not observed in this process" : job.lastOutcome;
            return <div className="p-2" key={job.name}>
              <p className="font-medium break-all">{job.name}{job.disabled ? " · disabled" : job.lockHeldInProcess ? " · advisory lock held in this process" : ""}</p>
              <p className="text-xs text-muted-foreground">Registry: {job.inFlight ? "running" : localOutcome} · Last local completion {job.lastCompletedAt ?? "not observed"} · Runs {job.runCount} · Errors {job.errorCount} · Lock skips {job.skippedLockHeldCount}</p>
              {job.workerObservations?.length ? job.workerObservations.map(({source,group}) => <div key={source} className="mt-1 text-xs break-all">
                <p>{source === "advisory_lock_wrapper" ? "Advisory lock wrapper" : "Named worker"} ({group.name}): completed {group.completed} · failed {group.failed} · rejected {group.rejected} · disconnected {group.disconnected}</p>
                <p className="text-muted-foreground">Latest terminal observation {group.latestOutcome ?? "unknown"} at {group.latestObservedAt ?? "unknown"} · Last observed completion {group.lastCompletedObservedAt ?? "not observed"} · Last non-success {group.lastNonSuccessObservedAt ?? "not observed"}</p>
              </div>) : <p className="mt-1 text-xs text-muted-foreground">No linked worker attempts retained in this process.</p>}
            </div>;
          })}</div>
        </details>
        <h3 className="font-medium">Recent non-success attempts</h3>
        <div className="divide-y rounded-md border max-h-72 overflow-auto">{runtime.data.recentNonSuccess.slice(0, 25).map((event, i) => <div className="p-2 text-sm" key={i}><p className="font-medium break-all">{event.name} · {event.outcome} {event.status ?? ""}</p><p className="text-xs text-muted-foreground break-all">{event.observedAt} · Correlation {event.correlationId ?? "unavailable"}</p></div>)}
          {runtime.data.recentNonSuccess.length === 0 && <p className="text-sm text-muted-foreground p-2">No non-success attempts retained in this process.</p>}</div>
      </>}
    </CardContent></Card>
    {(canPick || canShip) && <Card><CardHeader><CardTitle>Exact WMS order evidence</CardTitle></CardHeader><CardContent className="space-y-3">
      <p className="text-sm text-muted-foreground">Use the internal WMS ID, not the display order number. Read-only snapshots do not retry or release anything; inspect every linked partition separately.</p>
      <form className="flex flex-wrap gap-2 items-end" onSubmit={e => {e.preventDefault(); loadOrder();}}>
        <div className="space-y-1"><Label htmlFor="technical-wms-order-id">WMS order ID</Label>
          <Input id="technical-wms-order-id" inputMode="numeric" value={input} onChange={e => setInput(e.target.value)} /></div>
        <Button type="submit" disabled={!orderInputValid}>Inspect order</Button>
      </form>
      {orderId && <div className="space-y-2">
        <p className="font-medium">WMS #{orderId}</p>
        {canPick && (picking.isFetching ? <p>Loading picking receipts…</p> : picking.isError ? <p role="alert">Picking evidence unavailable.</p> : picking.data && <div className="space-y-1"><h3 className="font-medium">Picking &amp; replenishment</h3>
          <p className="text-xs text-muted-foreground">Snapshot {picking.data.observedAt} · {picking.data.replenishment.length} task records · {picking.data.replenTriggers.length} trigger records</p>
          <p className="text-xs text-muted-foreground">{Object.entries(picking.data.coverage).map(([k,v]) => `${k}: ${v}`).join(" · ")}</p>
          {picking.data.commands.map(command => <div key={command.operationId} className="rounded-md border p-2 text-sm break-all">{command.operationId} · {command.commandState} · {command.stockEvidence} · {command.followupState}</div>)}
          {picking.data.foundStockAdjustments?.map(adjustment=><div key={adjustment.transactionId} className="rounded-md border p-2 text-sm break-all">Found-stock adjustment {adjustment.transactionId} · {adjustment.operationId} · variant {adjustment.variantId} · bin {adjustment.locationId} · {adjustment.quantityBefore} → {adjustment.quantityAfter} (+{adjustment.quantityDelta}) · {adjustment.voided ? "Voided" : adjustment.quantityReceiptLinked ? "Quantity receipt linked" : "Receipt link unverified"}</div>)}
          {picking.data.shortPickCountReviews?.map(review=><div key={review.logId} className="rounded-md border p-2 text-sm break-all">
            Short Pick count review · {review.operationId} · variant {review.variantId} · bin {review.locationId} · recorded system quantity {review.systemQtyAtReview} · {review.countRequestStatusAtReview === "queued" ? `Count ${review.cycleCountId} requested` : "Count not queued at review"} · No physical count or stock adjustment recorded by this review · {review.recordedAt}
          </div>)}
          {picking.data.shortPickCountReviews && picking.data.shortPickCountReviews.length > 0 && <p className="text-xs text-muted-foreground">Count request status is historical; this snapshot does not verify the current cycle count status or other stock movements.</p>}
          {picking.data.commands.length === 0 && <p className="text-sm text-muted-foreground">No retained command evidence; not proof of no stock activity.</p>}</div>)}
        {canShip && (shipping.isFetching ? <p>Loading shipment review evidence…</p> : shipping.isError ? <p role="alert">Shipment evidence unavailable.</p> : shipping.data && <div className="space-y-1"><h3 className="font-medium">Shipment review</h3>
          <p className="text-sm">{shipping.data.order ? `${shipping.data.order.status} · manual hold ${shipping.data.order.manualHold ? "yes" : "no"} · edit lock ${shipping.data.order.editLocked ? "yes" : "no"}` : "Order not found"}</p>
          {shipping.data.truncated && <p role="alert">Shipment history truncated.</p>}
          {shipping.data.shipments.map(shipment => <div key={shipment.id} className="rounded-md border p-2 text-sm break-all">Shipment {shipment.id} · {shipment.status} · {shipment.shippingEngine ?? "unassigned"} · {shipment.requiresReview ? shipment.reviewReason ?? "Review required" : "No review flag"} · Held {shipment.held ? "yes" : "no"} · Tracking {shipment.hasTracking ? "yes" : "no"} · Shipped {shipment.hasShipped ? "yes" : "no"}</div>)}</div>)}
      </div>}
    </CardContent></Card>}
    {canReceive && <Card><CardHeader><CardTitle role="heading" aria-level={3}>Exact receiving receipt evidence</CardTitle></CardHeader><CardContent className="space-y-3">
      <p className="text-sm text-muted-foreground">Use the internal receiving order ID. Physical receipt, stock movement and cost attempts are separate evidence; inspecting the receipt cannot post or retry anything.</p>
      <form className="flex flex-wrap gap-2 items-end" onSubmit={e=>{e.preventDefault();loadReceipt();}}>
        <div className="space-y-1"><Label htmlFor="technical-receipt-id">Receiving order ID</Label>
          <Input id="technical-receipt-id" inputMode="numeric" value={receiptInput} onChange={e=>setReceiptInput(e.target.value)}/></div>
        <Button type="submit" disabled={!receiptInputValid}>Inspect receipt</Button>
      </form>
      {receiptId && <div className="space-y-2">
        <p className="font-medium">Receiving #{receiptId}</p>
        {receiptLane.status==="loading" ? <p>Loading receiving evidence…</p> : receiptLane.status==="not_found" ? <p role="alert">Receipt not found.</p> :
         receiptLane.status==="not_authorized" ? <p role="alert">Receiving evidence not authorized.</p> :
         receiptLane.status==="unavailable" ? <p role="alert">Receiving evidence unavailable.</p> : receiptLane.data && <>
          <p className="text-sm">Receipt {receiptLane.data.receipt.status}; closed {receiptLane.data.receipt.closedAt??"not recorded"}.</p>
          <p className="text-xs text-muted-foreground">Snapshot {receiptLane.data.observedAt} · {Object.entries(receiptLane.data.coverage).map(([key,value])=>`${key}: ${value}`).join(" · ")}</p>
          <h3 className="font-medium">Recorded receipt lines</h3>
          {receiptLane.data.lines.map(line=><div key={line.lineId} className="rounded-md border p-2 text-sm break-all">
            Line {line.lineId} · variant {line.variantId??"unresolved"} · expected {line.expectedVariantQuantity} · received {line.receivedVariantQuantity} · damaged {line.damagedVariantQuantity} · reversed {line.reversedVariantQuantity} · {line.receivedBasePieces??"unknown"} received base pieces
          </div>)}
          <h3 className="font-medium">Exact linked stock movements</h3>
          {receiptLane.data.movements.map(movement=><div key={movement.transactionId} className="rounded-md border p-2 text-sm break-all">
            Transaction {movement.transactionId} · line {movement.lineId} · {movement.kind} · variant quantity {movement.variantQuantityDelta} · lot {movement.lotId??"unlinked"} · {movement.voided?"Voided":"Not voided"}
          </div>)}
          {receiptLane.data.movements.length===0 && <p className="text-sm text-muted-foreground">No linked movements returned; not proof of no inventory change.</p>}
          {receiptLane.data.unlinkedMovementObserved && <p role="alert">Unlinked legacy movement exists; line attribution is not covered.</p>}
          {receiptLane.data.inconsistentMovementLinkObserved && <p role="alert">Conflicting receipt and line linkage exists; exact stock evidence is partial.</p>}
          <h3 className="font-medium">Cost request evidence</h3>
          {receiptLane.data.costRequests.map(request=><div key={request.requestId} className="rounded-md border p-2 text-sm break-all">
            Request {request.requestId} · PO line {request.purchaseOrderLineId} · {request.recordedState} · attempt {request.latestAttemptId??"not recorded"}
          </div>)}
          {receiptLane.data.costRequests.length===0 && <p className="text-sm text-muted-foreground">No cost requests returned; not proof of valuation completion.</p>}
        </>}
      </div>}
    </CardContent></Card>}
    {canInventory && <VariantInventoryEvidenceCard state={inventoryEvidence}/>}
    {canEditEvidence && <OrderEditEvidenceCard state={editEvidence}/>}
    {catalog.data && <p className="text-xs text-muted-foreground">{catalog.data.limitations.join(" ")}</p>}
  </div>;
}
