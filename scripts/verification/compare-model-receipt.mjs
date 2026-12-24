/** Compare a supplied CI receipt with the source catalog, entirely offline.
 * This checks consistency, not receipt authenticity or deployed correctness.
 */
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const commit = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
const validModel = value => typeof value === "string" && /^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.tla$/.test(value);
const validCfg = value => typeof value === "string" && /^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.cfg$/.test(value);
const validCheck = value => value && validModel(value.model) && validCfg(value.configuration) &&
  path.posix.dirname(value.model) === path.posix.dirname(value.configuration) && hash(value.modelSha256) && hash(value.configurationSha256) &&
  (value.expected === "pass" || (value.expected === "violation" && typeof value.invariant === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(value.invariant)));
const boundedArray = value => Array.isArray(value) && value.length > 0 && value.length <= 1000;
const scope = "supplied_receipt_consistency_not_authentication_or_deployment";

export function compareBoundedModelReceipt(catalog, receipt) {
  const manifest = catalog?.modelReceiptManifest;
  const expected = manifest?.checks;
  const actual = receipt?.results;
  const report = {version:1,scope,status:"invalid_input",sourceCommit:null,receiptJarSha256:null,positiveExpected:0,negativeExpected:0,matched:0,issues:[]};
  const stop = reason => ({...report,issues:[{reason}]});
  if (manifest?.version !== 1 || manifest.scope !== "expected_results_not_execution" || !boundedArray(expected) || !expected.every(validCheck) ||
      new Set(expected.map(check=>check.configuration)).size !== expected.length || receipt?.version !== 1 ||
      receipt.scope !== "bounded_model_runs_not_implementation_or_deployment_acceptance" || !hash(receipt.jarSha256) || !boundedArray(actual)) return stop("invalid_manifest_or_receipt");
  report.positiveExpected=expected.filter(check=>check.expected==="pass").length;
  report.negativeExpected=expected.length-report.positiveExpected;
  if (!commit(catalog.sourceCommit) || !commit(receipt.sourceCommit)) return {...stop("exact_source_commit_required"),status:"source_unconfirmed"};
  if (catalog.sourceCommit.toLowerCase()!==receipt.sourceCommit.toLowerCase()) return {...stop("source_commit_mismatch"),status:"source_mismatch"};
  report.sourceCommit=catalog.sourceCommit.toLowerCase();
  report.receiptJarSha256=receipt.jarSha256;
  const actualByConfig = new Map();
  const expectedNames = new Set(expected.map(check=>check.configuration));
  let extras = 0, duplicates = 0;
  for (const result of actual) {
    if (!result || !expectedNames.has(result.configuration)) {extras++;continue;}
    if (actualByConfig.has(result.configuration)) duplicates++;
    else actualByConfig.set(result.configuration,result);
  }
  if (extras) report.issues.push({reason:"unexpected_configurations",count:extras});
  if (duplicates) report.issues.push({reason:"duplicate_configurations",count:duplicates});
  if (receipt.status!=="passed") report.issues.push({reason:"receipt_not_passed"});
  for (const check of expected) {
    const result=actualByConfig.get(check.configuration);
    const issue=reason=>report.issues.push({configuration:check.configuration,reason});
    if (!result) {issue("missing_result");continue;}
    if (result.model!==check.model || result.expected!==check.expected || result.modelSha256!==check.modelSha256 || result.configurationSha256!==check.configurationSha256) {
      issue("source_or_expectation_mismatch");continue;
    }
    if (check.expected==="pass") {
      if (result.status!=="passed" || result.exitCode!==0 || result.failureKind!==null || result.violation!==null || result.remainingStates!==0 || !Number.isSafeInteger(result.distinctStates) || result.distinctStates<1 || !Number.isSafeInteger(result.generatedStates) || result.generatedStates<result.distinctStates) {
        issue("positive_result_not_proven_in_receipt");continue;
      }
    } else if (result.status!=="expected_violation" || result.exitCode!==12 || result.failureKind!==null || result.invariant!==check.invariant || result.violation!==check.invariant) {
      issue("specific_counterexample_not_observed");continue;
    }
    report.matched++;
  }
  report.status=report.issues.length===0?"consistent":"incomplete_or_mismatch";
  return report;
}

function readBoundedJSON(file) {
  if (!statSync(file).isFile() || statSync(file).size>2_000_000) throw new Error("invalid input size");
  const data=readFileSync(file);
  if (data.length>2_000_000) throw new Error("invalid input size");
  return JSON.parse(data.toString("utf8"));
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length!==4) throw new Error("invalid argument count");
    const result=compareBoundedModelReceipt(readBoundedJSON(process.argv[2]),readBoundedJSON(process.argv[3]));
    console.log(JSON.stringify(result,null,2));
    if(result.status!=="consistent")process.exitCode=1;
  } catch {
    // Never echo arbitrary paths, untrusted file contents, or parser exceptions.
    console.error("Provide a bounded catalog JSON and CI model-results.json: node scripts/verification/compare-model-receipt.mjs CATALOG RECEIPT");
    process.exitCode=1;
  }
}
