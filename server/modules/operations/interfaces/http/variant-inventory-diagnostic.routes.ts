import type { Express } from "express";
import { pool } from "../../../../db";
import { requirePermission } from "../../../../routes/middleware";
import { limitPageRead } from "../../../../platform/http/page-read-limit";
import { logger } from "../../../../platform/observability/logger";
import { readVariantInventoryDiagnostic } from "../../application/variant-inventory-diagnostic.service";

const parseId=(raw:unknown) => typeof raw==="string"&&/^[1-9][0-9]{0,9}$/.test(raw)&&Number(raw)<=2147483647 ? Number(raw):null;
export function registerVariantInventoryDiagnosticRoutes(app:Express,read=(variantId:number,warehouseId:number)=>readVariantInventoryDiagnostic(pool,variantId,warehouseId)){
  app.get("/api/operations/diagnostics/inventory/:variantId/:warehouseId",
    requirePermission("operations","view"),requirePermission("operations","view_technical"),requirePermission("inventory","view"),
    limitPageRead(async(req,res)=>{
      res.setHeader("Cache-Control","private, no-store");
      const variantId=parseId(req.params.variantId),warehouseId=parseId(req.params.warehouseId);
      if(variantId===null||warehouseId===null)return res.status(400).json({code:"INVALID_VARIANT_WAREHOUSE_ID"});
      try{return res.json(await read(variantId,warehouseId));}
      catch{
        logger.warn("operations.variant_inventory_diagnostic.unavailable",{variantId,warehouseId,outcome:"unavailable"});
        return res.status(503).json({code:"VARIANT_INVENTORY_DIAGNOSTIC_UNAVAILABLE",error:"Inventory evidence unavailable. Retry."});
      }
    }),
  );
}
