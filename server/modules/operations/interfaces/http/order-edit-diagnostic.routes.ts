import type { Express } from "express";
import { z } from "zod";
import { pool } from "../../../../db";
import { requirePermission } from "../../../../routes/middleware";
import { limitPageRead } from "../../../../platform/http/page-read-limit";
import { logger } from "../../../../platform/observability/logger";
import { readOrderEditDiagnostic } from "../../application/order-edit-diagnostic.service";

export function registerOrderEditDiagnosticRoutes(app:Express,read=(operationId:string)=>readOrderEditDiagnostic(pool,operationId)){
  app.get("/api/operations/diagnostics/order-edit/:operationId",
    requirePermission("operations","view"),requirePermission("operations","view_technical"),
    requirePermission("orders","view"),requirePermission("orders","edit"),requirePermission("shipments","view"),
    limitPageRead(async(req,res)=>{
      res.setHeader("Cache-Control","private, no-store");
      const id=z.string().uuid().safeParse(req.params.operationId);
      if(!id.success||Object.keys(req.query).length)return res.status(400).json({code:"INVALID_ORDER_EDIT_OPERATION_ID"});
      try{const result=await read(id.data);return result?res.json(result):res.status(404).json({code:"ORDER_EDIT_OPERATION_NOT_FOUND"});}
      catch{logger.warn("operations.order_edit_diagnostic.unavailable",{operationId:id.data,outcome:"unavailable"});
        return res.status(503).json({code:"ORDER_EDIT_DIAGNOSTIC_UNAVAILABLE",error:"Order-edit evidence unavailable. Retry."});}
    }),
  );
}
