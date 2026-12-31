import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response, type NextFunction } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const h=vi.hoisted(()=>({setter:vi.fn(),patch:vi.fn(),create:vi.fn(),allowed:true}));
vi.mock("../../../../routes/middleware",()=>({
  requirePermission:(module:string,action:string)=>(req:Request,res:Response,next:NextFunction)=>{
    if(module==="inventory"&&action==="edit"&&!h.allowed) return res.status(403).json({error:"Forbidden"});
    Object.assign(req,{session:{user:{id:"manager-1"}}}); next();
  },
}));
vi.mock("../../../../storage/base",()=>({db:{}}));
vi.mock("../../",()=>({createBinAssignmentService:()=>({}),warehouseStorage:{
  setWarehouseReplenishmentFeeder:h.setter, updateWarehouseLocation:h.patch,createWarehouseLocation:h.create,
}}));
vi.mock("../../../catalog",()=>({catalogStorage:{}}));
vi.mock("../../../inventory",()=>({inventoryStorage:{}}));
import { registerWarehouseRoutes } from "../../interfaces/http/warehouse.routes";
describe("designated replenishment feeder HTTP owner",()=>{
  let server:http.Server,base:string;
  beforeEach(async()=>{
    vi.resetAllMocks();h.allowed=true;h.setter.mockResolvedValue({id:11,parentLocationId:12,warehouseId:1});
    const app=express();app.use(express.json());registerWarehouseRoutes(app);
    server=http.createServer(app);await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async()=>{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
  const request=(method:string,path:string,body:unknown)=>fetch(base+path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const path="/api/warehouse/locations/11/replenishment-feeder";
  it("uses signed-in edit owner and expected old value, not generic metadata",async()=>{
    const res=await request("PUT",path,{expectedParentLocationId:null,parentLocationId:12});
    expect(res.status).toBe(200);expect(await res.json()).toMatchObject({parentLocationId:12});
    expect(h.setter).toHaveBeenCalledWith(11,{expectedParentLocationId:null,parentLocationId:12},"manager-1");
    expect(h.patch).not.toHaveBeenCalled();
  });
  it("denies a view-only operator before any mutation",async()=>{
    h.allowed=false;expect((await request("PUT",path,{expectedParentLocationId:null,parentLocationId:12})).status).toBe(403);
    expect(h.setter).not.toHaveBeenCalled();
  });
  it.each([{parentLocationId:12},{expectedParentLocationId:null,parentLocationId:-1},{expectedParentLocationId:null,parentLocationId:12,actor:"other"}])("rejects malformed or actor-injecting payload %j",async body=>{
    expect((await request("PUT",path,body)).status).toBe(400);
    expect(h.setter).not.toHaveBeenCalled();
  });
  it("rejects generic metadata feeder changes",async()=>{
    expect((await request("PATCH","/api/warehouse/locations/11",{parentLocationId:12})).status).toBe(400);
    expect(h.patch).not.toHaveBeenCalled();expect(h.setter).not.toHaveBeenCalled();
  });
  it("returns exact active-work conflict without hiding it as 500",async()=>{
    h.setter.mockRejectedValue({cause:{code:"23514",constraint:"warehouse_replen_feeder_active_work",message:"Resolve open work first."}});
    const res=await request("PUT",path,{expectedParentLocationId:null,parentLocationId:12});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({error:"Resolve open work first.",details:{code:"WAREHOUSE_REPLEN_FEEDER_ACTIVE_WORK"}});
  });
});