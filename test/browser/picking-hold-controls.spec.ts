import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const harnessPath = "/__picking-hold-controls";

function heldOrder(warehouseStatus: "ready" | "in_progress", onHold = 0) {
  return {
    id: 101, orderNumber: "#HOLD-TEST", customerName: "Test order", warehouseStatus,
    onHold, assignedPickerId: warehouseStatus === "in_progress" ? "picker" : null,
    warehouseId: 1,
    startedAt: warehouseStatus === "in_progress" ? "2026-10-03T10:00:00.000Z" : null,
    combinedGroupId: null as number | null, combinedRole: null as string | null,
    priority: 100, itemCount: 2, unitCount: 3, pickedCount: 1,
    orderPlacedAt: "2026-10-03T08:00:00.000Z", channelName: "Shopify", channelProvider: "shopify",
    items: [
      { id: 201, orderId: 101, sku: "PICKED-P1", name: "Already picked item", quantity: 1,
        pickedQuantity: 1, fulfilledQuantity: 1, status: "completed", onHold: false,
        requiresShipping: 1, location: "A-01", barcode: "PICKED-P1" },
      { id: 202, orderId: 101, sku: "HELD-C1000", name: "Held cases", quantity: 2,
        pickedQuantity: 0, fulfilledQuantity: 0, status: "pending", onHold: true,
        requiresShipping: 1, location: "F-03", barcode: "HELD-C1000",
        sourcePlan: {status:"ready" as const,productVariantId:102,warehouseLocationId:503,warehouseId:1,locationCode:"F-03"} },
    ],
  };
}

async function mount(page: Page, warehouseStatus: "ready" | "in_progress", options: {
  failRemoveHold?: boolean;
  failReleaseAssignment?: boolean;
  orderHold?: boolean;
  editLocked?: boolean;
  userId?: string;
  role?: "admin" | "lead" | "picker";
  permissions?: string[];
  combinedPickerId?: string;
  failChildReleaseOnce?: boolean;
  operationCase?: "claim_source" | "unpick_retry" | "inline_case";
} = {}) {
  const order = { ...heldOrder(warehouseStatus, options.orderHold ? 1 : 0), orderEditLocked: options.editLocked ?? false };
  if (options.editLocked) {
    order.items.forEach(item => { item.onHold = false; item.pickedQuantity = 0; item.fulfilledQuantity = 0; item.status = "pending"; });
  }
  if (options.operationCase) order.items[1].onHold=false;
  if (options.operationCase === "unpick_retry") {
    order.items[1].quantity=3; order.items[1].pickedQuantity=2; order.items[1].status="in_progress";
  }
  let unpickAttempts=0;
  const child: ReturnType<typeof heldOrder> | null = options.combinedPickerId ? {
    ...heldOrder("in_progress"), id: 102, orderNumber: "#COMBINED-CHILD",
    assignedPickerId: options.combinedPickerId, combinedGroupId: 7, combinedRole: "child",
    items: heldOrder("in_progress").items.map(item => ({ ...item, id: item.id + 100, orderId: 102 })),
  } : null;
  if (child) { order.combinedGroupId = 7; order.combinedRole = "parent"; }
  const next = options.editLocked ? { ...heldOrder("ready"), id: 103, orderNumber: "#NEXT-ORDER", orderEditLocked: false, priority: 50,
    items: heldOrder("ready").items.map(item => ({ ...item, id: item.id + 200, orderId: 103, onHold: false, pickedQuantity: 0, fulfilledQuantity: 0, status: "pending" })) } : null;
  if (options.orderHold) order.items[1].onHold = false;
  const writes: Array<{ path: string; body: unknown }> = [];
  const unexpected: string[] = [];
  let childReleaseFailuresRemaining = options.failChildReleaseOnce ? 1 : 0;
  await page.addInitScript(() => {
    localStorage.setItem("pickingMode", "single");
    localStorage.setItem("pickerViewMode", "list");
    localStorage.setItem("soundTheme", "silent");
    localStorage.setItem("hapticEnabled", "false");
  });
  await page.routeWebSocket("**/ws", socket => socket.close());
  await page.route(`**${harnessPath}**`, route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script>
      </head><body><div id="root"></div><script type="module" src="/@fs/${resolve("test/browser/fixtures/picking-hold-controls-harness.tsx").replaceAll("\\", "/")}"></script></body></html>`,
  }));
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      const replies: Record<string, unknown> = {
        "/api/auth/me": staffAuthorityFixture({ user: { id: options.userId ?? "picker", username: "picker", displayName: "Test picker", role: options.role ?? "picker" }, permissions: options.permissions ?? ["orders:hold", "picking:view", "picking:perform"], systemRoles: [options.role ?? "picker"] }),
        "/api/picking/queue": child ? [order, child] : next ? [order, next] : [order],
        "/api/orders/exceptions": [],
        "/api/warehouses/1/fifo": { enabled: false },
        "/api/picking/corrections": [],
        "/api/picking/replen-bins": { replenBins: {} },
        "/api/warehouse/assembly-work/orders/101": { orderId: 101, orderNumber: "#HOLD-TEST", instructions: [] },
        "/api/warehouse/assembly-work/orders/103": { orderId: 103, orderNumber: "#NEXT-ORDER", instructions: [] },
      };
      if (Object.prototype.hasOwnProperty.call(replies, path)) return route.fulfill({ json: replies[path] });
    } else {
      writes.push({ path, body: request.postDataJSON() });
      if (path === "/api/orders/101/items/202/release-hold") {
        if (options.failRemoveHold) return route.fulfill({ status: 409, json: { error: "Hold removal rejected by server" } });
        order.items[1].onHold = false;
        return route.fulfill({ json: { ok: true, heldShipmentId: 301, action: "push" } });
      }
      if (path === "/api/orders/101/release-hold") {
        order.onHold = 0;
        return route.fulfill({ json: order });
      }
      if (path === "/api/picking/orders/101/release" || (child && path === "/api/picking/orders/102/release")) {
        if (options.failReleaseAssignment) return route.fulfill({ status: 409, json: { error: "Assignment release rejected by server" } });
        if (path.includes("/102/") && childReleaseFailuresRemaining > 0) {
          childReleaseFailuresRemaining--;
          return route.fulfill({ status: 409, json: { error: "Refresh the queue before retrying this assignment." } });
        }
        const released = path.includes("/102/") ? child! : order;
        released.warehouseStatus = "ready";
        released.assignedPickerId = null;
        released.startedAt = null;
        return route.fulfill({ json: released });
      }
      if (path === "/api/picking/orders/103/claim" && next) return route.fulfill({ json: { ...next, warehouseStatus: "in_progress", assignedPickerId: "picker", startedAt: "2026-10-04T12:00:00.000Z" } });
      if (path === "/api/picking/orders/101/claim") {
        if (options.operationCase === "claim_source" || options.operationCase === "inline_case") {
          order.warehouseStatus="in_progress"; order.assignedPickerId="picker"; order.startedAt="2026-10-04T12:00:00.000Z";
          order.items[1].location="B-09";
          order.items[1].sourcePlan={status:"ready",productVariantId:102,warehouseLocationId:902,warehouseId:1,locationCode:"B-09"};
          if (options.operationCase === "inline_case") Object.assign(order.items[1], {replenPrediction:{systemQty:0,postPickQty:0,triggerValue:0,replenNeeded:true,replenMethod:"case_break",autoReplen:1,stockout:false,executionMode:"inline",sourceLocationId:903,sourceLocationCode:"R-09",sourceQty:1,sourceVariantName:"Case",qtySourceUnits:1,qtyTargetUnits:2}});
        }
        return route.fulfill({ json: order });
      }
      if (path === "/api/picking/items/202/unpick" && options.operationCase === "unpick_retry") {
        if (++unpickAttempts === 1) {
          order.items[1].pickedQuantity=1;
          return route.fulfill({status:500,json:{error:"Response lost after recorded physical work"}});
        }
        return route.fulfill({json:{success:true,item:order.items[1],inventory:null}});
      }
      if (path === "/api/picking/items/202" && options.operationCase === "inline_case") {
        order.items[1].pickedQuantity=2; order.items[1].status="completed";
        return route.fulfill({json:{success:true,item:order.items[1],inventory:{deducted:true,systemQtyAfter:0,binCountNeeded:false,
          replen:{triggered:true,taskId:700,taskStatus:"completed",autoExecuted:true,autoExecutedMoved:2,autoExecutedMovedBaseUnits:2000,autoExecutedMovedUom:"case",autoExecutedFailed:false}}}});
      }
      if (path === "/api/picking/items/202" && options.operationCase === "claim_source") {
        order.items[1].pickedQuantity=2; order.items[1].status="completed";
        return route.fulfill({json:{success:true,item:order.items[1],inventory:{deducted:true,systemQtyAfter:null},
          followupPending:true,message:"Physical work is recorded. Operational follow-up is pending and will retry automatically."}});
      }
    }
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 500, json: { error: `Unexpected test request: ${path}` } });
  });
  await page.goto(harnessPath);
  await page.getByRole("button", { name: options.operationCase === "claim_source" || options.operationCase === "inline_case" ? /^1 Ready$/ : options.operationCase === "unpick_retry" ? /^1 Active$/ : /^1 Hold$/ }).click();
  await expect(page.getByTestId(child ? "card-order-combined-7" : "card-order-101")).toBeVisible();
  return { order, child, writes, unexpected };
}

test("Remove hold targets the held line, not the picker assignment or previous picks", async ({ page }) => {
  const state = await mount(page, "in_progress");
  await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Release picking assignment", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Release", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Release order", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Force", exact: true })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("hold-and-release-controls.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Remove hold", exact: true }).click();
  await expect(page.getByText("Hold removed", { exact: true })).toBeVisible();
  expect(state.writes).toEqual([{ path: "/api/orders/101/items/202/release-hold", body: {} }]);
  expect(state.order).toMatchObject({ warehouseStatus: "in_progress", assignedPickerId: "picker", pickedCount: 1 });
  expect(state.order.items[0]).toMatchObject({ pickedQuantity: 1, fulfilledQuantity: 1 });
  expect(state.order.items[1]).toMatchObject({ onHold: false, pickedQuantity: 0, fulfilledQuantity: 0 });
  expect(state.unexpected).toEqual([]);
});

test("Release picking assignment leaves the item hold and picks intact", async ({ page }) => {
  const state = await mount(page, "in_progress");
  await page.getByRole("button", { name: "Release picking assignment", exact: true }).click();
  await expect(page.getByText("Picking assignment released", { exact: true })).toBeVisible();
  await expect(page.getByText("Picking assignment ended. Pick progress and holds are preserved.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Release picking assignment", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toBeVisible();
  expect(state.writes).toEqual([{ path: "/api/picking/orders/101/release", body: { expectedAssignment: { assignedPickerId: "picker", startedAt: "2026-10-03T10:00:00.000Z" } } }]);
  expect(state.order).toMatchObject({ warehouseStatus: "ready", assignedPickerId: null, pickedCount: 1 });
  expect(state.order.items[0]).toMatchObject({ pickedQuantity: 1, fulfilledQuantity: 1 });
  expect(state.order.items[1]).toMatchObject({ onHold: true, pickedQuantity: 0, fulfilledQuantity: 0 });
  expect(state.unexpected).toEqual([]);
});

test("a held order not currently being picked only offers Remove hold", async ({ page }) => {
  const state = await mount(page, "ready");
  await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Release picking assignment", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("button-force-release-101")).toHaveCount(0);
  expect(state.writes).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

test("whole-order hold removal uses the hold endpoint and names the correct result", async ({ page }) => {
  const state = await mount(page, "ready", { orderHold: true });
  await page.getByRole("button", { name: "Remove hold", exact: true }).click();
  await expect(page.getByText("The order hold on #HOLD-TEST has been removed.", { exact: true })).toBeVisible();
  expect(state.writes).toEqual([{ path: "/api/orders/101/release-hold", body: null }]);
  expect(state.order.items[0].pickedQuantity).toBe(1);
  expect(state.unexpected).toEqual([]);
});

test("failed hold removal stays held and does not fall back to releasing the order", async ({ page }) => {
  const state = await mount(page, "in_progress", { failRemoveHold: true });
  await page.getByRole("button", { name: "Remove hold", exact: true }).click();
  await expect(page.getByText("Couldn't remove hold", { exact: true })).toBeVisible();
  await expect(page.getByText("Hold removal rejected by server", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toBeEnabled();
  expect(state.order.items[1].onHold).toBe(true);
  expect(state.order.warehouseStatus).toBe("in_progress");
  expect(state.writes).toEqual([{ path: "/api/orders/101/items/202/release-hold", body: {} }]);
  expect(state.unexpected).toEqual([]);
});

test("failed picking release names the assignment and leaves the hold and picks alone", async ({ page }) => {
  const state = await mount(page, "in_progress", { failReleaseAssignment: true });
  await page.getByRole("button", { name: "Release picking assignment", exact: true }).click();
  await expect(page.getByText("Couldn't release picking assignment", { exact: true })).toBeVisible();
  await expect(page.getByText("Couldn't remove hold", { exact: true })).toHaveCount(0);
  expect(state.order).toMatchObject({ warehouseStatus: "in_progress", assignedPickerId: "picker", pickedCount: 1 });
  expect(state.order.items[0]).toMatchObject({ pickedQuantity: 1, fulfilledQuantity: 1 });
  expect(state.order.items[1]).toMatchObject({ onHold: true, pickedQuantity: 0, fulfilledQuantity: 0 });
  expect(state.writes).toEqual([{ path: "/api/picking/orders/101/release", body: { expectedAssignment: { assignedPickerId: "picker", startedAt: "2026-10-03T10:00:00.000Z" } } }]);
  expect(state.unexpected).toEqual([]);
});

test("supervisor release uses the same control and preserves a whole-order hold", async ({ page }) => {
  const state = await mount(page, "in_progress", { orderHold: true, userId: "supervisor",
    permissions: ["picking:view", "picking:release_any"] });
  await expect(page.getByRole("button", { name: "Recover stuck order", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Release picking assignment", exact: true }).click();
  await expect(page.getByText("Picking assignment released", { exact: true })).toBeVisible();
  expect(state.order).toMatchObject({ warehouseStatus: "ready", onHold: 1, pickedCount: 1 });
  expect(state.writes).toEqual([{ path: "/api/picking/orders/101/release", body: {
    expectedAssignment: { assignedPickerId: "picker", startedAt: "2026-10-03T10:00:00.000Z" },
  } }]);
  expect(state.unexpected).toEqual([]);
});

for (const role of ["picker", "admin"]) {
  test(`a ${role} without override permission cannot release another picker`, async ({ page }) => {
    const state = await mount(page, "in_progress", { userId: "someone-else", role });
    await expect(page.getByRole("button", { name: "Release picking assignment", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Recover stuck order", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toBeVisible();
    expect(state.writes).toEqual([]);
  });
}

test("an owner without picking permission has neither assignment-release nor hold controls", async ({ page }) => {
  const state = await mount(page, "in_progress", { permissions: ["picking:view"] });
  await expect(page.getByRole("button", { name: "Release picking assignment", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove hold", exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("a combined group releases each owned assignment without touching either order's held lines", async ({ page }) => {
  const state = await mount(page, "in_progress", { combinedPickerId: "picker" });
  await page.getByRole("button", { name: "Release picking assignment", exact: true }).click();
  await expect(page.getByText("Picking assignment released", { exact: true })).toBeVisible();
  expect(state.writes.map(write => write.path)).toEqual(["/api/picking/orders/101/release", "/api/picking/orders/102/release"]);
  expect(state.order).toMatchObject({ warehouseStatus: "ready", pickedCount: 1 });
  expect(state.child).toMatchObject({ warehouseStatus: "ready", pickedCount: 1 });
  expect(state.child!.items[1].onHold).toBe(true);
  expect(state.order.items[1].onHold).toBe(true);
  expect(state.unexpected).toEqual([]);
});

test("a picker cannot release a combined group containing someone else's active assignment", async ({ page }) => {
  const state = await mount(page, "in_progress", { combinedPickerId: "someone-else" });
  await expect(page.getByRole("button", { name: "Release picking assignment", exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

test("a partial combined release reports the failure and retries only the still-active member", async ({ page }) => {
  const state = await mount(page, "in_progress", { combinedPickerId: "picker", failChildReleaseOnce: true });
  const release = page.getByRole("button", { name: "Release picking assignment", exact: true });
  await release.click();
  await expect(page.getByText("Couldn't release picking assignment", { exact: true })).toBeVisible();
  expect(state.order.warehouseStatus).toBe("ready");
  expect(state.child!.warehouseStatus).toBe("in_progress");
  await expect(release).toBeEnabled();
  await release.click();
  await expect(page.getByText("Picking assignment released", { exact: true })).toBeVisible();
  expect(state.writes.map(write => write.path)).toEqual([
    "/api/picking/orders/101/release", "/api/picking/orders/102/release", "/api/picking/orders/102/release",
  ]);
  expect(state.order.items[1].onHold).toBe(true);
  expect(state.child!.items[1].onHold).toBe(true);
  expect(state.unexpected).toEqual([]);
});

test("the active pick screen distinguishes Release picking assignment from a line's Remove hold menu", async ({ page }) => {
  const state = await mount(page, "in_progress");
  await page.getByTestId("card-order-101").click();
  await expect(page.getByTestId("button-release-active-order")).toHaveText("Release picking assignment");
  await expect(page.getByTestId("button-release-active-order")).toBeVisible();
  // Keep the complete label and view controls reachable on a pick gun, too.
  for (const id of ["button-release-active-order", "button-focus-view", "button-list-view"]) {
    const bounds = await page.getByTestId(id).boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  await page.screenshot({ path: test.info().outputPath("active-pick-controls.png"), animations: "disabled" });
  await page.getByTestId("button-more-202").click();
  await expect(page.getByRole("menuitem", { name: "Remove hold", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Remove hold", exact: true }).click();
  await expect(page.getByText("Hold removed", { exact: true })).toBeVisible();
  expect(state.writes).toEqual([
    { path: "/api/picking/orders/101/claim", body: { claimSource: "active_resume" } },
    { path: "/api/orders/101/items/202/release-hold", body: {} },
  ]);
  expect(state.order.warehouseStatus).toBe("in_progress");
  expect(state.order.items[0]).toMatchObject({ pickedQuantity: 1, fulfilledQuantity: 1 });
  expect(state.unexpected).toEqual([]);
});

test("uses the claimed source snapshot and shows pending follow-up honestly", async ({page}) => {
  const state=await mount(page,"ready",{operationCase:"claim_source"});
  await page.getByRole("button",{name:"Resume",exact:true}).click();
  await expect(page.getByTestId("button-pick-202")).toBeVisible();
  await page.getByTestId("button-pick-202").click();
  await expect(page.getByText("Pick recorded; follow-up pending",{exact:true})).toBeVisible();
  const command=state.writes.find(write=>write.path==="/api/picking/items/202")?.body as Record<string,unknown>;
  expect(command).toMatchObject({warehouseLocationId:902,status:"completed",pickedQuantity:2});
  expect(command.commandId).toMatch(/^[a-f0-9-]{36}$/i);
  await page.screenshot({path:test.info().outputPath("recorded-pick-followup-pending.png"),animations:"disabled"});
  expect(state.unexpected).toEqual([]);
});

test("reuses the unpick command after response loss, refreshed progress and page reload", async ({page}) => {
  const state=await mount(page,"in_progress",{operationCase:"unpick_retry"});
  await page.getByTestId("card-order-101").click();
  await page.getByTestId("button-more-202").click();
  await page.getByRole("menuitem",{name:"Unpick one (−1)",exact:true}).click();
  await expect(page.getByText("Previous unpick not confirmed",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Retry previous unpick",exact:true})).toBeVisible();
  await page.reload();
  await page.getByRole("button",{name:/^1 Active$/}).click();
  await page.getByTestId("card-order-101").click();
  await page.getByTestId("button-more-202").click();
  await page.getByRole("menuitem",{name:"Unpick one (−1)",exact:true}).click();
  await expect.poll(()=>state.writes.filter(write=>write.path==="/api/picking/items/202/unpick").length).toBe(2);
  const attempts=state.writes.filter(write=>write.path==="/api/picking/items/202/unpick");
  expect(attempts[1].body).toEqual(attempts[0].body);
  expect(attempts[0].body).toMatchObject({qty:1,expectedPickerId:"picker"});
  expect(state.order.items[1].pickedQuantity).toBe(1);
  expect(state.unexpected).toEqual([]);
});


test("completed inline case replenishment lets the picker continue without a replen task screen",async({page})=>{
  const state=await mount(page,"ready",{operationCase:"inline_case"});
  await page.getByRole("button",{name:"Resume",exact:true}).click();
  await expect(page.getByText("Replen after pick from R-09", {exact:true})).toBeVisible();
  await page.getByTestId("button-pick-202").click();
  await expect(page.getByText("Replen completed",{exact:true})).toBeVisible();
  await expect(page.getByText("Replen queued",{exact:true})).toHaveCount(0);
  await expect(page.getByText("Replen needs review",{exact:true})).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(state.writes.filter(write=>write.path.includes("replen"))).toEqual([]);
  expect(state.writes.find(write=>write.path==="/api/picking/items/202")?.body).toMatchObject({pickedQuantity:2,status:"completed",warehouseLocationId:902,replenSourceLocationId:903});
  await page.screenshot({path:test.info().outputPath("inline-case-replenishment-completed.png"),animations:"disabled"});
  expect(state.unexpected).toEqual([]);
});


test("order edit lock is visible without a manual hold and Grab Next skips it", async ({ page }) => {
  const state = await mount(page, "ready", { editLocked: true, role: "admin", permissions: ["orders:hold", "orders:claim", "picking:view", "picking:perform"] });
  await expect(page.getByTestId("card-order-101")).toContainText("ORDER EDIT LOCK");
  await expect(page.getByTestId("button-release-hold-101")).toHaveCount(0);
  await page.getByTestId("card-order-101").click();
  expect(state.writes).toEqual([]);
  await page.getByRole("button", { name: /^1 Ready$/ }).click();
  await expect(page.getByTestId("card-order-101")).toHaveCount(0);
  await expect(page.getByTestId("card-order-103")).toBeVisible();
  await page.getByTestId("button-grab-next").click();
  await expect.poll(() => state.writes.map(w => w.path)).toEqual(["/api/picking/orders/103/claim"]);
  expect(state.unexpected).toEqual([]);
});
