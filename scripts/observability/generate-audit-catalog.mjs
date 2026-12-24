import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import ts from "typescript";

const posix = path.posix;
const ROOT = process.cwd();
function walk(dir) {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => entry.isDirectory() ? walk(posix.join(dir, entry.name)) : [posix.join(dir, entry.name)]);
}
const tsFile = file => /\.(?:ts|tsx)$/.test(file) && !file.endsWith(".d.ts");
const isTest = file => file.includes("/__tests__/") || /\.(?:test|spec)\.[tj]sx?$/.test(file);
const moduleOf = file => /^server\/modules\/([^/]+)\//.exec(file)?.[1] ?? null;
const modules = readdirSync("server/modules", {withFileTypes: true}).filter(e => e.isDirectory()).map(e => e.name).sort();
const coverage = JSON.parse(readFileSync("docs/observability/workflow-coverage.json", "utf8"));
const covered = [...new Set(coverage.workflows.flatMap(w => w.implementationModules))].sort();
if (JSON.stringify(modules) !== JSON.stringify(covered)) throw new Error("Workflow catalog must account for every server module");
const files = walk("server").filter(tsFile);
const sourceFiles = files.filter(f => !isTest(f));
for (const workflow of coverage.workflows) {
  if (workflow.status !== "deferred" && !workflow.auditStartingPoints?.length) throw new Error(`Missing audit starting points for ${workflow.domain}`);
  for (const file of workflow.auditStartingPoints ?? []) if (!sourceFiles.includes(file)) throw new Error(`Missing audit source: ${file}`);
}
// The verification register is a source map, not a report of executed tests.
const verification = JSON.parse(readFileSync("docs/observability/formal-verification-register.json", "utf8"));
if (verification.version !== 1 ||
    JSON.stringify(verification.domains.map(row => row.domain)) !== JSON.stringify(coverage.workflows.map(row => row.domain))) {
  throw new Error("Verification register must cover the exact business systems");
}
// Every positive configuration must have a real business-domain starting point.
// Negative controls remain in the model manifest, not claims of satisfied proof.
const modelManifest = JSON.parse(readFileSync("verification/model-checks.json", "utf8"));
const positiveModels = new Map(modelManifest.checks.filter(check => check.expected === "pass")
  .map(check => [check.configuration, check.model]));
const mappedPositiveModels = new Set();
const contentHash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const modelReceiptManifest = {
  version: 1, scope: "expected_results_not_execution", artifactName: "bounded-model-receipt",
  checks: modelManifest.checks.map(check => {
    if (!/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.tla$/.test(check.model) ||
        !/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.cfg$/.test(check.configuration) ||
        posix.dirname(check.model) !== posix.dirname(check.configuration) ||
        !["pass","violation"].includes(check.expected) ||
        (check.expected === "violation" && !/^[A-Za-z][A-Za-z0-9_]*$/.test(check.invariant))) {
      throw new Error("Invalid expected model configuration");
    }
    return {model:check.model,configuration:check.configuration,expected:check.expected,
      ...(check.expected === "violation" ? {invariant:check.invariant} : {}),
      modelSha256:contentHash(check.model),configurationSha256:contentHash(check.configuration)};
  }),
};
if (modelManifest.version!==1 || new Set(modelReceiptManifest.checks.map(check=>check.configuration)).size!==modelReceiptManifest.checks.length)
  throw new Error("Duplicate or unsupported model manifest");
function hasNamedTest(file, name) {
  const text = readFileSync(file, "utf8");
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        ["it", "test"].includes(node.expression.text) && ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text === name) found = true;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(ast);
  return found;
}
for (const [index, row] of verification.domains.entries()) {
  const deferred = coverage.workflows[index].status === "deferred";
  if (row.acceptance !== (deferred ? "deferred" : "not_verified") || !row.requirements.length) {
    throw new Error(`Invalid verification obligation: ${row.domain}`);
  }
  for (const requirement of row.requirements) {
    if (!requirement.invariant || !requirement.remainingProof || (!deferred && !requirement.evidence.length)) {
      throw new Error(`Missing verification evidence or acceptance gap: ${row.domain}`);
    }
    for (const evidence of requirement.evidence) {
      if (evidence.kind === "bounded_model") {
        if (!/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.tla$/.test(evidence.file)
          || !/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.cfg$/.test(evidence.configuration)
          || positiveModels.get(evidence.configuration) !== evidence.file
          || !readFileSync(evidence.file, "utf8").includes(evidence.caseName)
          || !readFileSync(evidence.configuration, "utf8").split(/\r?\n/).some(line =>
            /^INVARIANTS?\s/.test(line) && line.trim().split(/\s+/).includes(evidence.caseName))) {
          throw new Error(`Invalid model evidence reference: ${evidence.file}`);
        }
        mappedPositiveModels.add(evidence.configuration);
      } else if (!["postgres", "unit"].includes(evidence.kind) || !files.includes(evidence.file) || !isTest(evidence.file)
        || (evidence.kind === "postgres" && !evidence.file.includes("/integration/"))
        || !hasNamedTest(evidence.file, evidence.caseName)) {
        throw new Error(`Invalid test evidence reference: ${evidence.file}`);
      }
    }
  }
}
const unmappedPositiveModels = [...positiveModels.keys()].filter(configuration => !mappedPositiveModels.has(configuration));
if (unmappedPositiveModels.length) throw new Error(`Unmapped positive model configurations: ${unmappedPositiveModels.join(", ")}`);
const moduleStats = new Map(modules.map(module => [module, {
  module, domains: coverage.workflows.filter(w => w.implementationModules.includes(module)).map(w => w.domain),
  sourceFiles: 0, tests: {unit: 0, integration: 0, other: 0}, publicInterfaces: [], dependencies: [],
}]));
for (const file of files) {
  const stats = moduleStats.get(moduleOf(file));
  if (!stats) continue;
  if (isTest(file)) {
    const type = file.includes("/integration/") || file.endsWith(".integration.test.ts") ? "integration"
      : file.includes("/unit/") || file.endsWith(".unit.test.ts") ? "unit" : "other";
    stats.tests[type]++;
  } else {
    stats.sourceFiles++;
    if (file.endsWith(".api.ts") || file === `server/modules/${stats.module}/index.ts`) stats.publicInterfaces.push(file);
  }
}
const routes = [];
const jobs = [];
const edges = new Map();
const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all"]);
const literal = node => node && ts.isStringLiteralLike(node) ? node.text : null;
const sourceOwner = file => moduleOf(file) ?? (file.startsWith("server/routes/") ? "legacy-routes" : "platform");
function reference(file, specifier) {
  if (!specifier || !specifier.startsWith(".")) return;
  const from = moduleOf(file);
  const toPath = posix.normalize(posix.join(posix.dirname(file), specifier));
  const to = /^server\/modules\/([^/]+)(?:\/|$)/.exec(toPath)?.[1];
  if (!from || !to || from === to || !moduleStats.has(to)) return;
  const key = `${from}:${to}`;
  let edge = edges.get(key);
  if (!edge) { edge = { from, to, references: 0, interfaces: new Set() }; edges.set(key, edge); }
  edge.references++;
  edge.interfaces.add(toPath);
}
function permissionHints(node) {
  const found = new Set();
  function visit(n) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "requirePermission") {
      const a = literal(n.arguments[0]), b = literal(n.arguments[1]);
      if (a && b) found.add(`${a}:${b}`);
    } else if (ts.isIdentifier(n) && n.text === "requireAuth") found.add("authenticated");
    ts.forEachChild(n, visit);
  }
  visit(node);
  return [...found].sort();
}
// Record only direct pre-handler syntax, never middleware argument text or
// inline bodies. A named wrapper or spread is a review pointer, not an allow.
const safeIdentifier = node => node && ts.isIdentifier(node) && /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(node.text) ? node.text : null;
function middlewareDeclaration(node) {
  const direct = safeIdentifier(node);
  if (direct) return {shape: "reference", name: direct};
  if (ts.isSpreadElement(node)) return {shape: "spread", name: safeIdentifier(node.expression)};
  if (ts.isArrayLiteralExpression(node)) return {shape: "array", name: null};
  if (!ts.isCallExpression(node)) return {shape: "expression", name: null};
  const name = safeIdentifier(node.expression);
  if (name !== "requirePermission" && name !== "requireAnyPermission") return {shape: "call", name};
  const grants = [];
  const pairs = name === "requirePermission" ? [node.arguments] : node.arguments.map(arg =>
    ts.isArrayLiteralExpression(arg) ? arg.elements : []);
  let unresolved = pairs.length === 0;
  for (const pair of pairs) {
    const resource = literal(pair[0]), action = literal(pair[1]);
    if (pair.length === 2 && resource && action) grants.push(`${resource}:${action}`);
    else unresolved = true;
  }
  // Never imply the known subset is a complete access expression.
  const argumentReferences = [...new Set(node.arguments.flatMap(arg => {
    const target = ts.isSpreadElement(arg) ? arg.expression : arg;
    const ref = safeIdentifier(target);
    return ref ? [ref] : [];
  }))];
  return {shape: "call", name, capability: {mode: name === "requireAnyPermission" ? "any" : "single", grants, unresolved, argumentReferences}};
}
function addJob(file, object) {
  const property = key => object && ts.isObjectLiteralExpression(object)
    ? object.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText() === key)?.initializer : undefined;
  const stateArray = property("writableStates");
  jobs.push({ owner: sourceOwner(file), file, name: literal(property("name")),
    writableStateHints: stateArray && ts.isArrayLiteralExpression(stateArray) ? stateArray.elements.map(literal).filter(Boolean) : [],
    deadLetterPolicyHint: literal(property("deadLetterPolicy")) });
}
for (const file of sourceFiles) {
  const ast = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  if (ast.parseDiagnostics.length) throw new Error(`Cannot parse ${file}`);
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) reference(file, literal(node.moduleSpecifier));
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) reference(file, literal(node.arguments[0]));
      const expr = node.expression;
      if (ts.isPropertyAccessExpression(expr) && methods.has(expr.name.text) && ts.isIdentifier(expr.expression)
        && /^(?:app|.*router)$/i.test(expr.expression.text) && node.arguments.length >= 2) {
        const template = literal(node.arguments[0]);
        routes.push({ owner: sourceOwner(file), file, method: expr.name.text.toUpperCase(),
          template, templateReference: template === null ? safeIdentifier(node.arguments[0]) : null,
          permissionHints: [...new Set(node.arguments.slice(1, -1).flatMap(permissionHints))].sort(),
          middlewareDeclarations: node.arguments.slice(1, -1).map(middlewareDeclaration) });
      }
      if (ts.isIdentifier(expr) && expr.text === "registerScheduledJob") addJob(file, node.arguments[0]);
    }
    if (file === "server/infrastructure/runtime-job-catalog.ts" && ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name) && node.name.text === "EXTERNAL_RUNTIME_JOBS"
      && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      for (const definition of node.initializer.elements) addJob(file, definition);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}
for (const edge of [...edges.values()].sort((a,b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))) {
  moduleStats.get(edge.from).dependencies.push({ module: edge.to, references: edge.references, interfaces: [...edge.interfaces].sort() });
}
// Client routing and direct UI access hints. Source ownership and effective
// authorization must be checked separately against API and Master Admin policy.
const clientRouteFile = "client/src/App.tsx";
const clientAst = ts.createSourceFile(clientRouteFile, readFileSync(clientRouteFile, "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
if (clientAst.parseDiagnostics.length) throw new Error("Cannot parse client router");
const clientRoutes = [];
const componentSources = new Map();
function collectClientImports(node) {
  if (ts.isImportDeclaration(node) && node.importClause?.name) {
    componentSources.set(node.importClause.name.text, literal(node.moduleSpecifier));
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    function visit(n) {
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && literal(n.arguments[0]))
        componentSources.set(node.name.text, literal(n.arguments[0]));
      ts.forEachChild(n, visit);
    }
    visit(node.initializer);
  }
  ts.forEachChild(node, collectClientImports);
}
collectClientImports(clientAst);
function attr(attributes, name) { return attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText(clientAst) === name)?.initializer; }
function jsxValue(initializer) { return initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer; }
function collectRoutes(node) {
  const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
  if (tag?.tagName.getText(clientAst) === "Route") {
    const components = new Set();
    const hints = new Set();
    function visit(n) {
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const component = jsxValue(attr(n.attributes, "component"));
        if (component && ts.isIdentifier(component)) components.add(component.text);
        for (const kind of ["requiredPermission", "allOfPermissions", "anyOfPermissions"]) {
          const value = jsxValue(attr(n.attributes, kind));
          const permissions = value && ts.isArrayLiteralExpression(value) ? value.elements : value ? [value] : [];
          for (const permission of permissions) {
            if (!ts.isObjectLiteralExpression(permission)) continue;
            const get = key => literal(permission.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText(clientAst) === key)?.initializer);
            const resource = get("resource"), action = get("action");
            if (resource && action) hints.add(`${kind}:${resource}:${action}`);
          }
        }
      }
      ts.forEachChild(n, visit);
    }
    visit(node);
    clientRoutes.push({template: literal(jsxValue(attr(tag.attributes, "path"))),
      components: [...components].sort().map(name => ({name, source: componentSources.get(name) ?? null})), permissionHints: [...hints].sort()});
  }
  ts.forEachChild(node, collectRoutes);
}
collectRoutes(clientAst);
function sourceCommit() {
  const known = [process.env.SOURCE_VERSION, process.env.HEROKU_BUILD_COMMIT, process.env.HEROKU_SLUG_COMMIT].find(value => typeof value === "string" && /^[a-f0-9]{7,64}$/i.test(value));
  if (known) return known.toLowerCase();
  try {
    // Do not stamp an uncommitted working tree with a misleading Git SHA.
    const status = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (status) return "unknown";
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[a-f0-9]{7,64}$/i.test(revision) ? revision : "unknown";
  } catch { return "unknown"; }
}
const catalog = {
  version: 1, source: "static_ast_inventory", sourceCommit: sourceCommit(), coverageRule: coverage.coverageRule,
  workflows: coverage.workflows, verification, modelReceiptManifest, modules: [...moduleStats.values()],
  routes, clientRoutes, jobs, standaloneJobs: sourceFiles.filter(f => f.startsWith("server/jobs/")),
  limitations: [
    "Source declarations, not a guarantee that routes or jobs are active in a deployed configuration.",
    "Null route templates or job names are dynamically registered and require manual review; permission hints are direct syntax only, not effective authorization.",
    "Middleware declarations record ordered direct arguments before the last handler. Mounted, nested, wrapped, aliased and handler-internal guards remain unresolved; empty lists do not establish public access.",
    "Dependencies are explicit relative imports/exports and literal dynamic imports; indirect, shared-schema and runtime dependencies require review.",
    "Test file counts are not pass results, coverage percentages or formal proof. Business facts require owner receipts and connected validation.",
  ],
};
const json = JSON.stringify(catalog);
if (Buffer.byteLength(json) > 2_000_000) throw new Error("Audit catalog exceeded its build budget");
if (process.argv[2] === "--write") {
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/technical-audit-catalog.json", json + "\n");
  console.log(`Audit catalog: ${modules.length} modules, ${routes.length} route declarations, ${jobs.length} scheduled-job declarations, ${Buffer.byteLength(json)} bytes`);
} else if (process.argv[2] === "--stdout") {
  process.stdout.write(json + "\n");
} else {
  throw new Error("Use --write (build artifact) or --stdout (AI-readable inventory)");
}
