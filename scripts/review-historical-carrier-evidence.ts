/**
 * Exact historical carrier evidence only. A confirmed provider observation
 * is not authority to run the normal dispatch scheduler. Default is read-only;
 * execute stores a review-held command, never a pending/succeeded command.
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Pool } from "pg";
import type { HistoricalCarrierEvidenceReviewInput } from "../server/modules/shipping/carrier-tracking-and-dispatch.api";

function fail(code:string,message:string):never {
  throw Object.assign(new Error(message),{code});
}

export function parseHistoricalCarrierEvidenceFlags(argv: readonly string[]) {
  if(argv.includes("--help")) return {help:true as const};
  const valid=new Set(["--dry-run","--execute"]);
  const values=new Map<string,string>();const seen=new Set<string>();
  for(const arg of argv) {
    const i=arg.indexOf("=");const key=i<0?arg:arg.slice(0,i);
    if(seen.has(key)) fail("INVALID_ARGUMENT","Duplicate flag");
    seen.add(key);
    if(valid.has(arg)) continue;
    if(i<0||!["--label-id","--operator","--reason","--review-hash"].includes(key)) fail("INVALID_ARGUMENT","Unknown argument");
    const value=arg.slice(i+1).trim();
    if(!value) fail("INVALID_ARGUMENT","Blank argument");
    values.set(key,value);
  }
  if(seen.has("--dry-run")&&seen.has("--execute"))fail("INVALID_ARGUMENT","Select one mode");
  const labelText=values.get("--label-id")??"";
  const labelId=Number(labelText);
  const operator=values.get("--operator")??"",reason=values.get("--reason")??"";
  const execute=seen.has("--execute"),reviewHash=values.get("--review-hash")??null;
  if(!/^[1-9][0-9]*$/.test(labelText)||!Number.isSafeInteger(labelId)||!operator||operator.length>200||!reason||reason.length>500
    ||(execute&&!/^[a-f0-9]{64}$/.test(reviewHash??""))||(!execute&&reviewHash!==null)) fail("INVALID_ARGUMENT","Exact provider label, operator, reason and execute review hash required");
  return {help:false as const,labelId,operator,reason,execute,reviewHash};
}

export async function loadHistoricalLabelIdentity(pool: Pick<Pool,"connect">, labelId:number, operator:string,reason:string):Promise<HistoricalCarrierEvidenceReviewInput>{
  const client=await pool.connect();
  try{
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query("SET LOCAL lock_timeout='500ms'");
    const {rows}=await client.query(`SELECT id,provider_label_id,carrier,tracking_number FROM wms.shipping_provider_labels
      WHERE id=$1 AND provider='shipstation' AND label_status='active' AND label_direction='outbound'
        AND voided_at IS NULL AND carrier IS NOT NULL`,[labelId]);
    const row=rows[0];
    if(rows.length!==1||Number(row.id)!==labelId)fail("HISTORICAL_CARRIER_EVIDENCE_UNPROVEN","Exact active outbound provider label required");
    return {shippingProviderLabelId:labelId,providerLabelId:row.provider_label_id,carrierCode:row.carrier,trackingNumber:row.tracking_number,operator,reason};
  }finally{try{await client.query("ROLLBACK")}finally{client.release()}}
}

async function main(argv:readonly string[]){
  const flags=parseHistoricalCarrierEvidenceFlags(argv);
  if(flags.help){
    console.log("Usage: npx tsx scripts/review-historical-carrier-evidence.ts --dry-run --label-id=N --operator=TEXT --reason=TEXT\nExecute only with --execute --review-hash=HASH after exact review. No shipment, inventory or provider changes.");
    return;
  }
  const {db,pool}=await import("../server/db");
  try{
    const {createDrizzleCarrierTrackingRepository,CarrierTrackingService,makeCarrierTrackingLogger,systemCarrierTrackingClock}=await import("../server/modules/shipping/carrier-tracking-and-dispatch.api");
    const {createShipStationTrackingEventsClient}=await import("../server/modules/shipping/shipstation-tracking-transport.api");
    const service=new CarrierTrackingService({repository:createDrizzleCarrierTrackingRepository(db),clock:systemCarrierTrackingClock,logger:makeCarrierTrackingLogger(),
      trackingEventsClient:createShipStationTrackingEventsClient({minimumRequestIntervalMs:1200,requestTimeoutMs:10000})});
    const identity=await loadHistoricalLabelIdentity(pool,flags.labelId,flags.operator,flags.reason);
    const result=flags.execute?await service.captureReviewedHistoricalCarrierEvidence(identity,flags.reviewHash!):await service.previewHistoricalCarrierEvidence(identity);
    console.log(JSON.stringify(result));
  }finally{await pool.end()}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  void main(process.argv.slice(2)).catch(error=>{
    const code=String(error?.code??"HISTORICAL_CARRIER_EVIDENCE_FAILED");
    console.error(/^[A-Z0-9_]{1,100}$/.test(code)?code:"HISTORICAL_CARRIER_EVIDENCE_FAILED");
    process.exitCode=1;
  });
}