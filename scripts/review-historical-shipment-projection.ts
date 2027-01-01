/** Exact reviewed historical WMS header projection; dry-run by default. */
import path from "node:path";
import {fileURLToPath} from "node:url";
function fail():never{throw Object.assign(new Error("Exact header, label, actor, reason and reviewed hash required"),{code:"INVALID_ARGUMENT"})}
export function parseHistoricalProjectionFlags(argv:readonly string[]){
  if(argv.length===1&&argv[0]==="--help") return {help:true as const};
  const map=new Map<string,string>();
  for(const flag of argv){
    const p=flag.indexOf("="),key=p===-1?flag:flag.slice(0,p);
    if(map.has(key))fail();
    if(key==="--dry-run"||key==="--execute"||key==="--split-child-projection"){if(p!==-1)fail();map.set(key,"true");continue}
    if(p<0||!["--shipment-id","--label-id","--actor","--reason","--review-hash"].includes(key)||!flag.slice(p+1).trim())fail();
    map.set(key,flag.slice(p+1).trim());
  }
  if(map.has("--dry-run")&&map.has("--execute"))fail();
  const ship=map.get("--shipment-id")??"",label=map.get("--label-id")??"";
  const shipmentId=Number(ship),labelId=Number(label),actor=map.get("--actor")??"",reason=map.get("--reason")??"";
  const execute=map.has("--execute"),reviewHash=map.get("--review-hash");
  if(!/^[1-9][0-9]*$/.test(ship)||!/^[1-9][0-9]*$/.test(label)||!Number.isSafeInteger(shipmentId)||shipmentId>2147483647||
    !Number.isSafeInteger(labelId)||!actor||actor.length>200||!reason||reason.length>500||
    (execute&&!/^[a-f0-9]{64}$/.test(reviewHash??""))||(!execute&&reviewHash!==undefined))fail();
  return {help:false as const,input:{shipmentId,labelId,actor,reason,...(map.has("--split-child-projection")?{splitChildProjection:true as const}:{})},reviewHash};
}
async function main(args:readonly string[]){
  const flags=parseHistoricalProjectionFlags(args);
  if(flags.help){console.log("Usage: tsx scripts/review-historical-shipment-projection.ts --dry-run --shipment-id=N --label-id=N --actor=TEXT --reason=TEXT [--split-child-projection]; execute requires --execute --review-hash=HASH");return}
  const {pool}=await import("../server/db");
  try{
    const {ReviewedHistoricalShipmentProjectionRepository}=await import("../server/modules/wms/cutover-and-dispatch.api");
    const {prepareHistoricalShipmentProjectionPublicationFence}=await import("../server/modules/inventory-planning/historical-shipment-projection-publication.api");
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,prepareHistoricalShipmentProjectionPublicationFence);
    const result=await repo.run(flags.input,flags.reviewHash);
    // Do not print tracking numbers, cost or full internal evidence. The WMS
    // owner keeps the full hash-bound receipt; the operator sees exact scope.
    if(result.status==="ready"){
      console.log(JSON.stringify({status:result.status,reviewHash:result.reviewHash,shipmentId:flags.input.shipmentId,labelId:flags.input.labelId,
        physicalShipmentId:result.proof.package.id,carrierCommandId:result.proof.carrier.command_id,
        members:result.proof.members.map(x=>({sourceId:x.source_id,physicalItemId:x.physical_item_id,variantId:x.variant_id,quantity:x.quantity})),effect:result.effect}));
    }else console.log(JSON.stringify(result));
  }finally{await pool.end()}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) void main(process.argv.slice(2)).catch(error=>{
  const code=String(error?.code??"HISTORICAL_PROJECTION_FAILED");
  console.error(/^[A-Z0-9_]{1,100}$/.test(code)?code:"HISTORICAL_PROJECTION_FAILED");
  process.exitCode=1;
});
