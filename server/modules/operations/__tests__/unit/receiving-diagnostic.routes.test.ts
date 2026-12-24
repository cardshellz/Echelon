import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import express,{type Request,type Response,type NextFunction} from "express";
import { createServer,type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { readReceivingDiagnostic } from "../../application/receiving-diagnostic.service";
vi.mock("../../../../db",()=>({pool:{}}));
vi.mock("../../../../routes/middleware",()=>({
 requirePermission:(resource:string,action:string)=>(req:Request,res:Response,next:NextFunction)=>{
   if(!req.headers.authorization)return res.sendStatus(401);
   if(!String(req.headers.authorization).split(",").includes(resource+":"+action))return res.sendStatus(403);
   next();
 },
}));
import { registerReceivingDiagnosticRoutes } from "../../interfaces/http/receiving-diagnostic.routes";
const grants=["operations:view","operations:view_technical","inventory:view","purchasing:view"];
describe("receiving diagnostic permission and read-only error boundary",()=>{
 let server:Server,url:string;
 const read=vi.fn<(id:number)=>ReturnType<typeof readReceivingDiagnostic>>();
 beforeEach(async()=>{
   read.mockReset().mockResolvedValue(null);
   const app=express();registerReceivingDiagnosticRoutes(app,read);server=createServer(app);
   await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
   url="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api/operations/diagnostics/receiving/";
 });
 afterEach(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 it("denies anonymous callers",async()=>{expect((await fetch(url+"50")).status).toBe(401);expect(read).not.toHaveBeenCalled();});
 it.each(grants)("requires %s independently",async(missing)=>{
   expect((await fetch(url+"50",{headers:{authorization:grants.filter(grant=>grant!==missing).join(",")}})).status).toBe(403);
   expect(read).not.toHaveBeenCalled();
 });
 it.each(["0","-1","1x","2147483648"])("denies noncanonical receipt ID %s",async(id)=>{
   expect((await fetch(url+id,{headers:{authorization:grants.join(",")}})).status).toBe(400);
   expect(read).not.toHaveBeenCalled();
 });
 it("distinguishes absent receipt from unavailable evidence without leaking driver text",async()=>{
   const headers={authorization:grants.join(",")};
   expect((await fetch(url+"50",{headers})).status).toBe(404);
   read.mockRejectedValueOnce(new Error("synthetic-private-driver-error"));
   const failed=await fetch(url+"50",{headers});
   expect(failed.status).toBe(503);expect(failed.headers.get("cache-control")).toBe("private, no-store");
   expect(await failed.text()).not.toContain("synthetic-private-driver-error");
 });
});
