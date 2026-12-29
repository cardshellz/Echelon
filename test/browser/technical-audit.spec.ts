import { expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";

async function mount(page: Page, technical: boolean, controlTowerView = true, receiving = false, inventory = true, edit = false, shipments = true) {
  const requests: string[] = [], writes: string[] = [];
  await page.routeWebSocket("**/ws", socket => socket.close());
  await page.route("**/__technical-audit**", route => route.fulfill({contentType:"text/html",
    body:`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script></head>
      <body><div id="root"></div><script type="module" src="/@fs/${resolve("test/browser/fixtures/technical-audit-harness.tsx").replaceAll("\\", "/")}"></script></body></html>`}));
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    requests.push(path);
    if (request.method() !== "GET") { writes.push(path); return route.fulfill({status:405}); }
    const zero = {attention:0,inProgress:0,waiting:0,resolved:0};
    const domains = {oms:0,wms:0,shipping:0,inventory:0,procurement:0};
    const payloads: Record<string, unknown> = {
      "/api/warehouse-holds": { total: 0, overdue: 0, rows: [] },
      "/api/auth/me": staffAuthorityFixture({user:{id:"audit-user",username:"audit",role:"admin"},permissions:[...(controlTowerView ? ["operations:view"] : []), ...(technical ? ["operations:view_technical","orders:view","picking:view",...(inventory ? ["inventory:view"] : []),...(shipments ? ["shipments:view"] : []),...(edit ? ["orders:edit"] : []), ...(receiving ? ["purchasing:view"] : [])] : [])],systemRoles:["admin"]}),
      "/api/operations/control-tower/v2/groups": {generatedAt:"2026-12-22T00:00:00Z",totalGroups:0,totalAffectedRecords:0,viewCounts:zero,viewAffectedRecords:zero,domainCounts:domains,domainAffectedRecords:domains,groups:[],nextCursor:null},
      "/api/operations/control-tower/v2/flow-overview": {status:"pending",stale:false,staleAfterMinutes:10,snapshot:null,lastAttempt:null},
      "/api/operations/control-tower/v2/sources": {generatedAt:"2026-12-22T00:00:00Z",staleAfterMinutes:10,sources:[]},
      "/api/operations/technical-audit/catalog": {version:1,sourceCommit:"abc1234",workflows:[{owner:"orders",domain:"WMS Fulfillment",status:"pilot",scope:["picking"],implementationModules:["orders"],auditStartingPoints:["server/modules/orders/audit.ts"]}],
        verification:{version:1,evidenceScope:"Source references only.",domains:[{domain:"WMS Fulfillment",acceptance:"not_verified",
          requirements:[{invariant:"Old picker cannot commit after assignment release.",remainingProof:"Connected handheld acceptance.",
            evidence:[{kind:"bounded_model",file:"verification/warehouse-recovery/AssignmentFence.tla",caseName:"NoStaleCommit",configuration:"verification/warehouse-recovery/AssignmentFence.cfg"}]}]}]},
        modelReceiptManifest:{version:1,scope:"expected_results_not_execution",artifactName:"bounded-model-receipt",checks:[
          {model:"verification/warehouse-recovery/AssignmentFence.tla",configuration:"verification/warehouse-recovery/AssignmentFence.cfg",expected:"pass",modelSha256:"a".repeat(64),configurationSha256:"b".repeat(64)},
          {model:"verification/warehouse-recovery/AssignmentFence.tla",configuration:"verification/warehouse-recovery/assignment-ignore.cfg",expected:"violation",invariant:"NoStaleCommit",modelSha256:"a".repeat(64),configurationSha256:"c".repeat(64)}]},
        modules:[{module:"orders",domains:["WMS Fulfillment"],sourceFiles:12,tests:{unit:2,integration:3,other:0},dependencies:[{module:"wms",references:2,interfaces:[]}],publicInterfaces:["server/modules/orders/index.ts"]}],
        routes:[{owner:"orders",file:"server/modules/orders/route.ts",method:"POST",template:"/api/picking/orders/:id/claim",permissionHints:["orders:claim"],middlewareDeclarations:[{shape:"call",name:"requirePermission",capability:{mode:"single",grants:["orders:claim"],unresolved:false,argumentReferences:[]}}]},
          {owner:"orders",file:"server/modules/orders/settings.ts",method:"GET",template:"/api/settings/order-combining",permissionHints:[],middlewareDeclarations:[{shape:"call",name:"requireAnyPermission",capability:{mode:"any",grants:["picking:view","orders:view"],unresolved:true,argumentReferences:["EXTRA_GRANTS"]}}]}],clientRoutes:[],jobs:[],standaloneJobs:[],limitations:[],coverageRule:"Not formally verified."},
      "/api/operations/technical-audit/runtime": {scope:"current_web_process_only",since:"2026-12-22T00:00:00Z",observer:{sourceCommit:"abc1234",releaseVersion:"v1"},registeredJobs:[],groups:[],
        overflowAttempts:0,logBackpressureSkips:0,recentNonSuccess:[{kind:"http",name:"POST /api/picking/orders/:id/claim",correlationId:"00000000-0000-4000-8000-000000000001",outcome:"rejected",status:409,durationMs:4,observedAt:"2026-12-22T00:00:00Z"}]},
      "/api/operations/diagnostics/picking/212875": {observedAt:"2026-12-22T00:00:00Z",coverage:{legacy:"not_covered"},commands:[{operationId:"operation-1",commandState:"committed",stockEvidence:"canonical_movements",followupState:"pending"},
        {operationId:"operation-stock",commandState:"not_committed_as_of_snapshot",stockEvidence:"not_covered",followupState:"not_started_or_unconfirmed"}],replenishment:[],replenTriggers:[],
        foundStockAdjustments:[{operationId:"operation-stock",transactionId:44,orderItemId:1,variantId:2,locationId:3,quantityDelta:2,quantityBefore:20,quantityAfter:22,quantityReceiptLinked:true,voided:false}],
        shortPickCountReviews:[{logId:45,operationId:"operation-1",orderItemId:1,variantId:2,locationId:3,systemQtyAtReview:25,observation:"line_shortage_not_physical_count",stockAdjustmentApplied:false,countRequestStatusAtReview:"queued",cycleCountId:17,countDeduplicated:false,recordedAt:"2026-12-22T00:00:00Z"}]},
      "/api/oms/ops/wms-orders/212875/shipment-review": {found:true,order:{status:"ready",manualHold:false,editLocked:true},shipments:[{id:300,status:"queued",held:false,requiresReview:true,reviewReason:"shipstation_push_retry_exhausted",shippingEngine:"shipstation",hasTracking:false,hasShipped:false}],truncated:false},
    };
    return route.fulfill({json:payloads[path] ?? []});
  });
  await page.goto("/__technical-audit");
  await expect(page.getByRole("heading",{name:"Operations Control Tower"})).toBeVisible();
  return {requests,writes};
}
test("Control Tower opens the hold queue from its summary without loading technical evidence", async ({page}) => {
  const state = await mount(page, true);
  await page.getByRole("button", { name: /Holds & exceptions.*0 overdue/ }).click();
  await expect(page.getByText("No active holds.", { exact: true })).toBeVisible();
  expect(state.requests).not.toContain("/api/operations/technical-audit/catalog");
  expect(state.writes).toEqual([]);
});

test("Control Tower omits hold counts and requests without order access", async ({page}) => {
  const state = await mount(page, false);
  await expect(page.getByRole("button", { name: /Holds & exceptions/ })).toHaveCount(0);
  expect(state.requests).not.toContain("/api/warehouse-holds");
});

test("Control Tower exposes read-only source map, request evidence and exact order diagnosis", async ({page}) => {
  const state = await mount(page, true);
  expect(state.requests).not.toContain("/api/operations/technical-audit/catalog");
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByText("1 code modules")).toBeVisible();
  await expect(page.getByText("WMS Fulfillment",{exact:true})).toBeVisible();
  await page.getByText("Formal verification · Deployment not verified",{exact:true}).click();
  await expect(page.getByText("Old picker cannot commit after assignment release.")).toBeVisible();
  await expect(page.getByText("Remaining proof: Connected handheld acceptance.")).toBeVisible();
  await expect(page.getByText("Expected checks: 1 positive models · 1 deliberate counterexamples",{exact:false})).toBeVisible();
  const catalogExport=(await downloadedEvidence(page)).catalog.data;
  expect(catalogExport.modelReceiptManifest).toMatchObject({scope:"expected_results_not_execution",checks:[{expected:"pass",modelSha256:"a".repeat(64)},{expected:"violation",invariant:"NoStaleCommit"}]});
  const register=catalogExport.verification;
  expect(register.domains[0]).toMatchObject({acceptance:"not_verified",requirements:[{evidence:[{kind:"bounded_model",caseName:"NoStaleCommit"}]}]});

  await page.getByLabel("Filter routes").fill("EXTRA_GRANTS");
  await expect(page.getByText("GET /api/settings/order-combining", {exact:true})).toBeVisible();
  await expect(page.getByText("requireAnyPermission (any: picking:view or orders:view or unresolved arguments: EXTRA_GRANTS)", {exact:false})).toBeVisible();
  await page.getByLabel("Filter routes").fill("orders:claim");
  await expect(page.getByText("POST /api/picking/orders/:id/claim", {exact:true}).first()).toBeVisible();
  await expect(page.getByText("GET /api/settings/order-combining", {exact:true})).toHaveCount(0);
  await page.getByLabel("Filter routes").clear();
  await expect(page.getByText("Current web process since", {exact:false})).toBeVisible();
  await expect(page.getByText("00000000-0000-4000-8000-000000000001",{exact:false})).toBeVisible();
  await page.getByLabel("WMS order ID").fill("212875");
  await page.getByRole("button",{name:"Inspect order"}).click();
  await expect(page.getByText("shipstation_push_retry_exhausted",{exact:false})).toBeVisible();
  await expect(page.getByText("operation-1 · committed · canonical_movements · pending",{exact:true})).toBeVisible();
  await expect(page.getByText("operation-stock · not_committed_as_of_snapshot",{exact:false})).toBeVisible();
  await expect(page.getByText("Found-stock adjustment 44",{exact:false})).toContainText("20 → 22 (+2)");
  const shortReview=page.getByText("Short Pick count review",{exact:false});
  await expect(shortReview).toContainText("recorded system quantity 25");
  await expect(shortReview).toContainText("Count 17 requested");
  await expect(shortReview).toContainText("No physical count or stock adjustment recorded by this review");
  await expect(page.getByText("Count request status is historical",{exact:false})).toBeVisible();
  await expect(page.getByRole("button",{name:"Download AI evidence (JSON)"})).toBeEnabled();
  const evidence=(await downloadedEvidence(page)).orderEvidence.picking.data;
  expect(evidence.foundStockAdjustments[0]).toMatchObject({transactionId:44,quantityReceiptLinked:true});
  expect(evidence.shortPickCountReviews[0]).toMatchObject({logId:45,systemQtyAtReview:25,countRequestStatusAtReview:"queued",cycleCountId:17,stockAdjustmentApplied:false});
  expect(state.writes).toEqual([]);
});

test("technical audit is hidden and never fetched without technical permission", async ({page}) => {
  const state = await mount(page, false);
  await expect(page.getByRole("button",{name:"Technical Audit"})).toHaveCount(0);
  expect(state.requests.some(path => path.includes("/technical-audit/"))).toBe(false);
});

test("an incomplete technical grant does not expose a dead-end Audit button or fetch evidence", async ({page}) => {
  const state = await mount(page, true, false);
  await expect(page.getByRole("button",{name:"Technical Audit"})).toHaveCount(0);
  expect(state.requests.some(path => path.includes("/technical-audit/") || path.includes("/diagnostics/picking/"))).toBe(false);
});

async function downloadedEvidence(page: Page) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button",{name:"Download AI evidence (JSON)"}).click();
  const download = await pending;
  return JSON.parse(await readFile((await download.path())!, "utf8"));
}

test("AI evidence distinguishes missing, loading, denied, empty and failed refresh without stale payload", async ({page}) => {
  await mount(page, true);
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByText("1 code modules")).toBeVisible();
  expect((await downloadedEvidence(page)).orderEvidence.picking.status).toBe("not_requested");
  let pending = true;
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => {release = resolve;});
  await page.route("**/api/operations/diagnostics/picking/212875", async route => {
    if (pending) await gate;
    await route.fulfill({json:{observedAt:"2026-12-22T00:00:00Z",coverage:{legacy:"not_covered"},commands:[],replenishment:[],replenTriggers:[]}});
  });
  await page.route("**/api/oms/ops/wms-orders/212875/shipment-review", route => route.fulfill({status:403,body:"synthetic-private-denial"}));
  await page.getByLabel("WMS order ID").fill("212875");
  await page.getByRole("button",{name:"Inspect order"}).click();
  await expect(page.getByText("Loading picking receipts…")).toBeVisible();
  await expect(page.getByText("Shipment evidence unavailable.")).toBeVisible();
  const loading = await downloadedEvidence(page);
  expect(loading.orderEvidence.picking).toMatchObject({status:"loading",data:null});
  expect(loading.orderEvidence.shipment).toMatchObject({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
  expect(JSON.stringify(loading)).not.toContain("synthetic-private-denial");
  pending = false; release();
  await expect(page.getByText("No retained command evidence",{exact:false})).toBeVisible();
  const empty = await downloadedEvidence(page);
  expect(empty.orderEvidence.picking).toMatchObject({status:"observed",data:{commands:[]}});
  expect(empty.orderEvidence.picking.lastSuccessfulReadAt).toBeTruthy();
  await page.route("**/api/operations/diagnostics/picking/212875", route => route.fulfill({status:503,body:"synthetic-private-timeout"}));
  await page.getByRole("button",{name:"Inspect order"}).click();
  await expect(page.getByText("Picking evidence unavailable.")).toBeVisible();
  const failed = await downloadedEvidence(page);
  expect(failed.orderEvidence.picking).toMatchObject({status:"unavailable",data:null,lastSuccessfulReadAt:empty.orderEvidence.picking.lastSuccessfulReadAt});
  expect(JSON.stringify(failed)).not.toContain("synthetic-private-timeout");
  await page.route("**/api/operations/diagnostics/picking/212875", route => route.fulfill({status:403,body:"synthetic-private-denial"}));
  await page.getByRole("button",{name:"Inspect order"}).click();
  await expect.poll(async () => (await downloadedEvidence(page)).orderEvidence.picking.status).toBe("not_authorized");
  const denied = await downloadedEvidence(page);
  expect(denied.orderEvidence.picking).toMatchObject({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
});

test("receiving evidence is exact, read only, scoped, and does not export stale results", async ({page}) => {
  const requests = await mount(page, true, true, true);
  const endpoint = "**/api/operations/diagnostics/receiving/50";
  await page.route(endpoint, route => route.fulfill({json:{
    schemaVersion:1,workflow:"procurement.receiving",observedAt:"2026-12-22T00:00:00Z",observerBuild:{sourceCommit:"abc1234",releaseVersion:"v1"},
    receipt:{id:50,status:"closed",closedAt:"2026-12-22T00:00:00Z"},lines:[{lineId:60,variantId:10,expectedVariantQuantity:525,receivedVariantQuantity:525,damagedVariantQuantity:0,reversedVariantQuantity:0,receivedBasePieces:"525000"}],
    movements:[{transactionId:90,lineId:60,kind:"receipt",variantQuantityDelta:525,lotId:500,voided:false}],
    costRequests:[{requestId:"9007199254740993",purchaseOrderLineId:101,latestAttemptId:"9007199254740998",recordedState:"applied"}],
    unlinkedMovementObserved:true,coverage:{legacyUnlinkedMovements:"not_covered",supplierCostValuation:"not_covered"}
  }}));
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByText("1 code modules")).toBeVisible();
  expect((await downloadedEvidence(page)).receivingEvidence.receipt.status).toBe("not_requested");
  await page.getByLabel("Receiving order ID").fill("50");
  await page.getByRole("button",{name:"Inspect receipt"}).click();
  await expect(page.getByText("525000 received base pieces",{exact:false})).toBeVisible();
  await expect(page.getByText("Unlinked legacy movement exists",{exact:false})).toBeVisible();
  await expect(page.getByText("Request 9007199254740993",{exact:false})).toContainText("applied");
  expect((await downloadedEvidence(page)).receivingEvidence.receipt).toMatchObject({status:"observed",data:{receipt:{id:50},costRequests:[{requestId:"9007199254740993",recordedState:"applied"}]}});
  await page.route(endpoint, route => route.fulfill({status:404,body:"synthetic-private-not-found"}));
  await page.getByRole("button",{name:"Inspect receipt"}).click();
  await expect(page.getByText("Receipt not found.")).toBeVisible();
  expect((await downloadedEvidence(page)).receivingEvidence.receipt).toMatchObject({status:"not_found",data:null});
  await page.route(endpoint, route => route.fulfill({status:403,body:"synthetic-private-denial"}));
  await page.getByRole("button",{name:"Inspect receipt"}).click();
  await expect(page.getByText("Receiving evidence not authorized.")).toBeVisible();
  const denied = await downloadedEvidence(page);
  expect(denied.receivingEvidence.receipt).toMatchObject({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
  expect(JSON.stringify(denied)).not.toContain("synthetic-private");
  expect(requests.writes).toEqual([]);
});

test("technical permission alone does not expose receiving data without purchasing", async ({page}) => {
  const state = await mount(page, true);
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByRole("heading",{name:"Exact receiving receipt evidence"})).toHaveCount(0);
  expect(state.requests.some(path => path.includes("/diagnostics/receiving/"))).toBe(false);
});

test("variant inventory evidence distinguishes materialized balances, mode, claims and unavailable refresh", async ({page}) => {
  const requests=await mount(page,true);
  const endpoint="**/api/operations/diagnostics/inventory/50/10";
  await page.route(endpoint,route=>route.fulfill({json:{
    schemaVersion:1,variantId:50,warehouseId:10,observedAt:"2026-12-22T00:00:00Z",observerBuild:{sourceCommit:"abc1234",releaseVersion:"v1"},
    authority:{authority:"canonical",liveAllocator:"inventory_exposure",revision:"9007199254740993",activationRunId:"9007199254740994"},
    levels:[{levelId:100,locationId:1,locationType:"pick",onHand:20,reserved:3,picked:2,packed:1,backorder:0,pickable:true,countFrozen:true}],
    lots:[{lotId:200,locationId:1,status:"active",onHand:20,reserved:3,picked:2,packed:1,costProvisional:true,costPrecisionVersion:1}],
    outstandingClaimResources:[{resourceId:"9007199254741010",claimId:"9007199254741001",claimStatus:"active",levelId:100,locationId:1,claimed:"8",released:"2",consumed:"3",remaining:"3"}],
    lotAllocations:[{allocationId:"9007199254741020",resourceId:"9007199254741010",lotId:200,remaining:"3"}],
    recentMovements:[{transactionId:300,kind:"pick",variantDelta:-2,reservedDelta:-2,voided:false}],
    coverage:{levels:"bounded_snapshot",lots:"bounded_snapshot",currentATP:"not_covered",valuationAmounts:"not_covered"}
  }}));
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByText("1 code modules")).toBeVisible();
  expect((await downloadedEvidence(page)).inventoryEvidence.variant.status).toBe("not_requested");
  await page.getByLabel("Inventory variant ID").fill("50");
  await page.getByLabel("Inventory warehouse ID").fill("10");
  await page.getByRole("button",{name:"Inspect inventory"}).click();
  await expect(page.getByText("Runtime authority canonical",{exact:false})).toBeVisible();
  await expect(page.getByText("Level 100",{exact:false}).first()).toContainText("on hand 20");
  await expect(page.getByText("Lot 200",{exact:false}).first()).toContainText("provisional cost");
  await expect(page.getByText("Resource 9007199254741010",{exact:false}).first()).toContainText("remaining 3");
  expect((await downloadedEvidence(page)).inventoryEvidence.variant).toMatchObject({status:"observed",data:{variantId:50,warehouseId:10,authority:{revision:"9007199254740993"},coverage:{currentATP:"not_covered"}}});
  await page.route(endpoint,route=>route.fulfill({status:503,body:"synthetic-private-unavailable"}));
  await page.getByRole("button",{name:"Inspect inventory"}).click();
  await expect(page.getByText("Inventory evidence unavailable.")).toBeVisible();
  expect((await downloadedEvidence(page)).inventoryEvidence.variant).toMatchObject({status:"unavailable",data:null});
  await page.route(endpoint,route=>route.fulfill({status:403,body:"synthetic-private-denied"}));
  await page.getByRole("button",{name:"Inspect inventory"}).click();
  await expect(page.getByText("Inventory evidence not authorized.")).toBeVisible();
  const denied=await downloadedEvidence(page);
  expect(denied.inventoryEvidence.variant).toMatchObject({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
  expect(JSON.stringify(denied)).not.toContain("synthetic-private");
  expect(requests.writes).toEqual([]);
});

test("technical audit without inventory capability does not expose variant evidence",async({page})=>{
  const requests=await mount(page,true,true,false,false);
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByRole("heading",{name:"Exact variant inventory evidence"})).toHaveCount(0);
  expect(requests.requests.some(path=>path.includes("/diagnostics/inventory/"))).toBe(false);
});

const editReference="00000000-0000-4000-8000-000000000101";
test("exact order edit diagnostic shows recorded hold ownership without inferring provider acceptance",async({page})=>{
  const state=await mount(page,true,true,false,true,true);
  const endpoint=`**/api/operations/diagnostics/order-edit/${editReference}`;
  await page.route(endpoint,route=>route.fulfill({json:{schemaVersion:1,observedAt:"2026-12-22T00:00:00Z",observerBuild:{sourceCommit:"abc1234",releaseVersion:"v1"},
    operation:{operationId:editReference,omsOrderId:"9007199254740993",status:"review_required",version:7,createdAt:"2026-12-22T00:00:00Z",updatedAt:"2026-12-22T00:00:00Z",documentStatusMatches:false,commitIntentRecorded:true,refundIntentRecorded:true,providerSnapshotRecorded:true,errorCode:"ORDER_EDIT_SHIPMENT_NOT_EDITABLE",paidProjection:"same_operation"},
    currentWarehouseLocks:[{wmsOrderId:11,warehouseId:1,status:"ready",manualHold:false}],providerHoldReceipts:[{shipmentId:31,wasHeldBeforeEdit:true,releasedAt:null}],
    coverage:{currentWarehouseLocks:"bounded_snapshot",providerHoldReceipts:"bounded_snapshot",externalProviderAcceptance:"not_covered",currentCommercialContents:"not_covered",financialSettlement:"not_covered"}}}));
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByRole("heading",{name:"Exact order-edit evidence"})).toBeVisible();
  expect((await downloadedEvidence(page)).orderEditEvidence.edit.status).toBe("not_requested");
  await expect(page.getByRole("button",{name:"Inspect edit operation"})).toBeDisabled();
  await page.getByLabel("Order edit operation reference").fill(editReference);
  await page.getByRole("button",{name:"Inspect edit operation"}).click();
  await expect(page.getByText("Recorded status: review_required",{exact:false})).toBeVisible();
  await expect(page.getByText("WMS order 11 · ready · no manual hold")).toBeVisible();
  await expect(page.getByText("Shipment 31 · already held before edit · no release recorded")).toBeVisible();
  await expect(page.getByText("Stored document status disagrees",{exact:false})).toBeVisible();
  expect((await downloadedEvidence(page)).orderEditEvidence.edit).toMatchObject({status:"observed",data:{operation:{omsOrderId:"9007199254740993",errorCode:"ORDER_EDIT_SHIPMENT_NOT_EDITABLE"},coverage:{externalProviderAcceptance:"not_covered"}}});
  await page.route(endpoint,route=>route.fulfill({status:503,body:"synthetic-private-error"}));
  await page.getByRole("button",{name:"Inspect edit operation"}).click();await expect(page.getByText("Order-edit evidence unavailable.")).toBeVisible();
  expect((await downloadedEvidence(page)).orderEditEvidence.edit).toMatchObject({status:"unavailable",data:null});
  await page.route(endpoint,route=>route.fulfill({status:403,body:"synthetic-private-error"}));
  await page.getByRole("button",{name:"Inspect edit operation"}).click();await expect(page.getByText("Order-edit evidence not authorized.")).toBeVisible();
  const denied=await downloadedEvidence(page);expect(denied.orderEditEvidence.edit).toMatchObject({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
  expect(JSON.stringify(denied)).not.toContain("synthetic-private-error");expect(state.writes).toEqual([]);
});

test("technical audit without edit authority never fetches order edit evidence",async({page})=>{
  const state=await mount(page,true,true,false,true,false);
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByRole("heading",{name:"Exact order-edit evidence"})).toHaveCount(0);
  expect(state.requests.some(path=>path.includes("/diagnostics/order-edit/"))).toBe(false);
});

test("technical audit without shipment authority never fetches order edit evidence",async({page})=>{
  const state=await mount(page,true,true,false,true,true,false);
  await page.getByRole("button",{name:"Technical Audit"}).click();
  await expect(page.getByRole("heading",{name:"Exact order-edit evidence"})).toHaveCount(0);
  expect(state.requests.some(path=>path.includes("/diagnostics/order-edit/"))).toBe(false);
});
