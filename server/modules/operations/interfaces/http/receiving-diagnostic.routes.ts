import type { Express } from "express";
import { pool } from "../../../../db";
import { requirePermission } from "../../../../routes/middleware";
import { limitPageRead } from "../../../../platform/http/page-read-limit";
import { logger } from "../../../../platform/observability/logger";
import { readReceivingDiagnostic } from "../../application/receiving-diagnostic.service";

export function registerReceivingDiagnosticRoutes(app:Express,read=(receiptId:number)=>readReceivingDiagnostic(pool,receiptId)){
  app.get("/api/operations/diagnostics/receiving/:receiptId",
    requirePermission("operations","view"),requirePermission("operations","view_technical"),
    requirePermission("purchasing","view"),requirePermission("inventory","view"),
    limitPageRead(async(req,res)=>{
      res.setHeader("Cache-Control","private, no-store");
      const raw=req.params.receiptId;
      if(typeof raw!=="string"||!/^[1-9][0-9]{0,9}$/.test(raw)||Number(raw)>2147483647)
        return res.status(400).json({code:"INVALID_RECEIVING_ORDER_ID"});
      try{
        const evidence=await read(Number(raw));
        if(!evidence)return res.status(404).json({code:"RECEIVING_ORDER_NOT_FOUND"});
        return res.json(evidence);
      }catch{
        logger.warn("operations.receiving_diagnostic.unavailable",{receivingOrderId:Number(raw),outcome:"unavailable"});
        return res.status(503).json({code:"RECEIVING_DIAGNOSTIC_UNAVAILABLE",error:"Receiving evidence unavailable. Retry."});
      }
    }),
  );
}
