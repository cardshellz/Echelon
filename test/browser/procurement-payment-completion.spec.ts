import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { expect, test, type Page, type Route } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";
import { invoiceSourceFixture } from "../fixtures/invoice-source";
import { apSummaryFixture, invoiceListItem, paymentListItem, workListPage } from "./procurement-ap-work-list-fixtures";
import { appliedPaymentReply, balance, paymentFixture, recordedPaymentReply } from "./procurement-payment-fixtures";

test.use({ timezoneId: "America/Los_Angeles" });
type Mode = "ok" | "lost" | "auth" | "mismatch" | "reject";
async function setup(page: Page) {
  const failures = await installFixtures(page);
  const state = { actor: "ap-reader", canApprove: true, mode: "ok" as Mode, detailFailed: false, invoicesFailed: false, payment: paymentFixture() as any, requests: [] as Array<{ operation: string; key: string; body: any }>, records: new Map<string,any>(), queries: [] as URLSearchParams[] };
  await page.route("**/api/auth/me", route => route.fulfill({ json: staffAuthorityFixture({ user: { id: state.actor, username: state.actor, role: "admin" }, permissions: ["purchasing:view",...(state.canApprove ? ["purchasing:approve"] : [])],systemRoles: ["admin"] }) }));
  await page.route("**/api/vendors",route=>route.fulfill({json:[{id:2,name:"Test supplier"}]}));
  await page.route("**/api/ap/command-events?*",route=>route.fulfill({json:{events:[]}}));
  await page.route("**/api/ap-payments/work-list?*",route=>route.fulfill({json:workListPage([paymentListItem(state.payment)],route.request().url())}));
  await page.route("**/api/ap-payments/90",route=>state.detailFailed?route.fulfill({status:503,json:{error:"Payment read unavailable"}}):route.fulfill({json:state.payment}));
  await page.route("**/api/vendor-invoices/work-list?*",route=>{
    const params=new URL(route.request().url()).searchParams;state.queries.push(params);
    if(state.invoicesFailed)return route.fulfill({status:503,json:{error:"Invoice list unavailable"}});
    const invoices=Array.from({length:25},(_,index)=>invoiceListItem({id:index+201,invoiceNumber:`INV-${index+201}`,status:"approved",balanceCents:10000}));
    const search=params.get("search");return route.fulfill({json:workListPage(params.get("vendorId")==="2"?invoices.filter(invoice=>!search||invoice.invoiceNumber===search):[],route.request().url())});
  });
  await page.route("**/api/vendor-invoices/71",route=>route.fulfill({json:{id:71,invoiceNumber:"INV-71",vendorId:2,vendorName:"Test supplier",status:"approved",currency:"USD",invoicedAmountCents:10000,paidAmountCents:0,balanceCents:10000,paymentReviewRequired:false,sourceCapabilities:invoiceSourceFixture(),capabilities:{edit:{allowed:false,requiredPermission:"purchasing:edit",code:"AP_INVOICE_FINANCIAL_HISTORY",reason:"Approved invoice"}},lines:[],poLinks:[],attachments:[],payments:state.payment.allocations.map((row:any)=>({...row,id:row.id,apPaymentId:90,paymentNumber:"PAY-90",paymentStatus:state.payment.status,paymentMethod:"ach",paymentDate:state.payment.paymentDate,paymentCalendarDate:state.payment.paymentCalendarDate,paymentDateSource:state.payment.paymentDateSource}))}}));
  async function command(route: Route,operation:string) {
    const request=route.request();const body=request.postDataJSON();const key=request.headers()["idempotency-key"];state.requests.push({operation,key,body});
    if(state.mode==="auth")return route.fulfill({status:401,json:{error:"Session expired"}});
    if(state.mode==="reject")return route.fulfill({status:409,json:{error:"Refresh the reviewed payment balance",details:{paymentCommandOutcome:"rejected",actorId:state.actor,idempotencyKey:key,command:operation}}});
    let result=state.records.get(key);
    if(!result){
      if(operation==="apply_payment"){
        const added=body.allocations.reduce((sum:number,row:any)=>sum+row.appliedAmountCents,0);const applied=state.payment.paymentBalance.appliedAmountCents+added;
        result=appliedPaymentReply(body,key,applied,state.actor);state.payment.paymentBalance=result.paymentBalance;
        state.payment.allocations.push(...result.applications.map((row:any)=>({id:row.allocationId,vendorInvoiceId:row.vendorInvoiceId,appliedAmountCents:row.appliedAmountCents,invoiceNumber:`INV-${row.vendorInvoiceId}`,notes:body.reason})));
      }else if(operation==="record_payment"){
        result=recordedPaymentReply(body,key,state.actor);state.payment={...result,paymentNumber:"PAY-90",vendorName:"Test supplier",allocations:result.applications.map((row:any)=>({id:row.allocationId,vendorInvoiceId:row.vendorInvoiceId,appliedAmountCents:row.appliedAmountCents,invoiceNumber:`INV-${row.vendorInvoiceId}`,notes:null}))};
      }else{result={command:operation,paymentId:90,actorId:state.actor,idempotencyKey:key,ok:true,status:"voided"};state.payment.status="voided";state.payment.paymentBalance={state:"voided",appliedAmountCents:0,unappliedAmountCents:0,version:"c".repeat(64),issue:null};}
      state.records.set(key,result);
    }
    if(state.mode==="lost")return route.abort("failed");
    return route.fulfill({json:state.mode==="mismatch"?{...result,paymentId:999}:result});
  }
  await page.route("**/api/ap-payments/90/applications",route=>command(route,"apply_payment"));
  await page.route("**/api/ap-payments/90/void",route=>command(route,"void_payment"));
  await page.route("**/api/ap-payments",route=>command(route,"record_payment"));
  return {state,failures};
}
async function openPayment(page:Page){await page.goto("/ap-payments?paymentId=90");await expect(page.getByRole("dialog").getByRole("heading",{name:"Payment PAY-90",exact:true})).toBeVisible();}
async function applyAmount(page:Page,amount="25.00"){
  const dialog=page.getByRole("dialog");await dialog.getByRole("textbox",{name:"Apply existing payment to INV-201",exact:true}).fill(amount);await dialog.getByLabel("Application reason",{exact:true}).fill("Apply deposit to supplier bill");await dialog.getByRole("button",{name:"Apply existing payment",exact:true}).click();
}
async function recordCash(page:Page){await page.goto("/ap-payments");await page.getByRole("button",{name:"Record Payment",exact:true}).click();const dialog=page.getByRole("dialog");await dialog.getByRole("combobox",{name:"Payment vendor"}).selectOption("2");await dialog.getByLabel("Payment date").fill("2026-10-19");await dialog.getByPlaceholder("0.00",{exact:true}).first().fill("50.00");await dialog.getByRole("button",{name:"Record Payment",exact:true}).click();}

test("applies existing funds across invoice pages and preserves later partial applications to the same invoice",async({page},info)=>{
  const {state,failures}=await setup(page);await openPayment(page);const dialog=page.getByRole("dialog");
  await dialog.getByRole("textbox",{name:"Apply existing payment to INV-201",exact:true}).fill(".10");await dialog.getByRole("navigation",{name:"eligible invoices pages"}).getByRole("button",{name:"Next",exact:true}).click();
  await dialog.getByRole("textbox",{name:"Apply existing payment to INV-225",exact:true}).fill(".20");await dialog.getByLabel("Application reason").fill("First partial deposit application");await dialog.getByRole("button",{name:"Apply existing payment",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Payment application history"})).toContainText("$0.10");await expect(dialog.getByRole("region",{name:"Payment application history"})).toContainText("$0.20");
  await dialog.getByRole("navigation",{name:"eligible invoices pages"}).getByRole("button",{name:"Previous",exact:true}).click();await applyAmount(page,".30");
  await expect(dialog.getByRole("region",{name:"Payment application history"}).getByRole("link",{name:"INV-201",exact:true})).toHaveCount(2);
  expect(state.requests.map(row=>row.operation)).toEqual(["apply_payment","apply_payment"]);expect(state.payment.paymentBalance).toMatchObject({appliedAmountCents:60,unappliedAmountCents:9940});expect(state.queries.every(query=>query.get("vendorId")==="2"&&query.get("status")==="approved,partially_paid")).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await expect(page.getByText("Existing payment applied",{exact:true})).toBeHidden({timeout:10000});await dialog.getByRole("heading",{name:"Payment PAY-90",exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath("payment-application-history.png"),fullPage:true});expect(failures).toEqual([]);
});
test("lost application response survives reload and session expiry with the identical key and body",async({page})=>{
  const {state,failures}=await setup(page);state.mode="lost";await openPayment(page);await applyAmount(page);await expect(page.getByRole("dialog").getByRole("button",{name:"Recover saved payment request"})).toBeVisible();
  state.mode="auth";await page.reload();const retry=page.getByRole("dialog").getByRole("button",{name:"Recover saved payment request"});await retry.click();await expect(page.getByRole("dialog").getByText("Session expired",{exact:true})).toBeVisible();
  state.mode="ok";await retry.click();await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toHaveCount(0);expect(state.records.size).toBe(1);expect(state.requests).toHaveLength(3);expect(state.requests.every(row=>row.key===state.requests[0].key&&JSON.stringify(row.body)===JSON.stringify(state.requests[0].body))).toBe(true);expect(failures).toEqual([]);
});
test("wrong successful application response retains recovery until matching evidence arrives",async({page})=>{
  const {state}=await setup(page);state.mode="mismatch";await openPayment(page);await applyAmount(page);await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toBeVisible();state.mode="ok";await page.getByRole("dialog").getByRole("button",{name:"Recover saved payment request"}).click();await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toHaveCount(0);expect(state.records.size).toBe(1);
});
test("durable application rejection permits a fresh reviewed request with a new key",async({page})=>{
  const {state}=await setup(page);state.mode="reject";await openPayment(page);await applyAmount(page);await expect(page.getByRole("dialog").getByText("Refresh the reviewed payment balance",{exact:true}).first()).toBeVisible();await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toHaveCount(0);state.mode="ok";await page.getByRole("dialog").getByRole("button",{name:"Apply existing payment",exact:true}).click();await expect.poll(()=>state.records.size).toBe(1);expect(state.requests[1].key).not.toBe(state.requests[0].key);
});
test("recorded cash recovery survives navigation and never allows a replacement cash request",async({page})=>{
  const {state}=await setup(page);state.mode="lost";await recordCash(page);await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toBeVisible();await page.getByRole("dialog").getByRole("button",{name:"Cancel",exact:true}).click();await expect(page.getByRole("region",{name:"Saved payment request"})).toBeVisible();await page.goto("/ap-payments");await expect(page.getByRole("button",{name:"Record Payment",exact:true})).toBeDisabled();state.mode="ok";await page.getByRole("button",{name:"Recover saved payment request"}).click();await expect(page.getByRole("region",{name:"Saved payment request"})).toHaveCount(0);expect(state.requests).toHaveLength(2);expect(state.records.size).toBe(1);expect(state.requests[1]).toEqual(state.requests[0]);
});
test("switching operator cannot replace another operator's unresolved cash request",async({page})=>{
  const {state}=await setup(page);state.mode="lost";await recordCash(page);await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toBeVisible();state.actor="different-buyer";await page.goto("/ap-payments");await expect(page.getByRole("alert").filter({hasText:"another operator"})).toBeVisible();await expect(page.getByRole("button",{name:"Record Payment",exact:true})).toBeDisabled();await expect(page.getByRole("button",{name:"Void payment PAY-90"})).toBeDisabled();expect(state.requests).toHaveLength(1);state.actor="ap-reader";state.mode="ok";await page.reload();await page.getByRole("button",{name:"Recover saved payment request"}).click();await expect(page.getByRole("region",{name:"Saved payment request"})).toHaveCount(0);
});
test("invoice payment entry retains its exact cash request when invoice navigation later fails",async({page})=>{
  const {state}=await setup(page);state.mode="lost";await page.goto("/ap-invoices/71");await page.getByRole("button",{name:"Record Payment",exact:true}).first().click();await page.getByRole("dialog").getByLabel("Payment date").fill("2026-10-19");await page.getByRole("dialog").getByRole("button",{name:"Record Payment",exact:true}).click();await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toBeVisible();
  await page.getByRole("dialog").getByRole("button",{name:"Cancel",exact:true}).click();await expect(page.getByRole("region",{name:"Saved payment request"})).toBeVisible();
  await page.route("**/api/vendor-invoices/71",route=>route.fulfill({status:503,json:{error:"Invoice read failed"}}));await page.reload();await expect(page.getByText("Unable to load invoice.",{exact:true})).toBeVisible();state.mode="ok";await page.getByRole("button",{name:"Recover saved payment request"}).click();await expect(page.getByRole("region",{name:"Saved payment request"})).toHaveCount(0);expect(state.records.size).toBe(1);expect(state.requests[1]).toEqual(state.requests[0]);
});
test("void recovery confirms the original outcome after the payment already shows voided",async({page})=>{
  const {state}=await setup(page);state.mode="lost";await page.goto("/ap-payments");await page.getByRole("button",{name:"Void payment PAY-90"}).click();await page.getByPlaceholder("Void reason...").fill("Duplicate bank entry");await page.getByRole("button",{name:"Void Payment",exact:true}).click();await expect(page.getByRole("dialog").getByRole("region",{name:"Saved payment request"})).toBeVisible();await page.reload();state.mode="ok";await page.getByRole("button",{name:"Recover saved payment request"}).click();await expect(page.getByRole("region",{name:"Saved payment request"})).toHaveCount(0);expect(state.records.size).toBe(1);expect(state.requests[1]).toEqual(state.requests[0]);
});
test("read-only users inspect history but cannot apply payment funds",async({page})=>{
  const {state}=await setup(page);state.canApprove=false;await openPayment(page);await expect(page.getByRole("dialog").getByRole("region",{name:"Payment application history"})).toBeVisible();await expect(page.getByRole("button",{name:"Apply existing payment",exact:true})).toHaveCount(0);expect(state.requests).toEqual([]);
});
test("unavailable history and invoice candidates remain explicit and recoverable",async({page})=>{
  const {state}=await setup(page);state.detailFailed=true;await page.goto("/ap-payments?paymentId=90");await expect(page.getByRole("button",{name:"Retry payment history"})).toBeVisible();state.detailFailed=false;state.invoicesFailed=true;await page.getByRole("button",{name:"Retry payment history"}).click();await expect(page.getByRole("button",{name:"Retry eligible invoices"})).toBeVisible();await expect(page.getByRole("button",{name:"Apply existing payment",exact:true})).toBeDisabled();state.invoicesFailed=false;await page.getByRole("button",{name:"Retry eligible invoices"}).click();await expect(page.getByRole("textbox",{name:"Apply existing payment to INV-201",exact:true})).toBeVisible();
});
test("storage failure prevents sending new cash",async({page})=>{
  const {state}=await setup(page);await page.addInitScript(()=>{const original=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key==="echelon:ap-payment:v1")throw new Error("storage unavailable");return original.call(this,key,value);};});await recordCash(page);await expect(page.getByText(/not sent because recovery could not be saved/).first()).toBeVisible();expect(state.requests).toEqual([]);
});
test("payment evidence requiring review never presents an available cash balance",async({page})=>{
  const {state}=await setup(page);state.payment.paymentBalance={state:"review_required",appliedAmountCents:null,unappliedAmountCents:null,version:"a".repeat(64),issue:{code:"AP_PAYMENT_REVIEW",message:"Existing allocation evidence does not reconcile."}};await openPayment(page);await expect(page.getByRole("dialog").getByRole("alert")).toContainText("does not reconcile");await expect(page.getByRole("button",{name:"Apply existing payment",exact:true})).toHaveCount(0);await expect(page.getByRole("dialog").getByText("Unavailable",{exact:true})).toHaveCount(2);
});
for(const screen of ["payments","invoice","dashboard","po"] as const){
 test(`${screen} displays recorded payment day in a western timezone and labels legacy date unknown`,async({page})=>{
   const {state,failures}=await setup(page);const dateFields={paymentDate:"2026-10-19T00:00:00.000Z",paymentCalendarDate:"2026-10-19",paymentDateSource:"recorded_calendar_date"};
   state.payment={...state.payment,...dateFields,allocations:[{id:1,vendorInvoiceId:71,appliedAmountCents:1000,invoiceNumber:"INV-71",notes:null}]};
   const legacy={...state.payment,id:91,paymentNumber:"LEGACY-91",paymentCalendarDate:null,paymentDateSource:"legacy_timestamp"};
   if(screen==="payments")await page.route("**/api/ap-payments/work-list?*",route=>route.fulfill({json:workListPage([paymentListItem(state.payment),paymentListItem(legacy)],route.request().url())}));
   if(screen==="dashboard")await page.route("**/api/ap/summary",route=>route.fulfill({json:apSummaryFixture({recentPayments:[state.payment,legacy]})}));
   if(screen==="invoice")await page.route("**/api/vendor-invoices/71",route=>route.fulfill({json:{id:71,invoiceNumber:"INV-71",vendorId:2,status:"paid",currency:"USD",invoicedAmountCents:10000,balanceCents:0,paidAmountCents:10000,lines:[],poLinks:[],attachments:[],sourceCapabilities:invoiceSourceFixture(),payments:[{id:1,apPaymentId:90,paymentNumber:"PAY-90",appliedAmountCents:1000,paymentStatus:"completed",paymentMethod:"ach",...dateFields},{id:2,apPaymentId:91,paymentNumber:"LEGACY-91",appliedAmountCents:1000,paymentStatus:"completed",paymentMethod:"ach",paymentDate:dateFields.paymentDate,paymentCalendarDate:null,paymentDateSource:"legacy_timestamp"}]}}));
   if(screen==="po"){await page.route("**/api/purchase-orders/17",route=>route.fulfill({json:po(17)}));await page.route("**/api/purchase-orders/17/payments",route=>route.fulfill({json:{payments:[{allocationId:1,appliedAmountCents:1000,paymentNumber:"PAY-90",...dateFields},{allocationId:2,appliedAmountCents:1000,paymentNumber:"LEGACY-91",paymentDate:dateFields.paymentDate,paymentCalendarDate:null,paymentDateSource:"legacy_timestamp"}]}}));}
   await page.goto(screen==="payments"?"/ap-payments":screen==="invoice"?"/ap-invoices/71":screen==="dashboard"?"/ap":"/purchase-orders/17?tab=payments");
   await expect(page.getByText("Oct 19, 2026",{exact:true}).first()).toBeVisible();await expect(page.getByText("Date not verified",{exact:true}).first()).toBeVisible();await expect(page.getByText("Oct 18, 2026",{exact:true})).toHaveCount(0);
   if(screen==="invoice"){await page.getByRole("link",{name:"PAY-90",exact:true}).click();await expect(page.getByRole("dialog").getByRole("heading",{name:"Payment PAY-90",exact:true})).toBeVisible();}
   expect(failures).toEqual([]);
 });
}

test.describe("PO advances", () => {
  const url = "/purchase-orders/17?tab=lifecycle";
  const depositUrl = "**/api/purchase-orders/17/deposits";

  async function openOrder(page: Page, status: "approved" | "draft" | "cancelled" = "approved") {
    const failures = await installFixtures(page);
    await page.route("**/api/purchase-orders/17", route => route.fulfill({
      json: { ...po(17), currency: "USD", status, physicalStatus: status === "cancelled" ? "cancelled" : "draft" },
    }));
    await page.route("**/api/purchase-orders/17/invoices", route => route.fulfill({ json: { invoices: [] } }));
    return failures;
  }

  function summary(appliedCents: number) {
    const available = 10000 - appliedCents;
    return {
      purchaseOrderId: 17, currency: "USD", poTotalCents: 10000, totalDepositCents: 10000,
      appliedDepositCents: appliedCents, unappliedDepositCents: available,
      deposits: [{
        id: 53, purchaseOrderId: 17, apPaymentId: 90, paymentNumber: "PAY-90", vendorId: 2, currency: "USD",
        paymentDate: "2026-10-19T00:00:00.000Z", paymentCalendarDate: "2026-10-19", paymentMethod: "wire",
        referenceNumber: "WIRE-17", bankAccountLabel: null, status: "completed", totalAmountCents: 10000,
        depositPercent: 100, notes: null, createdBy: "test-user", createdAt: "2026-10-19T10:00:00.000Z",
        balanceState: available ? "available" : "fully_applied", appliedAmountCents: appliedCents,
        unappliedAmountCents: available, balanceVersion: (appliedCents ? "b" : "a").repeat(64),
      }],
    };
  }

  test("drafts cannot record an advance", async ({ page }) => {
    const failures = await openOrder(page, "draft");
    await page.goto(url);
    const bills = page.getByTestId("po-stage-bills");
    await expect(bills).toBeVisible();
    await expect(bills.getByRole("button", { name: "Record advance" })).toHaveCount(0);
    expect(failures).toEqual([]);
  });

  test("unverified advance history blocks new cash until a verified reload", async ({ page }) => {
    const failures = await openOrder(page);
    let malformed = true;
    await page.route(depositUrl, route => malformed ? route.fulfill({ json: [] }) : route.fallback());
    await page.goto(url);
    const bills = page.getByTestId("po-stage-bills");
    const record = bills.getByRole("button", { name: "Record advance" });
    await expect(bills.getByRole("alert")).toContainText("Payment history is unavailable");
    await expect(record).toBeDisabled();
    malformed = false;
    await bills.getByRole("button", { name: "Reload balances" }).click();
    await expect(record).toBeEnabled();
    expect(failures).toEqual([]);
  });

  test("recovers a lost advance reply after navigation without creating or applying a bill", async ({ page }) => {
    const failures = await openOrder(page);
    const requests: Array<{ key: string; body: unknown }> = [];
    await page.route(depositUrl, route => {
      const request = route.request();
      if (request.method() === "GET") return requests.length ? route.fulfill({ json: summary(0) }) : route.fallback();
      if (request.method() !== "POST") return route.fallback();
      const key = request.headers()["idempotency-key"];
      const body = request.postDataJSON();
      requests.push({ key, body });
      if (requests.length === 1) return route.abort("failed");
      const receipt = recordedPaymentReply({
        vendorId: 2, totalAmountCents: 10000, paymentDate: "2026-10-19",
        paymentMethod: "wire", referenceNumber: "WIRE-17", allocations: [],
      }, key, "test-user");
      return route.fulfill({ status: 201, headers: { "Idempotency-Replayed": "true" }, json: {
        ...receipt, depositSummary: summary(0),
      } });
    });
    await page.goto(url);
    const bills = page.getByTestId("po-stage-bills");
    const record = bills.getByRole("button", { name: "Record advance", exact: true });
    await record.click();
    const form = page.getByRole("dialog", { name: /Record advance/ });
    await expect(form.getByRole("checkbox")).toHaveCount(0);
    await form.getByLabel("Payment Date").fill("2026-10-19");
    await form.getByLabel("Payment reference").fill("WIRE-17");
    await form.getByRole("button", { name: "Record advance", exact: true }).click();
    await expect(form.getByRole("button", { name: "Recover saved payment request" })).toBeVisible();
    expect(requests[0].key).toBeTruthy();
    expect(requests[0].body).toEqual({
      expectedVendorId: 2, amountCents: 10000, depositPercent: 100, paymentDate: "2026-10-19",
      paymentMethod: "wire", referenceNumber: "WIRE-17",
    });
    await page.reload();
    await expect(record).toBeDisabled();
    await bills.getByRole("button", { name: "Recover saved payment request" }).click();
    await expect(bills.getByRole("region", { name: "Saved payment request" })).toHaveCount(0);
    await expect(record).toBeEnabled();
    await expect(bills.getByText("Available $100.00", { exact: true })).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(failures).toEqual([]);
  });

  for (const status of ["approved", "cancelled"] as const) {
    test(`keeps the ${status} order's bill balance intact until an explicit application`, async ({ page }) => {
      const failures = await openOrder(page, status);
      await applyToApprovedBill(page, status);
      expect(failures).toEqual([]);
    });
  }

  async function applyToApprovedBill(page: Page, status: "approved" | "cancelled") {
    const applications: unknown[] = [];
    await page.route("**/api/purchase-orders/17/invoices", route => route.fulfill({ json: { invoices: [{
      id: 71, invoiceNumber: "BILL-71", vendorId: 2, status: applications.length ? "paid" : "approved",
      invoicedAmountCents: 10000, balanceCents: applications.length ? 0 : 10000, currency: "USD",
    }] } }));
    await page.route("**/api/purchase-orders/17/financial-evidence", route => {
      const applied = applications.length ? 10000 : 0;
      return route.fulfill({ json: {
        purchaseOrderId: 17, currency: "USD", state: "complete", invoiceCount: 1, invoicedAmountCents: 10000,
        paidAmountCents: applied, settledAmountCents: applied, creditedAmountCents: 0,
        outstandingAmountCents: 10000 - applied, reviewReasons: [],
      } });
    });
    await page.route(depositUrl, route => route.request().method() === "GET"
      ? route.fulfill({ json: summary(applications.length ? 10000 : 0) }) : route.fallback());
    await page.route(depositUrl + "/90/apply", route => {
      const request = route.request();
      const body = request.postDataJSON();
      applications.push(body);
      const reply = appliedPaymentReply(body, request.headers()["idempotency-key"], 10000, "test-user");
      return route.fulfill({ json: {
        ...reply, apLedgerOutcome: { ...reply.apLedgerOutcome, affectedPurchaseOrderIds: [17] },
        depositSummary: summary(10000),
      } });
    });
    await page.goto(url);
    const bills = page.getByTestId("po-stage-bills");
    const openBalance = bills.getByText("Open bill balance", { exact: true }).locator("..");
    await expect(openBalance).toContainText("$100.00");
    const apply = bills.getByRole("button", { name: "Apply $100.00 from PAY-90", exact: true });
    await expect(apply).toBeEnabled();
    if (status === "cancelled") {
      await expect(bills.getByRole("button", { name: "Record advance" })).toHaveCount(0);
    }
    expect(applications).toHaveLength(0);
    await apply.click();
    await expect(openBalance).toContainText("$0.00");
    await expect(apply).toHaveCount(0);
    await expect(bills.getByRole("region", { name: "Saved payment request" })).toHaveCount(0);
    expect(applications).toEqual([{
      expectedVersion: "a".repeat(64), reason: "Apply PO advance to vendor bill BILL-71",
      allocations: [{ vendorInvoiceId: 71, appliedAmountCents: 10000 }],
    }]);
  }
});
