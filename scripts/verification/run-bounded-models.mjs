/**
 * Run every declared bounded model configuration with a supplied TLC jar.
 * No network, provider, app or database access. No auto-install of Java/TLC.
 * Negative controls must violate the named invariant, not merely fail.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const manifest = JSON.parse(readFileSync(join(root, "verification/model-checks.json"), "utf8"));
const args = process.argv.slice(2);
const checkManifestOnly = args.length===1 && args[0]==="--check-manifest";
function option(name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (!args[i+1] || args[i+1].startsWith("--")) throw new Error(`Missing value for ${name}`);
  return args[i+1];
}
for (let i=0;!checkManifestOnly && i<args.length;i+=2) {
  if (!["--jar","--expected-sha256","--model"].includes(args[i]) || !args[i+1]) throw new Error("Use --jar PATH [--expected-sha256 HASH] [--model NAME]");
}
const files = dir => readdirSync(join(root,dir),{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(dir+"/"+e.name):[dir+"/"+e.name]);
const inventory = files("verification");
const actual = inventory.filter(file=>file.endsWith(".cfg")).sort();
const expected = manifest.checks.map(check=>check.configuration).sort();
const actualModels=inventory.filter(file=>file.endsWith(".tla")).sort();
const declaredModels=[...new Set(manifest.checks.map(check=>check.model))].sort();
if (manifest.version!==1 || JSON.stringify(actual)!==JSON.stringify(expected) || new Set(expected).size!==expected.length
    || JSON.stringify(actualModels)!==JSON.stringify(declaredModels)) {
  throw new Error("Every model configuration must have exactly one declared expected result");
}
for (const model of declaredModels) {
  const group=manifest.checks.filter(check=>check.model===model);
  if (group.filter(check=>check.expected==="pass").length!==1 || !group.some(check=>check.expected==="violation")) {
    throw new Error("Every model needs one positive and at least one deliberate negative control");
  }
}
for (const check of manifest.checks) {
  if (!/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.tla$/.test(check.model) || dirname(check.model)!==dirname(check.configuration)
      || !actual.includes(check.configuration)) {
    throw new Error("Invalid model path");
  }
  const config = readFileSync(join(root,check.configuration),"utf8");
  const model = readFileSync(join(root,check.model),"utf8");
  if (!model.includes(`MODULE ${basename(check.model,".tla")}`)) throw new Error("Model name does not match its source");
  if (check.expected==="pass" && "invariant" in check) throw new Error("Positive controls cannot expect a violation");
  if (check.expected!=="pass" && (check.expected!=="violation" || !/^[A-Za-z][A-Za-z0-9_]*$/.test(check.invariant)
      || !config.split(/\r?\n/).some(line=>/^INVARIANTS?\s/.test(line)&&line.split(/\s+/).includes(check.invariant))
      || !model.includes(check.invariant))) {
    throw new Error("Negative control must expect an invariant named in its configuration");
  }
}
if (checkManifestOnly) {
  console.log(JSON.stringify({version:1,scope:"manifest_validation_not_model_execution",configurations:actual.length}));
  process.exit(0);
}
const jarArg = option("--jar");
if (!jarArg) throw new Error("Supply a locally acquired TLC jar with --jar PATH");
const jar = resolve(jarArg);
const jarSha256 = sha256(jar);
const expectedHash = option("--expected-sha256");
if (expectedHash && (!/^[a-f0-9]{64}$/i.test(expectedHash) || expectedHash.toLowerCase() !== jarSha256)) throw new Error("TLC jar digest mismatch");
const selected = option("--model");
const checks = manifest.checks.filter(check=>!selected||basename(check.model,".tla")===selected);
if (!checks.length) throw new Error("No matching bounded model");
function provenance() {
  try {
    const git = command=>execFileSync("git",command,{cwd:root,encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();
    return git(["status","--porcelain"]) ? null : git(["rev-parse","HEAD"]);
  } catch { return null; }
}
const sourceCommit = provenance();
const startedAt = new Date().toISOString();
const results = [];
for (const check of checks) {
  const temp = mkdtempSync(join(tmpdir(),"echelon-model-"));
  try {
    copyFileSync(join(root,check.model),join(temp,basename(check.model)));
    copyFileSync(join(root,check.configuration),join(temp,basename(check.configuration)));
    const modelName = basename(check.model,".tla");
    const run = spawnSync("java",["-Xmx512m","-XX:+UseParallelGC","-cp",jar,"tlc2.TLC","-workers","1",
      "-metadir",join(temp,"states"),"-config",basename(check.configuration),modelName],
      {cwd:temp,encoding:"utf8",timeout:120_000,maxBuffer:4_000_000});
    const log=(run.stdout??"")+"\n"+(run.stderr??"");
    const violation=/Invariant ([A-Za-z][A-Za-z0-9_]*) is violated/.exec(log)?.[1]??null;
    const stats=/([\d,]+) states generated, ([\d,]+) distinct states found, ([\d,]+) states left on queue/.exec(log);
    const version=/^TLC2 Version ([^\r\n]+)$/m.exec(log)?.[1]??null;
    const status = !run.error && check.expected==="pass" && run.status===0 && /Model checking completed\. No error has been found/.test(log) && stats && Number(stats[3].replaceAll(",",""))===0
      ? "passed" : !run.error && check.expected==="violation" && run.status===12 && violation===check.invariant ? "expected_violation" : "failed";
    const count=i=>stats?Number(stats[i].replaceAll(",","")):null;
    results.push({...check,status,exitCode:run.status,violation,toolVersion:version,
      modelSha256:sha256(join(root,check.model)),configurationSha256:sha256(join(root,check.configuration)),
      generatedStates:count(1),distinctStates:count(2),remainingStates:count(3),
      failureKind:run.error?.code??null});
    console.error(`${check.configuration}: ${status}`);
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
const complete = results.every(result=>result.status!=="failed");
console.log(JSON.stringify({version:1,scope:"bounded_model_runs_not_implementation_or_deployment_acceptance",
  sourceCommit,startedAt,completedAt:new Date().toISOString(),jarSha256,
  status:complete?"passed":"failed",results},null,2));
if (!complete) process.exitCode=1;
