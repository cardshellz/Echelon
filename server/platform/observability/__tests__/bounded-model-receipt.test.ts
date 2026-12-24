import { describe, expect, it } from "vitest";
import { compareBoundedModelReceipt } from "../../../../scripts/verification/compare-model-receipt.mjs";
const full="a".repeat(40), model="verification/sample/Example.tla",positive="verification/sample/Example.cfg",negative="verification/sample/negative.cfg";
const hashes={modelSha256:"b".repeat(64),configurationSha256:"c".repeat(64)};
const base=()=>({catalog:{sourceCommit:full,modelReceiptManifest:{version:1,scope:"expected_results_not_execution",checks:[
  {model,configuration:positive,expected:"pass",...hashes},{model,configuration:negative,expected:"violation",invariant:"NoDuplicate",...hashes}]}},
  receipt:{version:1,scope:"bounded_model_runs_not_implementation_or_deployment_acceptance",sourceCommit:full,jarSha256:"d".repeat(64),status:"passed",results:[
    {model,configuration:positive,expected:"pass",...hashes,status:"passed",exitCode:0,failureKind:null,violation:null,remainingStates:0,distinctStates:15,generatedStates:21},
    {model,configuration:negative,expected:"violation",invariant:"NoDuplicate",...hashes,status:"expected_violation",exitCode:12,failureKind:null,violation:"NoDuplicate",remainingStates:2,distinctStates:4,generatedStates:8}]}});
describe("offline bounded CI receipt consistency",()=>{
  it("matches all exact positive and named negative source hashes but makes no deployment claim",()=>{
    const {catalog,receipt}=base();expect(compareBoundedModelReceipt(catalog,receipt)).toMatchObject({status:"consistent",scope:"supplied_receipt_consistency_not_authentication_or_deployment",sourceCommit:full,receiptJarSha256:"d".repeat(64),positiveExpected:1,negativeExpected:1,matched:2,issues:[]});
  });
  it.each(["unknown","abcdef0",null])("refuses an incomplete source commit %s",sourceCommit=>{const {catalog,receipt}=base();expect(compareBoundedModelReceipt({...catalog,sourceCommit},receipt).status).toBe("source_unconfirmed");});
  it("refuses another exact revision",()=>{const {catalog,receipt}=base();expect(compareBoundedModelReceipt(catalog,{...receipt,sourceCommit:"b".repeat(40)}).status).toBe("source_mismatch");});
  it("detects missing, duplicate and foreign results without echoing arbitrary data",()=>{
    const {catalog,receipt}=base();receipt.results=[receipt.results[0],receipt.results[0],{...receipt.results[0],configuration:"private arbitrary input"}];
    const result=compareBoundedModelReceipt(catalog,receipt);expect(result).toMatchObject({status:"incomplete_or_mismatch",matched:1,issues:expect.arrayContaining([{reason:"unexpected_configurations",count:1},{reason:"duplicate_configurations",count:1},{reason:"missing_result",configuration:negative}])});expect(JSON.stringify(result)).not.toContain("private arbitrary input");
  });
  it("requires positive exhaustion and the exact deliberate violation name",()=>{
    const {catalog,receipt}=base();receipt.results[0].remainingStates=1;receipt.results[1].violation="OtherInvariant";
    expect(compareBoundedModelReceipt(catalog,receipt)).toMatchObject({matched:0,issues:[{configuration:positive,reason:"positive_result_not_proven_in_receipt"},{configuration:negative,reason:"specific_counterexample_not_observed"}]});
  });
  it("rejects source hash mismatch and an unsuccessful receipt overall",()=>{
    const {catalog,receipt}=base();receipt.results[0].configurationSha256="e".repeat(64);receipt.status="failed";
    expect(compareBoundedModelReceipt(catalog,receipt)).toMatchObject({status:"incomplete_or_mismatch",matched:1,issues:[{reason:"receipt_not_passed"},{configuration:positive,reason:"source_or_expectation_mismatch"}]});
  });
});
