import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const procurement = path.resolve(__dirname, "../..");
const adapter = "interfaces/http/procurement-workspace.routes.ts";
const tables: Record<string, readonly string[]> = {
  shipping: ["procurement.inbound_shipments", "procurement.inbound_shipment_lines"],
  receiving: [
    "procurement.receiving_orders", "procurement.receiving_lines", "procurement.po_receipts",
    "procurement.receipt_reversals", "procurement.receiving_quarantine_acceptances",
    "procurement.receiving_quarantine_observations", "procurement.receiving_quarantine_dispositions", "procurement.putaway_movement_allocations", "public.audit_events",
  ],
  costing: ["procurement.receipt_cost_requests", "procurement.receipt_cost_attempts"],
  ap: ["procurement.vendor_invoices", "procurement.ap_payments", "procurement.ap_payment_allocations", "procurement.po_deposits"],
};
const purchasingTables = ["purchaseOrders", "purchaseOrderLines", "purchasingRecommendationPoHandoffs", "poExceptions", "vendors"];
const sourcePath = (file: string, specifier: string) => specifier.startsWith(".")
  ? path.posix.join(path.posix.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, "") : specifier;
const ownerOf = (file: string) => /^infrastructure\/workspace\/([a-z-]+)\.ts$/.exec(file)?.[1];

// Named imports from pure contracts and workspace-local helpers are unrestricted.
// Restrict the exceptional data sources, read APIs, and crossing of owner boundaries.
function allowed(file: string, source: string, symbol: string, typeOnly: boolean): boolean {
  const owner = ownerOf(file);
  if (["zod", "@shared/procurement/workspace", "@shared/utils/canonical-json"].includes(source)) return true;
  if (source === "node:crypto") return symbol === "createHash";
  if (source === "express") return typeOnly;
  if (file === adapter) {
    if (["application/workspace", "application/workspace/authority", "@shared/procurement/purchase-approval-command"].includes(source)) return true;
    if (source === "application/purchasing.service") return typeOnly && symbol === "PurchasingService";
    if (source === "../../platform/observability/logger") return symbol === "logger";
    return [
      "application/purchase-workspace.service", "purchasing/purchasing.types", "domain/procurement-settings.policy",
      "domain/purchase-order-approval.policy", "../../platform/commands/transactional-command.service",
    ].includes(source) && symbol.endsWith("Error");
  }
  if (source === "application/purchase-workspace-read") {
    return typeOnly || (!!owner && ["PURCHASE_WORKSPACE_LINE_LIMIT", "PURCHASE_WORKSPACE_RECORD_LIMIT"].includes(symbol));
  }
  if (source === "drizzle-orm") {
    if (typeOnly) return !!owner && symbol === "SQL";
    if (symbol === "sql") return !!owner || file === "application/workspace/authority/index.ts";
    return owner === "purchasing" && ["eq", "and", "inArray"].includes(symbol);
  }
  if (owner) {
    if (source === "infrastructure/workspace/read") return true;
    if (source.startsWith("infrastructure/workspace/")) {
      return typeOnly || (owner === "receiving" && source === "infrastructure/workspace/receiving-balances");
    }
    if (owner === "purchasing") {
      if (source === "@shared/schema") {
        return [...purchasingTables, "PO_FINANCIAL_STATUSES", "PO_PHYSICAL_STATUSES", "poLineStatusEnum", "poStatusEnum"].includes(symbol);
      }
      return ["@shared/procurement/po-line-type", "@shared/procurement/purchase-order-status",
        "application/purchase-approval-review", "domain/receipt-admission"].includes(source);
    }
    if (owner === "inventory") return source === "../inventory/receipt-dock-stock.api" && (typeOnly || symbol === "readReceiptDockStock");
    if (owner === "shipping") return source === "domain/receipt-admission";
    if (owner === "receiving-balances") {
      return source === "application/receiving-unit-snapshot"
        || (source === "domain/receiving-quarantine" && ["custodyQuantities", "ReceivingQuarantineError"].includes(symbol));
    }
    if (owner === "costing") return source === "@shared/procurement/receipt-cost-queue";
    if (owner === "ap") {
      if (source === "application/ap-completion") return typeOnly && symbol === "WorkspaceApEvidence";
      return ["@shared/money-read", "domain/po-financial-workflow", "domain/ap-payment-balance"].includes(source)
        || (source === "infrastructure/po-financial-evidence.repository" && symbol === "readPoFinancialEvidenceSourcesWithClient");
    }
    return false;
  }
  if (file.startsWith("application/workspace/authority/")) {
    return source.startsWith("application/workspace/authority/")
      || (source === "../identity/command-authority.api" && (typeOnly || symbol === "readCommandAuthorityActor"))
      || (source === "../identity/purchase-approval-authority.api" && typeOnly);
  }
  if (file === "application/workspace/snapshot.ts" && source === "@shared/utils/money") {
    return symbol === "centsToMills";
  }
  if (file === "application/workspace/snapshot.ts" && source === "application/ap-completion") {
    return ["readWorkspaceApEvidence", "projectWorkspaceBilling", "readWorkspaceProgress"].includes(symbol);
  }
  if (file === "application/workspace/snapshot.ts" && source === "application/workspace-landed-costs") {
    return symbol === "readWorkspaceLandedCosts";
  }
  if (source.startsWith("infrastructure/workspace/")) {
    return file === "application/workspace/snapshot.ts" && (typeOnly || source !== "infrastructure/workspace/read");
  }
  if (/^application\/workspace\/[a-z-]+$/.test(source)) return true;
  if (file === "application/workspace/order-view.ts" && source === "application/order-completion") {
    return symbol === "readOrderCompletion" || (typeOnly && symbol === "VerifiedOrderCompletion");
  }
  if (file === "application/workspace/approval-decision.ts") {
    return (source === "purchasing/purchasing.types" && symbol === "PurchasingError")
      || (source === "purchasing/workspace-approval" && typeOnly && symbol === "ApprovalContext");
  }
  if (file === "application/workspace/index.ts") {
    if (source === "application/order-completion") return symbol === "readWorkspaceWithCompletion";
    return (source === "../../db" && typeOnly && symbol === "db") || source === "purchasing/workspace-approval"
      || (source === "../../platform/commands/command-results.repository" && symbol === "readCommandOutcome");
  }
  return file === "application/workspace/order-view.ts" && source === "purchasing/approval-preview" && symbol === "approvalPreview";
}

// SQL lives only inside owner-tagged templates. Interpolations are data or
// separately inspected fragments. Restrict relation positions and statement
// forms rather than searching arbitrary source strings for business keywords.
function sqlProblem(file: string, template: ts.TemplateLiteral): string | undefined {
  const text = (ts.isNoSubstitutionTemplateLiteral(template) ? template.text
    : template.head.text + template.templateSpans.map(span => "?" + span.literal.text).join(""))
    .replace(/'(?:''|[^'])*'/g, "''").replace(/"(\w+)"/g, "$1").trim().toLowerCase();
  if (/;|--|\/\*|\b(insert|delete|update|merge|drop|create|truncate|alter|copy|call|execute|set|notify|into|lock|grant|revoke|for share)\b/.test(text)) {
    return "SQL must be a single non-locking read";
  }
  if (file === "application/workspace/authority/index.ts") {
    return /^select\s+to_char\(statement_timestamp\(\)\s+at time zone '',\s*''\) as effectiveat$/.test(text)
      ? undefined : "authority may read only its transaction clock";
  }
  const owner = ownerOf(file);
  if (!owner) return "SQL outside an owner";
  if (owner === "read") return /^\?\s+limit\s+\?$/.test(text) ? undefined : "shared reader may only apply a bound limit";
  if (/^\?::(int\[\]|text)$/.test(text)) return;
  if (!/^select\s/.test(text)) return "unexpected SQL fragment";
  if (text.includes('"')) return "noncanonical quoted SQL identifier";
  if (/\b(from|join)\s+[\w.]+(?:\s+(?:as\s+)?\w+)?\s*,/.test(text)) return "use explicit joins";
  for (const match of text.matchAll(/\b(?:from|join)\s+(?:lateral\s+)?([\w.]+|\?|\()/g)) {
    if (match[1] !== "(" && !tables[owner]?.includes(match[1])) return `unowned table ${match[1]}`;
  }
  for (const match of text.matchAll(/([\w.]+)\s*\(/g)) {
    if (!["and", "or", "in", "not", "exists", "select", "where", "lateral", "any", "coalesce", "sum", "count", "min", "max"].includes(match[1])) {
      return `unreviewed SQL function ${match[1]}`;
    }
  }
}

function check(file: string, code: string): string[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];
  const sets = new Set<string>();
  function visit(node: ts.Node) {
    const reject = (reason: string) => errors.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1} ${reason}`);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const target = node.moduleSpecifier;
      const names = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      if (target) {
        if (!ts.isStringLiteral(target) || !names || (!ts.isNamedImports(names) && !ts.isNamedExports(names))
          || !names.elements.length || (ts.isImportDeclaration(node) && node.importClause?.name)) {
          reject("only explicit named imports and exports");
        } else {
          const source = sourcePath(file, target.text);
          const allTypes = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
          for (const spec of names.elements) {
            const name = (spec.propertyName ?? spec.name).text;
            if (!allowed(file, source, name, !!allTypes || spec.isTypeOnly)) reject(`unsupported import ${source}:${name}`);
            if (["sql", "readEvidence"].includes(name) && spec.name.text !== name) reject("aliased query primitive");
          }
        }
      }
    }
    if (ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) || node.kind === ts.SyntaxKind.ImportKeyword
      || ts.isMetaProperty(node) || (ts.isIdentifier(node) && ["require", "eval", "Function", "globalThis"].includes(node.text))) {
      reject("dynamic module or code loading");
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && ts.isNewExpression(node.initializer) && ["Map", "Set"].includes(node.initializer.expression.getText(tree))) sets.add(node.name.text);
    if (ts.isTaggedTemplateExpression(node)) {
      if (node.tag.getText(tree) !== "sql") reject("unexpected template tag");
      else {
        const reason = sqlProblem(file, node.template);
        if (reason) reject(reason);
      }
    }
    if (ts.isBindingElement(node) && /^(insert|update|delete|execute|query|transaction|select|\$client|db)$/.test((node.propertyName ?? node.name).getText(tree))) {
      reject("destructured persistence primitive");
    }
    if (ts.isElementAccessExpression(node)) {
      if ((ts.isCallExpression(node.parent) && node.parent.expression === node)
        || (ts.isIdentifier(node.expression) && ["tx", "reader", "database", "db", "services", "sql"].includes(node.expression.text))
        || (ts.isStringLiteralLike(node.argumentExpression) && /^(insert|update|delete|execute|query|transaction|select|\$client|db|raw)$/.test(node.argumentExpression.text))) {
        reject("computed persistence or call");
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const key = node.name.text;
      const receiver = node.expression.getText(tree);
      const call = ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
      if (file === adapter && (key === "locals" || (receiver === "services" && !["workspaceApproval", "readWorkspaceOrder"].includes(key)))) {
        reject("HTTP may call only the supplied workspace owners");
      }
      if (["insert", "merge", "for", "raw", "queryRaw", "$client", "db", "pool", "storage", "repository", "batch", "truncate"].includes(key)
        || (key === "query" && receiver !== "req")
        || (key === "update" && !receiver.startsWith("createHash("))
        || (key === "delete" && !sets.has(receiver))) reject(`prohibited persistence access .${key}`);
      const ownerCommand = file === adapter && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "workspaceApproval" && call;
      if (key === "execute" && !ownerCommand && (!["application/workspace/authority/index.ts", "infrastructure/workspace/read.ts"].includes(file)
        || !call?.arguments[0] || !ts.isTaggedTemplateExpression(call.arguments[0]))) reject("direct SQL execution");
      if (/^(select|from|leftJoin|rightJoin|innerJoin|fullJoin)$/.test(key) && !["Array", "Buffer"].includes(receiver)) {
        if (ownerOf(file) !== "purchasing" || !call || (key !== "select" && !purchasingTables.includes(call.arguments[0]?.getText(tree)))) {
          reject("unowned query builder access");
        }
      }
      if (key === "transaction") {
        const options = call?.arguments[1];
        const immutable = options && ts.isObjectLiteralExpression(options)
          && options.properties.every(prop => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name))
          && ["accessMode:read only", "isolationLevel:repeatable read"].every(rule => options.properties.some(prop =>
            ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer) && prop.name.getText(tree) + ":" + prop.initializer.text === rule));
        if (file !== "application/workspace/index.ts" || !immutable) reject("workspace transaction must be repeatable and read only");
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "readEvidence"
      && (!node.arguments[1] || !ts.isTaggedTemplateExpression(node.arguments[1]))) reject("unreviewed SQL fragment");
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}

function discover(folder: string): string[] {
  return fs.readdirSync(path.resolve(procurement, folder), { withFileTypes: true }).flatMap(entry => {
    const file = folder + "/" + entry.name;
    if (entry.isSymbolicLink()) throw new Error("Unexpected link " + file);
    if (entry.isDirectory()) return discover(file);
    return /\.[cm]?[jt]sx?$/.test(file) ? [file] : [];
  });
}

describe("procurement workspace owner boundaries", () => {
  it("composes typed owner results without standalone database access or mutation", () => {
    const files = [...discover("application/workspace"), ...discover("infrastructure/workspace")];
    const issues = files.flatMap(file => check(file, fs.readFileSync(path.join(procurement, file), "utf8")));
    expect(issues).toEqual([]);
  });

  it("keeps the HTTP adapter outside persistence and internal services", () => {
    expect(check(adapter, fs.readFileSync(path.join(procurement, adapter), "utf8"))).toEqual([]);
  });

  const owner = "infrastructure/workspace/shipping.ts";
  it.each([
    [adapter, 'import { db } from "../../../../db";'],
    [adapter, 'import * as services from "../../index";'],
    [adapter, 'export * from "../../application/purchasing.service";'],
    [adapter, 'import { linkPoToInvoice } from "../../application/ap-ledger.service";'],
    [adapter, 'const repo = require("../../infrastructure/procurement.storage");'],
    [adapter, 'const owner = await import(moduleName);'],
    [adapter, 'unknown.execute(query);'],
    [adapter, 'app.locals.services.purchasing.approve(id);'],
    [adapter, 'services.updatePO(id, patch);'],
    [adapter, 'const mutate = services[action];'],
    [adapter, 'import {} from "../../infrastructure/procurement.storage";'],
    ["application/workspace/order-view.ts", 'import { readRows as grab } from "../purchase-workspace-read";'],
    ["application/workspace/index.ts", 'import { db as pool } from "../../../../db";'],
    ["application/workspace/index.ts", 'database.transaction(callback, { accessMode: "read write" });'],
    ["application/workspace/new/nested/service.ts", 'import { db } from "../../../../../../db";'],
    ["application/workspace/approval-decision.ts", 'tx.execute(sql`select * from procurement.purchase_orders`);'],
    ["application/workspace/authority/index.ts", 'tx.execute(sql`select * from identity.users`);'],
    ["application/workspace/actions.ts", 'services.storage.updatePurchaseOrder(id, payload);'],
    ["infrastructure/workspace/purchasing.ts", 'import { apPayments as purchaseOrders } from "@shared/schema";'],
    ["infrastructure/workspace/purchasing.ts", 'reader.select().from(vendorInvoices);'],
    ["infrastructure/workspace/purchasing.ts", 'reader.select().from(purchaseOrders).for("update");'],
    ["infrastructure/workspace/inventory.ts", 'import { adjustInventory } from "../../../inventory/receipt-dock-stock.api";'],
    ["infrastructure/workspace/ap.ts", 'import { updateInvoice } from "../../infrastructure/po-financial-evidence.repository";'],
    [owner, 'const { insert: save } = tx; save(table);'],
    [owner, 'tx["up" + "date"](records);'],
    [owner, 'tx.delete(table);'],
    [owner, 'reader.execute(statement);'],
    [owner, 'const hidden = sql.raw(query);'],
    [owner, 'readEvidence(reader, dynamic, schema);'],
    [owner, 'sql`delete from procurement.inbound_shipments`;'],
    [owner, 'sql`select * from procurement.inbound_shipments; drop table identity.users`;'],
    [owner, 'sql`select nextval(\'seq\') from procurement.inbound_shipments`;'],
    [owner, 'sql`select * from ${hiddenTable}`;'],
    [owner, 'sql`select * from procurement.inbound_shipments i, identity.users u`;'],
    [owner, 'sql`SELECT * FROM procurement.inbound_shipments a join "procurement"."po_deposits" d on true`;'],
    [owner, 'sql`select * from procurement.inbound_shipments where id in (select id from procurement.ap_payments)`;'],
  ])("rejects boundary violation %# in %s", (file, source) => {
    expect(check(file, source).length).toBeGreaterThan(0);
  });

  it("permits type-only wiring, map operations, bound values and owned invoice read code", () => {
    expect(check(adapter, 'services.workspaceApproval.execute(payload)')).toEqual([]);
    expect(check("application/workspace/index.ts", 'import type { db as defaultDatabase } from "../../../../db";')).toEqual([]);
    expect(check("infrastructure/workspace/ap.ts", [
      'import { sql } from "drizzle-orm";',
      'const pending = new Set(); pending.delete(id);',
      'const query = sql`SELECT id FROM procurement.vendor_invoices WHERE id = ${invoiceId}`;',
    ].join("\n"))).toEqual([]);
  });
});
