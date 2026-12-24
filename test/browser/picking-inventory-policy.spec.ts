import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { build } from "esbuild";
import { test, expect } from "@playwright/test";

// Exercise the page's actual event handlers with real React scheduling. Only
// transport and surrounding application ports are replaced; no production API runs.
let script: string;
let observationScript: string;
test.beforeAll(async () => {
  const source = readFileSync(resolve("client/src/pages/Picking.tsx"), "utf8");
  const tree = ts.createSourceFile("Picking.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declarations = new Map<string, ts.VariableDeclaration>();
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations.set(node.name.text, node);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const extract = (name: string) => {
    const declaration = declarations.get(name);
    if (!declaration) throw new Error(`Picker handler missing: ${name}`);
    return `const ${declaration.getText(tree)};`;
  };
  const mutation = declarations.get("updateItemMutation")?.initializer;
  if (!mutation || !ts.isCallExpression(mutation) || !ts.isObjectLiteralExpression(mutation.arguments[0])) throw new Error("Picker mutation missing");
  const options = mutation.arguments[0];
  const callback = (name: string) => {
    const property = options.properties.find(property => property.name?.getText(tree) === name);
    if (!property || !ts.isPropertyAssignment(property)) throw new Error(`Picker callback missing: ${name}`);
    return property.initializer.getText(tree);
  };
  const functions = ["displayedReplenSource", "applyServerItemToLocalQueues", "discardOptimisticLocalOrderForItem", "handleListItemPickOne",
    "handleListItemPickDirect", "handleListItemManualPickOne"].map(extract).join("\n");
  const harness = `
    import React, {useState,useRef} from 'react';
    import {createRoot} from 'react-dom/client';
    ${readFileSync(resolve("client/src/lib/picking-progress.ts"), "utf8")}
    ${readFileSync(resolve("client/src/lib/pick-scan-queue.ts"), "utf8")}
    const diagnostics = {sounds:[],toasts:[],requests:[],settled:false};
    function Harness({items,responseKind,pickingMode,delayMs=30}) {
      const [localSingleQueue,setLocalSingleQueue]=useState([{id:'order',status:'in_progress',items}]);
      const singleQueue=localSingleQueue;
      const [queue,setQueue]=useState([{id:'order',status:'in_progress',items}]);
      const [activeOrderId,setActiveOrderId]=useState('order');
      const [activeBatchId,setActiveBatchId]=useState('order');
      const [view,setView]=useState('picking');
      const [currentItemIndex,setCurrentItemIndex]=useState(0);
      const [,setLastScannedItemId]=useState(null);
      const activeWork=(pickingMode==='batch'?queue:singleQueue)[0];
      const selectedReplenSourceByItem={};
      const binCountPendingRef=useRef(false),orderCompletedPendingRef=useRef(false),scanPickInFlightRef=useRef(new Set()),pickScanQueueRef=useRef(null),resendPickRef=useRef(()=>{});
      if(!pickScanQueueRef.current) pickScanQueueRef.current=createPickScanQueue(scanPickInFlightRef.current);
      const pickScanQueue=pickScanQueueRef.current;
      const setBinCountOpen=()=>{},setBinCountContext=()=>{},setMultiQtyOpen=()=>{};
      const playSound=value=>diagnostics.sounds.push(value),triggerHaptic=()=>{},rejectScan=()=>{};
      const toast=value=>diagnostics.toasts.push(value);
      const confirmed=items.map(item=>({...item,quantity:item.qty,pickedQuantity:0,fulfilledQuantity:0,status:'pending',imageUrl:null}));
      const queryClient={setQueryData:()=>{},invalidateQueries:()=>{},getQueryData:()=>[{items:confirmed}]};
      const updateItemMutation={mutate(request){
        diagnostics.requests.push(request);
        setTimeout(()=>{
          let data=undefined,error=null;
          if(responseKind==='http_error') { error=new Error('No pickable location has stock'); handleError(error,request); }
          else if(responseKind==='short_count_queued' || responseKind==='short_count_pending') {
            data={item:{...confirmed.find(item=>item.id===request.itemId),pickedQuantity:request.pickedQuantity,status:'short'},inventory:{deducted:false,
              resolution:{autoResolved:false,reviewRequired:true,code:responseKind==='short_count_queued'?'short_pick_bin_count_queued':'short_pick_bin_count_pending',
                message:'Physical bin count required; no stock adjustment.'},replen:{triggered:true,taskStatus:'pending'}}};
            handleSuccess(data);
          } else if(responseKind==='success' || responseKind==='untracked_success') {
            data={
              item:{...confirmed.find(item=>item.id===request.itemId),pickedQuantity:request.pickedQuantity,status:request.status},
              inventory:{deducted:responseKind==='success',resolution:{autoResolved:false,reviewRequired:false},replen:{triggered:false}}
            };
            handleSuccess(data);
          } else {
            data={item:confirmed.find(item=>item.id===request.itemId),inventory:{deducted:false,
              resolution:{autoResolved:false,reviewRequired:true,message:'No pickable location has stock'},replen:{triggered:false}}};
            handleSuccess(data);
          }
          handleSettled(data,error,request);
          diagnostics.settled=true;
        },delayMs);
      }};
      resendPickRef.current=variables=>updateItemMutation.mutate(variables);
      ${functions}
      const handleSuccess=${callback("onSuccess")};
      const handleError=${callback("onError")};
      const handleSettled=${callback("onSettled")};
      window.readState=()=>({view,orders:pickingMode==='batch'?queue:localSingleQueue,...diagnostics});
      window.changeDisplayedSource=(sourceLocationId)=>setLocalSingleQueue(prev=>prev.map(order=>({...order,items:order.items.map(item=>({...item,replenPrediction:sourceLocationId==null?null:{systemQty:0,replenNeeded:true,sourceLocationCode:'SOURCE-'+sourceLocationId,sourceLocationId}}))})));
      return <main>
        <button onClick={()=>handleListItemManualPickOne(0)}>manual</button>
        <button onClick={()=>handleListItemPickOne(0)}>scan</button>
        <button onClick={()=>handleListItemPickDirect(0,items[0].qty)}>all</button>
        <button onClick={()=>updateItemMutation.mutate({itemId:items[0].id,status:'short',pickedQuantity:0,shortReason:'out_of_stock',pickMethod:'short'})}>Report Short Pick</button>
      </main>;
    }
    window.mount=props=>createRoot(document.getElementById('root')).render(<Harness {...props}/>);
  `;
  const result = await build({ stdin: { contents: harness, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", format: "iife", define: { "process.env.NODE_ENV": '"production"' } });
  script = result.outputFiles[0].text;
  // Exercise the real mutation, error handler and dialog-confirm callback
  // across a React queue refresh, with only the request transport replaced.
  let confirmCallback: string | undefined;
  function visitConfirm(node: ts.Node): void {
    if (ts.isJsxAttribute(node) && node.name.getText(tree)==="onConfirmFoundOnShelf" && node.initializer && ts.isJsxExpression(node.initializer))
      confirmCallback=node.initializer.expression?.getText(tree);
    ts.forEachChild(node, visitConfirm);
  }
  visitConfirm(tree);
  if (!confirmCallback) throw new Error("Missing picker confirmation callback");
  const observationHarness = `
    import React,{useState,useRef} from 'react';
    import {createRoot} from 'react-dom/client';
    import {foundOnShelfObservationSchema} from './shared/types/picking-command.ts';
    const requests=[],errors=[],toasts=[];
    const observation={orderId:9,orderItemId:1,sku:"TEST",productVariantId:7,warehouseLocationId:100,
      locationCode:"PICK",systemQty:20,lineQuantity:25,previousPickedQuantity:2,previousFulfilledQuantity:0,targetPickedQuantity:24,assignmentRevision:"1"};
    function Harness(){
      const [foundOnShelfPrompt,setFoundOnShelfPrompt]=useState(null);
      const [source,setSource]=useState(100);
      const singleQueue=[{items:[{id:1,sku:"TEST",sourcePlan:{status:"ready",warehouseLocationId:source,productVariantId:7,locationCode:source===100?"PICK":"OTHER"}}]}],queue=[];
      const user={id:"picker"};
      const pickScanQueue={failed:()=>{}},binCountPendingRef=useRef(false),orderCompletedPendingRef=useRef(false);
      const setBinCountOpen=()=>{},setBinCountContext=()=>{},setMultiQtyOpen=()=>{},discardOptimisticLocalOrderForItem=()=>{};
      const queryClient={invalidateQueries:()=>{}},toast=value=>toasts.push(value),playSound=()=>{};
      const updateOrderItem=(...args)=>{requests.push(args);};
      const invoke=${callback("mutationFn")};
      const onError=${callback("onError")};
      const updateItemMutation={mutate(input){try{invoke(input);}catch(error){errors.push(error.message);onError(error,input);}}};
      const accept=${confirmCallback};
      window.readObservationState=()=>({requests,errors,toasts,source,prompt:foundOnShelfPrompt});
      return <main>
        <button onClick={()=>onError(Object.assign(new Error("Confirm"),{code:"found_on_shelf_confirmation_required",details:{foundOnShelfObservation:observation}}),
          {itemId:1,status:"in_progress",pickedQuantity:24,pickMethod:"manual"})}>Open prompt</button>
        <button onClick={()=>setSource(200)}>Refresh to OTHER</button>
        {foundOnShelfPrompt&&<button onClick={accept}>Confirm {foundOnShelfPrompt.locationCode} ({foundOnShelfPrompt.systemQty})</button>}
      </main>;
    }
    window.mountObservation=()=>createRoot(document.getElementById('root')).render(<Harness/>);
  `;
  observationScript=(await build({stdin:{contents:observationHarness,resolveDir:process.cwd(),loader:"tsx"},
    bundle:true,write:false,platform:"browser",format:"iife",define:{"process.env.NODE_ENV":'"production"'}})).outputFiles[0].text;

});

for (const responseKind of ["short_count_queued", "short_count_pending"]) {
  test(`${responseKind}: a committed Short Pick is not a rejected pick or a stock adjustment`, async ({ page }) => {
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({content:script});
    await page.evaluate(responseKind=>(window as any).mount({responseKind,pickingMode:"single",items:[
      {id:1,sku:"TEST",name:"Test item",location:"PICK",qty:3,picked:0,status:"pending",image:""},
    ]}),responseKind);
    await page.getByRole("button",{name:"Report Short Pick"}).click();
    await expect.poll(()=>page.evaluate(()=>(window as any).readState().settled)).toBe(true);
    const state=await page.evaluate(()=>(window as any).readState());
    expect(state.orders[0].items[0]).toMatchObject({status:"short",picked:0});
    expect(state.toasts.map((toast:any)=>toast.title)).toEqual(["Short Pick recorded; bin count required","Replen queued"]);
    expect(state.toasts.every((toast:any)=>toast.variant!=="destructive")).toBe(true);
  });
}

for (const responseKind of ["http_error", "legacy_rejection", "success", "untracked_success"]) {
  for (const count of [1, 4]) {
    for (const mode of ["manual", "scan", "all"]) {
      test(`${responseKind}: ${mode} uses confirmed progress for ${count === 1 ? "single" : "combined"} order`, async ({ page }) => {
        await page.setContent('<div id="root"></div>');
        await page.addScriptTag({ content: script });
        await page.evaluate(({ count, responseKind }) => (window as any).mount({
          responseKind, pickingMode: "single", items: Array.from({ length: count }, (_, index) => ({
            id: index + 1, sku: "REUSED", name: "Test item", location: "UNASSIGNED", qty: 1, picked: 0, status: "pending", image: "",
          })),
        }), { count, responseKind });
        await page.getByRole("button", { name: mode, exact: true }).click();
        await expect.poll(() => page.evaluate(() => (window as any).readState().settled)).toBe(true);
        // The page schedules completion after 500 ms; verify that timer never leaves the picker.
        await page.waitForTimeout(600);
        const state = await page.evaluate(() => (window as any).readState());
        expect(state.requests).toHaveLength(1);
        const accepted = responseKind === "success" || responseKind === "untracked_success";
        expect(state.orders[0].items[0]).toMatchObject({ picked: accepted ? 1 : 0, status: accepted ? "completed" : "pending" });
        expect(state.orders[0].status).toBe(accepted && count === 1 ? "completed" : "in_progress");
        expect(state.toasts).toHaveLength(accepted ? 0 : 1);
        if (!accepted) {
          expect(state.view).toBe("picking");
          expect(state.sounds).not.toContain("complete");
        }
      });
    }
  }
}

for (const [name, first, next] of [["same source",300,300],["changed source",300,400],["absent to present",null,400]] as const) {
  test(`overlapping list scans preserve designated-bin source: ${name}`, async ({page})=>{
    await page.setContent('<div id="root"></div>'); await page.addScriptTag({content:script});
    await page.evaluate((first)=>(window as any).mount({responseKind:"success",pickingMode:"single",delayMs:900,items:[{id:1,sku:"TEST-P1",name:"Fixture",location:"PICK",qty:5,picked:0,status:"pending",image:"",replenPrediction:first==null?null:{systemQty:0,replenNeeded:true,sourceLocationCode:"SOURCE-"+first,sourceLocationId:first}}]}),first);
    await page.getByRole("button",{name:"scan",exact:true}).click();
    await page.waitForTimeout(350);
    await page.evaluate(next=>(window as any).changeDisplayedSource(next),next);
    await page.getByRole("button",{name:"scan",exact:true}).click();
    if(first===next){
      await expect.poll(()=>page.evaluate(()=>(window as any).readState().requests.length)).toBe(2);
      const state=await page.evaluate(()=>(window as any).readState());
      expect(state.requests[0]).toMatchObject({pickedQuantity:1,replenSourceLocationId:300});
      expect(state.requests[1]).toMatchObject({pickedQuantity:2,replenSourceLocationId:300});
      await expect.poll(()=>page.evaluate(()=>(window as any).readState().orders[0].items[0].picked)).toBe(2);
    }else{
      await expect.poll(()=>page.evaluate(()=>(window as any).readState().settled)).toBe(true);
      const state=await page.evaluate(()=>(window as any).readState());
      expect(state.requests).toHaveLength(1);
      expect(state.orders[0].items[0].picked).toBe(1);
      expect(state.toasts).toEqual(expect.arrayContaining([expect.objectContaining({title:"Replenishment source changed"})]));
    }
  });
}

for (const changed of [false,true]) {
  test(`Found on Shelf preserves the displayed observation: ${changed?"queue changed":"unchanged queue"}`,async({page})=>{
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({content:observationScript});
    await page.evaluate(()=>(window as any).mountObservation());
    await page.getByRole("button",{name:"Open prompt"}).click();
    const confirm=page.getByRole("button",{name:"Confirm PICK (20)"});
    await expect(confirm).toBeVisible();
    if(changed){
      await page.getByRole("button",{name:"Refresh to OTHER"}).click();
      await expect.poll(()=>page.evaluate(()=>(window as any).readObservationState().source)).toBe(200);
      await expect(confirm).toBeVisible();
    }
    await confirm.click();
    const state=await page.evaluate(()=>(window as any).readObservationState());
    if(changed){
      expect(state.requests).toEqual([]);
      expect(state.errors[0]).toContain("pick bin or SKU changed");
    } else {
      expect(state.requests).toHaveLength(1);
      expect(state.requests[0][5]).toBe(100);
      expect(state.requests[0][6]).toMatchObject({confirmFoundOnShelf:true,foundOnShelfObservation:{
        orderItemId:1,productVariantId:7,warehouseLocationId:100,locationCode:"PICK",systemQty:20,targetPickedQuantity:24,assignmentRevision:"1",
      }});
    }
  });
}
