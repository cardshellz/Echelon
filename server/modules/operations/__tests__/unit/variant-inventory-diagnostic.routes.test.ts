import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import express,{type Request,type Response,type NextFunction} from "express";
import {createServer,type Server} from "node:http";
import type {AddressInfo} from "node:net";
vi.mock("../../../../db",()=>({pool:{}}));
vi.mock("../../../../routes/middleware",()=>({
  requirePermission:(resource:string,action:string)=>(req:Request,res:Response,next:NextFunction)=>{
    if(!req.headers.authorization)return res.sendStatus(401);
    if(!String(req.headers.authorization).split(",").includes(resource+":"+action))return res.sendStatus(403);
    next();
  },
}));
import {registerVariantInventoryDiagnosticRoutes} from "../../interfaces/http/variant-inventory-diagnostic.routes";
import type {readVariantInventoryDiagnostic} from "../../application/variant-inventory-diagnostic.service";
const grants=["operations:view","operations:view_technical","inventory:view"];
describe("variant evidence HTTP boundaries",()=>{
 let server:Server,url:string;
 const read=vi.fn<(variant:number,warehouse:number)=>ReturnType<typeof readVariantInventoryDiagnostic>>();
 beforeEach(async()=>{
   read.mockReset();read.mockRejectedValue(new Error("synthetic-private-db-error"));
   const app=express();registerVariantInventoryDiagnosticRoutes(app,read);server=createServer(app);
   await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
   url="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api/operations/diagnostics/inventory/";
 });
 afterEach(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 it("rejects anonymous callers",async()=>{expect((await fetch(url+"50/10")).status).toBe(401);expect(read).not.toHaveBeenCalled();});
 it.each(grants)("requires %s",async missing=>{
   expect((await fetch(url+"50/10",{headers:{authorization:grants.filter(p=>p!==missing).join(",")}})).status).toBe(403);
   expect(read).not.toHaveBeenCalled();
 });
 it.each(["0/10","50/0","2147483648/10","50/2147483648","50x/10"])("rejects malformed identifiers %s",async path=>{
   expect((await fetch(url+path,{headers:{authorization:grants.join(",")}})).status).toBe(400);
   expect(read).not.toHaveBeenCalled();
 });
 it("returns sanitized retryable error and exact IDs",async()=>{
   const r=await fetch(url+"50/10",{headers:{authorization:grants.join(",")}});
   expect(r.status).toBe(503);expect(r.headers.get("cache-control")).toBe("private, no-store");
   expect(read).toHaveBeenCalledExactlyOnceWith(50,10);
   expect(await r.text()).not.toContain("synthetic-private");
 });
});
