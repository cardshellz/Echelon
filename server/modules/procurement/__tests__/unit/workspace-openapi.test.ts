import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { purchaseApprovalInputSchema } from "@shared/procurement/purchase-approval-command";
import {
  lineComponentPreference, lineCostPreference, orderProgressPreference, procurementWorkspaceSchema, workspaceApprovalReceipt, workspaceCommandError, workspaceCommandKey,
  workspaceId, workspaceSnapshotSchema, type WorkspaceLineCosts,
} from "@shared/procurement/workspace";
import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import { spyLoggerJson } from "../../../../__tests__/helpers/logger-spy";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import type { Transaction } from "../../application/purchase-workspace-read";
import { registerProcurementWorkspace } from "../../interfaces/http/procurement-workspace.routes";
import { readWorkspaceWithCompletion } from "../../application/order-completion";
import { createWorkspaceReader } from "../../application/workspace";
import { authorizeWorkspaceRead } from "../../application/workspace/authority";
import { restrictProcurementAgents } from "../../application/workspace/authority/session";
import { deriveOrderCompletion } from "../../domain/order-completion";
import { delegation } from "../workspace-authority.fixture";

// Exercise the real adapter, agent route gate, reader and view composer. The session,
// order data, live grants, approval tier and command owner are fixtures.
vi.mock("../../../../db", () => ({ db: {} }));
vi.mock("../../purchasing/approval-preview", () => ({ approvalPreview: async () => ({ revision: 1 }) }));
vi.mock("../../application/order-completion", () => ({ readWorkspaceWithCompletion: vi.fn() }));
vi.mock("../../application/workspace/authority", async importOriginal => {
  const authority = await importOriginal<typeof import("../../application/workspace/authority")>();
  const { configuration } = await import("../workspace-authority.fixture");
  return { ...authority, ...authority.createWorkspaceAuthority(configuration()), authorizeWorkspaceRead: vi.fn() };
});

const raw = readFileSync(resolve(process.cwd(), "docs/openapi/procurement.v1.json"), "utf8");
const ref = z.object({ $ref: z.string() });
const content = z.object({ "application/json": z.object({ schema: ref }) });
const response = z.object({ content: z.record(z.object({ schema: z.record(z.unknown()) })).optional(), headers: z.record(ref).optional() });
const operation = z.object({
  operationId: z.string(), parameters: z.array(ref), requestBody: z.object({ required: z.boolean(), content }).optional(),
  responses: z.record(z.union([ref, response])),
});
const doc = z.object({
  openapi: z.literal("3.1.0"), info: z.object({ version: z.literal("1.0.0") }),
  security: z.array(z.object({ StaffSession: z.array(z.string()) })),
  paths: z.record(z.record(operation)),
  components: z.object({
    schemas: z.record(z.record(z.unknown())), responses: z.record(response),
    parameters: z.record(z.object({ name: z.string(), in: z.string(), required: z.boolean(), schema: ref })),
    headers: z.record(z.object({ required: z.boolean().optional(), schema: z.record(z.unknown()) })),
    securitySchemes: z.object({ StaffSession: z.object({ in: z.literal("cookie"), name: z.literal("connect.sid") }) }),
  }),
}).parse(JSON.parse(raw));

// Resolve local components under JSON Schema's standard definition keyword
// so strict validation never has to allow arbitrary OpenAPI keywords.
const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }));
const root = "urn:echelon:procurement:v1";
function schemaRefs<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replaceAll('"#/components/schemas/', '"' + root + '#/$defs/'));
}
ajv.addSchema({ $id: root, $defs: schemaRefs(doc.components.schemas) });
const validator = (name: string) => ajv.compile({ $ref: root + "#/$defs/" + name });
const read = "/api/v1/procurement/orders/{id}";
const approve = read + "/approve";
const recover = "/api/v1/procurement/commands/{key}";
const key = "review/intent:001";
const path = (template: string) => template.replace("{id}", "42").replace("{key}", encodeURIComponent(key));
const digest = "a".repeat(64);
const instant = "2026-05-20T10:00:00.000Z";
const review = { expectedUpdatedAt: instant, expectedLinesFingerprint: digest, expectedTotalCents: 5000 };
const pieces = { orderedPieces: 5, cancelledPieces: 0, receivedPieces: 0, openPieces: 5, assignedPieces: 0 };
const source = [{ id: "9", number: "SOURCE-9", status: "draft" }];
const snapshot = workspaceSnapshotSchema.parse({
  version: digest, approvalReview: review,
  order: {
    id: "42", poNumber: "PO-42", vendorId: "3", vendorName: "Test supplier", createdBy: "creator", currency: "USD",
    recommendationOwned: false, status: "pending_approval", physicalStatus: "draft", financialStatus: "unbilled", totalCents: 5000,
    lines: [{ id: "1", sku: "PART", productName: null, ...pieces }],
  },
  balances: { ...pieces, unassignedPieces: 5, pendingPutawayPieces: 0, billedCents: 0, paidCents: 0, creditedCents: 0,
    outstandingCents: 0, advanceCents: 0, unappliedAdvanceCents: 0 },
  sources: { shipments: source, receipts: [], invoices: [], payments: [] },
  costing: { status: "no_requests", pendingCount: 0 }, exceptions: [],
});
const active = workspaceSnapshotSchema.parse({
  ...snapshot, approvalReview: null,
  order: { ...snapshot.order, status: "sent", physicalStatus: "sent", financialStatus: "payment_due" },
  balances: { ...snapshot.balances, billedCents: 5050, outstandingCents: 5050 },
  sources: { ...snapshot.sources, invoices: [{ id: "8", number: "INV-8", status: "approved" }] },
});
const billing = {
  invoiceIds: ["8"], billedPieces: 5, unmatchedPieces: 0, billedCents: 5050, unitMills: 101000, differenceCents: 50, priceVariance: true,
};
const costLine = {
  lineId: "1", orderCents: 5000, unitMills: 100000, billing, landed: { totalCents: 5350, pieces: 5 },
};
const comparison: WorkspaceLineCosts = { lines: [costLine], landedIssue: null, adjustmentCents: 0 };
const preferCosts = { Prefer: lineCostPreference };

function offerOrder(order: typeof snapshot, comparisonData?: WorkspaceLineCosts) {
  vi.mocked(readWorkspaceWithCompletion).mockImplementation(async (_tx, orderId, _match, includeLineCosts) => ({
    snapshot: order,
    decision: {
      purchaseOrderId: orderId, completion: deriveOrderCompletion({ snapshot: order }), version: digest,
      evidence: { workspaceVersion: order.version, matchVersion: null, settlementVersion: null,
        valuationVersion: null, approvalId: null, issueCodes: [] },
    },
    lineCosts: includeLineCosts ? comparisonData : undefined,
  }));
}
const receipt = workspaceApprovalReceipt.parse({
  outcome: "succeeded", commandKey: key, orderId: "42", status: "approved", approvedBy: "owner",
  approvedAt: instant, totalCents: 5000, currency: "USD",
});
type Services = Parameters<typeof registerProcurementWorkspace>[1];
const execute = vi.fn<Services["workspaceApproval"]["execute"]>();
const recovery = vi.fn<Services["workspaceApproval"]["recover"]>();
let actor = "owner";
let permitted = true;
let server: Server;
let origin: string;

async function exchange(template: string, status: number, body?: unknown, headers: Record<string, string> = {}) {
  const method = template === approve ? "post" : "get";
  const result = await requestLocalHttp(origin + path(template), {
    method: method.toUpperCase(), headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(result.status).toBe(status);
  const linked = doc.paths[template][method].responses[status];
  const contract = "$ref" in linked ? doc.components.responses[linked.$ref.split("/").at(-1)!] : linked;
  for (const [name, header] of Object.entries(contract.headers ?? {})) {
    const { schema, required } = doc.components.headers[header.$ref.split("/").at(-1)!];
    const value = result.headers.get(name);
    if (value === null && required === false) continue;
    expect(ajv.validate(schemaRefs(schema), schema.type === "integer" ? Number(value) : value), name).toBe(true);
  }
  if (!contract.content) {
    expect(await result.text()).toBe("");
    return { payload: null, headers: result.headers };
  }
  const payload: unknown = await result.json();
  const validate = ajv.compile(schemaRefs(contract.content["application/json"].schema));
  expect(validate(payload), ajv.errorsText(validate.errors)).toBe(true);
  return { payload, headers: result.headers };
}

describe("procurement v1 OpenAPI", () => {
  beforeAll(async () => {
    spyLoggerJson("warn");
    spyLoggerJson("error");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { session: { user: { id: actor } } }); next(); });
    app.use(restrictProcurementAgents);
    const noDatabase = new Proxy({} as Transaction, { get() { throw new Error("Unexpected database request"); } });
    vi.mocked(authorizeWorkspaceRead).mockImplementation(async (_tx, identity) => ({
      ...identity, effectiveAt: instant, permissions: ["purchasing:view", "purchasing:approve"], canApprove: permitted,
      approvedLimitCents: 5000, independentApprovalFromCents: null,
    }));
    registerProcurementWorkspace(app, {
      readWorkspaceOrder: createWorkspaceReader({ transaction: async action => action(noDatabase) }),
      workspaceApproval: { execute, recover: recovery },
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(ready => server.once("listening", ready));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a local HTTP fixture");
    origin = "http://127.0.0.1:" + address.port;
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (server) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  });
  beforeEach(() => {
    actor = "owner";
    permitted = true;
    vi.mocked(readWorkspaceWithCompletion).mockClear();
    offerOrder(snapshot);
    execute.mockReset().mockResolvedValue({ status: 200, body: receipt, replayed: false });
    recovery.mockReset().mockResolvedValue({ status: 200, body: receipt });
  });

  it("publishes exactly the registered operations, required parameters and local references", () => {
    expect(doc.security).toEqual([{ StaffSession: [] }]);
    expect(Object.keys(doc.paths).sort()).toEqual([read, approve, recover].sort());
    const routes = Object.entries(doc.paths).flatMap(([route, methods]) => Object.entries(methods).map(([method, entry]) =>
      [method, route, entry.parameters.map(link => {
        const parameter = doc.components.parameters[link.$ref.split("/").at(-1)!];
        expect(parameter.required).toBe(parameter.name !== "Prefer");
        return [parameter.in, parameter.name];
      })]));
    expect(routes).toEqual(expect.arrayContaining([
      ["get", read, [["path", "id"], ["header", "Prefer"]]],
      ["post", approve, [["path", "id"], ["header", "Idempotency-Key"], ["header", "If-Match"]]],
      ["get", recover, [["path", "key"]]],
    ]));
    expect(routes).toHaveLength(3);
    expect(Object.fromEntries(Object.values(doc.components.parameters).map(row => [row.name, row.schema.$ref]))).toEqual({
      id: "#/components/schemas/Id", key: "#/components/schemas/CommandKey",
      Prefer: "#/components/schemas/LineCostPreference",
      "If-Match": "#/components/schemas/ETag", "Idempotency-Key": "#/components/schemas/CommandKey",
    });
    for (const [, pointer] of raw.matchAll(/"\$ref":\s*"#\/(.*?)"/g)) expect(doc).toHaveProperty(pointer.split("/"));
    for (const name of Object.keys(doc.components.schemas)) expect(validator(name)).toBeTypeOf("function");
    expect(doc.paths[approve].post.requestBody).toMatchObject({
      required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ApprovalInput" } } },
    });
  });

  it("matches request schema validation, including exact cents, bounds, IDs and extra fields", () => {
    for (const [name, runtime, samples] of [
      ["Id", workspaceId, ["0", "01", "1", "1000000000", "2147483647", "2147483648", 42]],
      ["CommandKey", workspaceCommandKey, ["short", key, "a".repeat(200), "a".repeat(201), "with space"]],
      ["ApprovalInput", purchaseApprovalInputSchema, [review, {}, { ...review, notes: "a".repeat(4001) },
        { ...review, actorId: "other" }, { ...review, expectedUpdatedAt: "yesterday" },
        { ...review, expectedLinesFingerprint: "0".repeat(63) },
        ...[-1, 0, 1.5, "10", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1].map(expectedTotalCents => ({ ...review, expectedTotalCents }))]],
    ] as const) {
      const validate = validator(name);
      for (const sample of samples) expect(validate(sample), name).toBe(runtime.safeParse(sample).success);
    }
  });

  it("returns staff destinations or only a delegated POST destination with all staff links suppressed", async () => {
    const staff = await exchange(read, 200);
    const view = procurementWorkspaceSchema.parse(staff.payload);
    expect(staff.headers.get("ETag")).toBe('"' + view.version + '"');
    expect(view.actions.find(item => item.id === "approve")?.href).toBe("/purchase-orders/42?tab=lifecycle");
    expect(view.sources.shipments[0].href).toBe("/shipments/9?tab=lines");
    await exchange(read, 304, undefined, { "If-None-Match": '"' + view.version + '"' });
    actor = delegation.actorId;
    const machine = procurementWorkspaceSchema.parse((await exchange(read, 200)).payload);
    expect(machine.version).not.toBe(view.version);
    expect(machine.actions).toEqual([expect.objectContaining({ id: "approve", method: "POST", href: path(approve) })]);
    expect(machine.sources.shipments[0].href).toBeNull();
    expect(validator("OrderWorkspace")({ ...machine, sources: view.sources })).toBe(false);
    execute.mockResolvedValueOnce({ status: 200, body: { ...receipt, approvedBy: delegation.actorId }, replayed: false });
    await exchange(approve, 200, machine.approvalReview, { "Idempotency-Key": key, "If-Match": '"' + machine.version + '"' });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      identity: expect.objectContaining({ actorId: delegation.actorId, principalId: delegation.principalId }),
      version: machine.version, orderId: "42",
    }));
    permitted = false;
    expect((await exchange(read, 200)).payload).toMatchObject({ actions: [], primaryActionId: null, approvalReview: null });
  });

  it("selects the staff comparison only on request and revalidates its ETag when costs alone change", async () => {
    offerOrder(active, comparison);
    const validate = validator("LineCostPreference");
    expect(validate(lineCostPreference)).toBe(true);
    expect(validate('include="other"')).toBe(false);
    const standard = await exchange(read, 200);
    const plain = procurementWorkspaceSchema.parse(standard.payload);
    expect(standard.headers.get("Preference-Applied")).toBeNull();
    expect(plain).not.toHaveProperty("lineCosts");
    expect((await exchange(read, 200, undefined, { Prefer: 'include="other"' })).payload).toEqual(plain);
    expect(vi.mocked(readWorkspaceWithCompletion).mock.calls.map(call => call[3])).toEqual([false, false]);

    const result = await exchange(read, 200, undefined, { ...preferCosts, "If-None-Match": '"' + plain.version + '"' });
    const view = procurementWorkspaceSchema.parse(result.payload);
    expect(result.headers.get("Preference-Applied")).toBe(lineCostPreference);
    expect(result.headers.get("ETag")).toBe('"' + view.version + '"');
    expect(view.version).not.toBe(plain.version);
    expect(view).toEqual({ ...plain, lineCosts: comparison, version: view.version });
    const conditional = { ...preferCosts, "If-None-Match": '"' + view.version + '"' };
    const cached = await exchange(read, 304, undefined, conditional);
    expect(cached.headers.get("Preference-Applied")).toBe(lineCostPreference);
    expect(cached.headers.get("ETag")).toBe(result.headers.get("ETag"));

    const revised = { ...comparison, lines: [{ ...costLine, landed: { totalCents: 5480, pieces: 5 } }] };
    offerOrder(active, revised);
    const refreshed = await exchange(read, 200, undefined, conditional);
    const updated = procurementWorkspaceSchema.parse(refreshed.payload);
    expect(updated.version).not.toBe(view.version);
    expect(updated.lineCosts).toEqual(revised);
    expect(refreshed.headers.get("ETag")).toBe('"' + updated.version + '"');
    expect((await exchange(read, 200)).payload).toEqual(plain);
  });

  it("serves receipt timing alongside costs only on the staff order-progress preference", async () => {
    const request = { Prefer: orderProgressPreference };
    expect(validator("LineCostPreference")(orderProgressPreference)).toBe(true);
    const components = {
      source: "invoice", status: "estimate", pieces: 5, productCents: 5000, packagingCents: 50,
      adjustmentCents: 0, inboundCents: 300, landedCents: 5350,
    } as const;
    const line = {
      ...costLine, orderCents: 5050, unitMills: 101000, components,
      billing: { ...billing, priceVariance: false, differenceCents: 0, unmatchedPieces: 5 },
    };
    offerOrder(active, { ...comparison, lines: [line] });
    const previous = await exchange(read, 200, undefined, { Prefer: lineComponentPreference });
    const timing = { ...line, billing: { ...line.billing, receiptState: "waiting" as const } };
    const enriched = { ...comparison, lines: [timing], awaitingReceipts: true, billingReview: null };
    offerOrder(active, enriched);
    const result = await exchange(read, 200, undefined, { ...request, "If-None-Match": previous.headers.get("ETag")! });
    const view = procurementWorkspaceSchema.parse(result.payload);
    expect(vi.mocked(readWorkspaceWithCompletion).mock.lastCall?.[3]).toBe("progress");
    expect(result.headers.get("Preference-Applied")).toBe(orderProgressPreference);
    expect(view.lineCosts).toEqual(enriched);
    expect(validator("OrderWorkspace")(view)).toBe(true);
    const alert = { index: 0, id: "3000000001", sourceFingerprint: digest };
    const withAlert = { ...view, lineCosts: { ...enriched, awaitingExceptions: [alert] },
      exceptions: [{ owner: "purchasing", code: "PO_OPEN_MATCH_MISMATCH", sourceId: view.order.id, message: "Review match" }] };
    expect(validator("OrderWorkspace")(withAlert)).toBe(true);
    expect(procurementWorkspaceSchema.safeParse(withAlert).success).toBe(true);
    expect(procurementWorkspaceSchema.safeParse({ ...withAlert, exceptions: [] }).success).toBe(false);
    expect(procurementWorkspaceSchema.safeParse({
      ...withAlert, exceptions: [{ ...withAlert.exceptions[0], code: "PO_OPEN_PAYMENT_FAILED" }],
    }).success).toBe(false);
    for (const invalid of [
      { ...enriched, lines: [line] }, { ...enriched, awaitingReceipts: undefined, billingReview: undefined },
      { ...enriched, billingReview: { code: "AP_DISPUTED", message: "Disputed" } },
      { ...enriched, lines: [{ ...line, billing: { ...timing.billing, unmatchedPieces: 0 } }] },
      { ...enriched, lines: [{ ...line, billing: { ...timing.billing, receiptState: "review" } }] },
    ]) {
      expect(procurementWorkspaceSchema.safeParse({ ...view, lineCosts: invalid }).success).toBe(false);
    }
    actor = delegation.actorId;
    const scoped = await exchange(read, 200, undefined, request);
    expect(vi.mocked(readWorkspaceWithCompletion).mock.lastCall?.[3]).toBe(false);
    expect(scoped.headers.get("Preference-Applied")).toBeNull();
    expect(scoped.payload).not.toHaveProperty("lineCosts");
  });

  it("negotiates components separately and validates both the split and the cost owner's total", async () => {
    const components = {
      source: "invoice", status: "estimate", pieces: 5, productCents: 5000, packagingCents: 50,
      adjustmentCents: 0, inboundCents: 300, landedCents: 5350,
    } as const;
    const preferComponents = { Prefer: lineComponentPreference };
    expect(validator("LineCostPreference")(lineComponentPreference)).toBe(true);
    offerOrder(active, comparison);
    const previous = procurementWorkspaceSchema.parse((await exchange(read, 200, undefined, preferCosts)).payload);
    const enriched = { ...comparison, lines: [{ ...costLine, components }] };
    offerOrder(active, enriched);
    const result = await exchange(read, 200, undefined, { ...preferComponents, "If-None-Match": '"' + previous.version + '"' });
    const view = procurementWorkspaceSchema.parse(result.payload);
    expect(vi.mocked(readWorkspaceWithCompletion).mock.lastCall?.[3]).toBe("components");
    expect(result.headers.get("Preference-Applied")).toBe(lineComponentPreference);
    expect(view.version).not.toBe(previous.version);
    expect(view.lineCosts).toEqual(enriched);
    expect(validator("OrderWorkspace")(view)).toBe(true);
    const pending = { ...components, status: "shipping_pending", inboundCents: null, landedCents: null };
    for (const landed of [null, costLine.landed]) {
      const row = { ...costLine, components: pending, landed };
      const candidate = { ...view, lineCosts: { ...comparison, lines: [row] } };
      expect(validator("OrderWorkspace")(candidate)).toBe(landed === null);
      expect(procurementWorkspaceSchema.safeParse(candidate).success).toBe(landed === null);
    }
    for (const invalid of [
      { productCents: 5001 }, { packagingIncluded: true }, { pieces: 6 }, { inboundCents: null },
      { inboundCents: 0, landedCents: 5050 }, { status: "shipping_pending" }, { status: "cancelled" },
      { status: "review_required" }, { status: "shipping_pending", inboundCents: 0, landedCents: null },
    ]) {
      const line = { ...costLine, components: { ...components, ...invalid } };
      expect(procurementWorkspaceSchema.safeParse({ ...view, lineCosts: { ...comparison, lines: [line] } }).success).toBe(false);
    }
    actor = delegation.actorId;
    const scoped = await exchange(read, 200, undefined, preferComponents);
    expect(vi.mocked(readWorkspaceWithCompletion).mock.lastCall?.[3]).toBe(false);
    expect(scoped.headers.get("Preference-Applied")).toBeNull();
    expect(scoped.payload).not.toHaveProperty("lineCosts");
  });

  it.each([lineCostPreference, lineComponentPreference, orderProgressPreference])(
    "preserves the pending approval precondition and hides %s from agents", async preference => {
    const standard = await exchange(read, 200);
    const result = await exchange(read, 200, undefined, { Prefer: preference });
    const pending = procurementWorkspaceSchema.parse(result.payload);
    expect(pending).toEqual(standard.payload);
    expect(pending.approvalReview).toEqual(review);
    expect(result.headers.get("Preference-Applied")).toBeNull();
    expect(result.headers.get("ETag")).toBe(standard.headers.get("ETag"));
    await exchange(approve, 200, pending.approvalReview, { "Idempotency-Key": key, "If-Match": '"' + pending.version + '"' });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ version: pending.version, review }));

    offerOrder(active, comparison);
    actor = delegation.actorId;
    const machine = await exchange(read, 200);
    const requested = await exchange(read, 200, undefined, { Prefer: preference });
    expect(vi.mocked(readWorkspaceWithCompletion).mock.lastCall?.[3]).toBe(false);
    expect(requested.headers.get("Preference-Applied")).toBeNull();
    expect(requested.payload).toEqual(machine.payload);
    const agent = procurementWorkspaceSchema.parse(requested.payload);
    expect(agent).not.toHaveProperty("lineCosts");
    expect(validator("OrderWorkspace")({ ...agent, lineCosts: comparison })).toBe(false);
  });

  it("requires exact cost units, distinct invoice links and unavailable estimates when evidence fails", async () => {
    offerOrder(active, comparison);
    const view = procurementWorkspaceSchema.parse((await exchange(read, 200, undefined, preferCosts)).payload);
    const validate = validator("OrderWorkspace");
    const withLine = (row: Partial<typeof costLine>) => ({ ...comparison, lines: [{ ...costLine, ...row }] });
    const missing = { ...costLine, billing: null, orderCents: null, unitMills: null, landed: null };
    const lowerBill = { ...billing, billedCents: 4900, differenceCents: -100, unitMills: null };
    for (const lineCosts of [
      { lines: [missing], landedIssue: "Missing cost evidence", adjustmentCents: null },
      { lines: [{ ...costLine, billing: lowerBill }], landedIssue: null, adjustmentCents: -200 },
    ]) {
      expect(validate({ ...view, lineCosts })).toBe(true);
      expect(procurementWorkspaceSchema.safeParse({ ...view, lineCosts }).success).toBe(true);
    }
    const invalid = [
      null, { ...comparison, extra: true }, { ...comparison, landedIssue: "Missing cost evidence" },
      withLine({ unitMills: Number.MAX_SAFE_INTEGER + 1 }), withLine({ orderCents: 1.5 }),
      withLine({ landed: { totalCents: 1, pieces: 0 } }), withLine({ billing: { ...billing, billedCents: 1.5 } }),
      withLine({ billing: { ...billing, differenceCents: 1.5 } }), withLine({ billing: { ...billing, invoiceIds: [] } }),
      withLine({ billing: { ...billing, invoiceIds: ["8", "8"] } }),
    ];
    for (const payload of [
      ...invalid.map(lineCosts => ({ ...view, lineCosts })),
      ...["draft", "pending_approval", "cancelled"].map(status => ({ ...view, order: { ...view.order, status } })),
      { ...view, approvalReview: review },
    ]) {
      expect(validate(payload)).toBe(false);
      expect(procurementWorkspaceSchema.safeParse(payload).success).toBe(false);
    }
    // Runtime validation also cross-checks document relationships and line arithmetic.
    for (const lineCosts of [
      { ...comparison, lines: [] }, { ...comparison, lines: [costLine, costLine] }, withLine({ lineId: "2" }),
      withLine({ billing: { ...billing, invoiceIds: ["9"] } }), withLine({ billing: { ...billing, billedPieces: 4 } }),
      withLine({ billing: { ...billing, differenceCents: 49 } }),
      withLine({ billing: { ...billing, unmatchedPieces: 6 } }),
    ]) expect(procurementWorkspaceSchema.safeParse({ ...view, lineCosts }).success).toBe(false);
  });

  it("submits reviewed terms with strong preconditions and recovers the encoded command key", async () => {
    const headers = { "Idempotency-Key": key, "If-Match": '"' + digest + '"' };
    const success = await exchange(approve, 200, { ...review, notes: "  accepted  " }, headers);
    expect(workspaceApprovalReceipt.parse(success.payload)).toEqual(receipt);
    expect(success.headers.get("Idempotency-Replayed")).toBe("false");
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ key, orderId: "42", version: digest,
      review: { ...review, notes: "accepted" } }));
    execute.mockResolvedValueOnce({ status: 200, body: receipt, replayed: true });
    expect((await exchange(approve, 200, { ...review, notes: "accepted" }, headers)).headers.get("Idempotency-Replayed")).toBe("true");
    expect((await exchange(recover, 200)).payload).toEqual(receipt);
    expect(recovery).toHaveBeenCalledWith(expect.objectContaining({ actorId: "owner" }), key);
    await exchange(recover, 304, undefined, { "If-None-Match": "*" });
  });

  it("publishes validation failures, stale review, pending commands and retryable recovery", async () => {
    const headers = { "Idempotency-Key": key, "If-Match": '"' + digest + '"' };
    await exchange(approve, 400, review);
    await exchange(approve, 428, review, { "Idempotency-Key": key });
    await exchange(approve, 400, review, { ...headers, "If-Match": "*" });
    await exchange(approve, 400, review, { ...headers, "X-Idempotency-Key": key });
    await exchange(approve, 400, { ...review, extra: true }, headers);
    await exchange(approve, 403, { ...review, actorId: "other" }, headers);
    expect(execute).not.toHaveBeenCalled();
    execute.mockRejectedValueOnce(new FinancialCommandError("Stale review", 412, "WORKSPACE_REVIEW_CHANGED"));
    await exchange(approve, 412, review, headers);
    execute.mockRejectedValueOnce(new FinancialCommandError("In progress", 409, "FINANCIAL_COMMAND_IN_PROGRESS"));
    const pending = await exchange(approve, 202, review, headers);
    expect(pending.headers.get("Location")).toBe(path(recover));
    recovery.mockResolvedValueOnce({ status: 202, body: workspaceCommandError.parse({
      code: "WORKSPACE_COMMAND_PENDING", message: "Retry", outcome: "retryable", commandKey: key,
      context: {}, retryable: true, correlationId: digest,
    }) });
    await exchange(recover, 202);
  });

  it("distinguishes a conflicting retry, missing result and unavailable outcome", async () => {
    execute.mockRejectedValueOnce(new FinancialCommandError("Changed request", 422, "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED"));
    await exchange(approve, 409, review, { "Idempotency-Key": key, "If-Match": '"' + digest + '"' });
    recovery.mockRejectedValueOnce(new FinancialCommandError("No result", 404, "WORKSPACE_COMMAND_NOT_FOUND"));
    await exchange(recover, 404);
    recovery.mockRejectedValueOnce(new Error("Private diagnostic"));
    const failed = await exchange(recover, 503);
    expect(failed.headers.get("Retry-After")).toBe("2");
    expect(failed.payload).toMatchObject({ outcome: "unknown", retryable: true });
    expect(JSON.stringify(failed.payload)).not.toContain("Private diagnostic");
  });
});
