import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import express,{type Request,type Response,type NextFunction} from "express";
import {createServer,type Server} from "node:http";
import type {AddressInfo} from "node:net";
vi.mock("../../../../db",()=>({pool:{}}));
vi.mock("../../../../routes/middleware",()=>({requirePermission:(resource:string,action:string)=>(req:Request,res:Response,next:NextFunction)=>{
  if(!req.headers.authorization)return res.sendStatus(401);
  if(!String(req.headers.authorization).split(",").includes(resource+":"+action))return res.sendStatus(403);next();}}));
import {registerOrderEditDiagnosticRoutes} from "../../interfaces/http/order-edit-diagnostic.routes";
import type {readOrderEditDiagnostic} from "../../application/order-edit-diagnostic.service";
const grants=["operations:view","operations:view_technical","orders:view","orders:edit","shipments:view"];
const id="00000000-0000-4000-8000-000000000101";
describe("order-edit diagnostic HTTP boundary",()=>{
  let server:Server,url:string;const read=vi.fn<(id:string)=>ReturnType<typeof readOrderEditDiagnostic>>();
  beforeEach(async()=>{read.mockReset().mockRejectedValue(new Error("synthetic-private-db-error"));const app=express();registerOrderEditDiagnosticRoutes(app,read);server=createServer(app);
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));url="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api/operations/diagnostics/order-edit/";});
  afterEach(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  it("rejects anonymous callers",async()=>{expect((await fetch(url+id)).status).toBe(401);expect(read).not.toHaveBeenCalled();});
  it.each(grants)("requires %s",async missing=>{expect((await fetch(url+id,{headers:{authorization:grants.filter(g=>g!==missing).join(",")}})).status).toBe(403);expect(read).not.toHaveBeenCalled();});
  it.each(["not-uuid",id+"?orderId=1"])("rejects unscoped inputs %s",async path=>{expect((await fetch(url+path,{headers:{authorization:grants.join(",")}})).status).toBe(400);expect(read).not.toHaveBeenCalled();});
  it("reports not found separately from timeout or failure",async()=>{
    read.mockResolvedValueOnce(null);const headers={authorization:grants.join(",")};
    expect((await fetch(url+id,{headers})).status).toBe(404);const r=await fetch(url+id,{headers});expect(r.status).toBe(503);expect(r.headers.get("cache-control")).toBe("private, no-store");expect(await r.text()).not.toContain("synthetic-private");expect(read.mock.calls).toEqual([[id],[id]]);
  });
});
