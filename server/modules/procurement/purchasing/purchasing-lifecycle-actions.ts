import { readPoCommitments } from "../infrastructure/po-commitment-history.repository";
import { z } from "zod";
import { cancellationBlock } from "../domain/po-commitment.policy";
import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { lockReceivingCustodyFence } from "../application/receiving-custody-public";
import { pendingShortCloseShipments } from "../domain/receipt-admission";
import { readOpenReceivingWork, readPurchaseAssignments } from "../infrastructure/purchase-receipt-assignments.repository";
import type { ReceivingIntegrityTransaction } from "../infrastructure/receiving-close-integrity.repository";
import { readIntegerCents } from "@shared/money-read";
import { purchaseApprovalInputSchema } from "@shared/procurement/purchase-approval-command";
import { supplierDispatchConfirmationSchema } from "@shared/procurement/supplier-dispatch";
import {
  apPaymentAllocations as apPaymentAllocationsTable,
  apPayments as apPaymentsTable,
  poEvents as poEventsTable,
  poEmailOutbox,
  purchaseOrderLines as purchaseOrderLinesTable,
  purchaseOrders as purchaseOrdersTable,
  vendorInvoiceLines,
} from "@shared/schema";
import type { PoFinancialStatus, PoPhysicalStatus } from "@shared/schema/procurement.schema";
import { createDrizzleFinancialCommandRepository } from "../../../platform/commands/command-results.repository";
import {
  recomputePoFinancialAggregates,
} from "../application/ap-ledger.service";
import {
  assertPurchaseOrderCancellationAuthority,
  getPurchaseOrderCancellationPermission,
  PurchaseOrderCancellationAuthorityError,
} from "../domain/purchase-order-cancellation-authority";
import {
  detectPastDue,
  detectQtyVariance,
} from "../application/po-exceptions.service";
import { createWorkspaceApproval, type ApprovalContext } from "./workspace-approval";
import { confirmWorkspaceReview, legacyApprovalDecision, requireLegacyApprovalIdentity } from "../application/workspace/approval-decision";
import { createPurchaseApprovalCommands } from "../application/purchase-approval.commands";
import { purchaseApprovalLinesFingerprint } from "../application/purchase-approval-review";
import {
  assertPurchaseApprovalPermission,
  buildPurchaseApprovalSnapshot,
  PurchaseApprovalAuthorityError,
  purchaseApprovalSnapshotCovers,
} from "../domain/purchase-order-approval.policy";
import {
  buildPoCloseChange,
  buildPoCloseShortChange,
  buildPoCloseShortLinePatch,
  normalizePoCloseShortReason,
} from "../application/purchase-order-close.service";
import { validateDeliverySchedulePatch } from "../application/purchase-order-delivery-schedule";
import type { PurchaseOrderEntryTransaction } from "../infrastructure/purchase-order-entry.repository";
import { assertEmailMatchesApproval, assertNoPendingSupplierDispatch, createSupplierDispatch,
  pinApprovedSupplierDocument, recordInitialExternalDispatch } from "../application/po-dispatch.service";
import { hasPendingDispatch, readDispatchHeader } from "../infrastructure/po-dispatch.repository";
import { canPrepareSupplierDispatch, hasPriorSupplierDispatch } from "../domain/po-dispatch";
import {
  buildPhysicalTransitionChange,
  type PoLifecycleCommand,
} from "../application/purchase-order-lifecycle.service";
import { purchaseOrderUpdatedAtMatchesApplicationVersion } from "../application/purchase-order-lifecycle-version";
import type { PurchasingCatalog } from "./purchasing-catalog";
import type { PurchasingLifecycleLocks } from "./purchasing-lifecycle-locks";
import type { PurchasingReceiving } from "./purchasing-receiving";
import {
  ACTIVE_RECEIPT_STATUSES,
  CANCELLABLE_FROM,
  PHYSICAL_LIFECYCLE_EVENTS,
  PurchasingError,
  VOIDABLE_FROM,
  type LifecycleExpectation,
  type LockedLifecycleEconomics,
  type LockedSendResult,
  type PoLifecycleCommandInput,
  type PurchasingBaseContext,
} from "./purchasing.types";
import type { Transaction } from "../application/purchase-workspace-read";
import { readCloseMatch, type CloseMatch } from "../application/order-close-match";
import {
  authorizeCompletion, checkpointCompletion, inspectCompletion, saveObservation, throwCompletionConflict,
} from "../application/completion-checkpoint";
import { logger } from "../../../platform/observability/logger";

const reviewedCancellation = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(1).max(1000),
}).strict();

export function createPurchasingLifecycleActions(
  ctx: PurchasingBaseContext,
  locks: PurchasingLifecycleLocks,
  deps: {
    persistCompletedVendorPurchaseEvidenceTx: PurchasingCatalog["persistCompletedVendorPurchaseEvidenceTx"];
    createReceiptFromPO: PurchasingReceiving["createReceiptFromPO"];
  },
) {
  const {
    db,
    storage,
    now,
    readApprovalActor,
    readCommandActor,
    reconcileApprovedInvoiceCost,
    lockInventoryCostGraph,
    emitPoEventTx,
    getProcurementSettingsTx,
  } = ctx;
  const {
    observeLifecycleVersion,
    observeLifecycleState,
    lockLifecycleHeader,
    lockLifecycleEconomics,
    getMatchingApprovalTierTx,
    getActiveApprovalTiersTx,
    lifecycleTotalsPatch,
    assertLifecycleReadyToAdvanceTx,
    updateLockedLifecycleHeader,
    approvalCoversLockedEconomics,
    toPurchasingError,
    updatePurchaseOrderStatusWithHistoryTx,
    updatePurchaseOrderLineTx,
    writeLifecycleAuditTx,
    moveLockedPoToPendingApproval,
  } = locks;
  const { persistCompletedVendorPurchaseEvidenceTx, createReceiptFromPO } = deps;

  /**
   * Transition the physical (goods-movement) status of a PO.
   *
   * Validates through purchase-order-lifecycle.service, stamps the appropriate
   * lifecycle timestamp, syncs the legacy `status` column for back-compat,
   * and writes a po_status_history row with old/new physical status.
   *
   * Rule #7: status history and po_events are written in the same transaction
   * so a lifecycle action cannot leave an audit gap.
   */
  async function transitionPhysical(
    poId: number,
    target: PoPhysicalStatus,
    userId?: string,
    notes?: string,
    extraPatch?: Record<string, any>,
    historyFromStatus?: string,
  ): Promise<any> {
    // Supplier dispatch must use the reviewed, explicitly attested send owner.
    if (target === "sent") {
      throw new PurchasingError("Use Record external send with the reviewed PO version to record supplier dispatch.", 400, { code: "PO_EXTERNAL_DISPATCH_CONFIRMATION_REQUIRED" });
    }
    if (target === "placed") {
      throw new PurchasingError("Use Skip sending on the reviewed purchase order.", 400, { code: "PO_SKIP_SENDING_REVIEW_REQUIRED" });
    }
    // Every cancellation entry point uses the same authority and line/audit owner.
    const acknowledgementFields = new Set(["vendorAckDate", "vendorRefNumber", "confirmedDeliveryDate"]);
    if (extraPatch && Object.keys(extraPatch).some(key => target !== "acknowledged" || !acknowledgementFields.has(key))) {
      throw new PurchasingError("Physical transitions do not accept lifecycle or unrelated field overrides", 400, { code: "PO_LIFECYCLE_PATCH_UNSUPPORTED" });
    }
    if (target === "cancelled") {
      return cancel(poId, notes ?? "", userId);
    }
    const expectation = await observeLifecycleVersion(poId);
    const eventType = PHYSICAL_LIFECYCLE_EVENTS[target];
    const result = await db.transaction(async (tx: any) => {
      await lockInventoryCostGraph(tx);
      const po = await lockLifecycleHeader(tx, poId, expectation);
      if (extraPatch?.confirmedDeliveryDate !== undefined) {
        const issues = validateDeliverySchedulePatch(po, {
          confirmedDeliveryDate: extraPatch.confirmedDeliveryDate,
        });
        if (issues.length > 0) {
          const issue = issues[0];
          throw new PurchasingError(issue.message, 400, issue);
        }
      }
      const change = (() => {
        try {
          return buildPhysicalTransitionChange({
            po,
            target,
            userId,
            notes,
            extraPatch,
            historyFromStatus,
          });
        } catch (error) {
          return toPurchasingError(error);
        }
      })();
      const updated = await updatePurchaseOrderStatusWithHistoryTx(
        tx,
        poId,
        change.patch,
        change.history,
      );

      if (eventType) {
        await emitPoEventTx(tx, poId, eventType, userId, {
          from_status: change.history.fromStatus,
          to_status: change.history.toStatus,
          physical_status: target,
        });
      }

      return updated;
    });

    // ── Exception detection hooks (event-driven, Phase 1) ──────────────────
    // Run after the DB write so detection reads fresh data.
    // Non-blocking: detection failures should not roll back the status transition.
    try {
      // Qty variance: detect after goods are received.
      if (target === "received") {
        await detectQtyVariance(poId);
      }
      // Past-due: lazy detection on any physical transition.
      await detectPastDue(poId);
    } catch (detectionErr) {
      // Log but don't throw — detection is best-effort, not transactional.
      logger.error("procurement.purchasing_lifecycle_actions", { message: "[po-exceptions] detection hook failed in transitionPhysical:", error: detectionErr });
    }

    return result;
  }

  /** @deprecated Invoice and payment commands exclusively own financial state.
   * Retain the service signature so older callers receive an explicit rejection
   * instead of silently bypassing ledger evidence or stamping false milestones. */
  async function transitionFinancial(
    _poId: number,
    _target: PoFinancialStatus,
    _userId?: string,
    _notes?: string,
    extraPatch?: Record<string, any>,
  ): Promise<never> {
    if (extraPatch && Object.keys(extraPatch).length > 0) {
      throw new PurchasingError("Financial transitions do not accept additional purchase order changes", 400, { code: "PO_LIFECYCLE_PATCH_UNSUPPORTED" });
    }
    throw new PurchasingError("Purchase order financial state is derived from invoice and payment evidence. Update the source invoice or payment instead.", 409, { code: "PO_FINANCIAL_LEDGER_OWNED" });
  }

  /** @deprecated AP ledger owns invoice-derived PO financial aggregates. */
  async function recomputeFinancialAggregates(poId: number): Promise<void> {
    await recomputePoFinancialAggregates(poId, {
      reason: "Compatibility recompute requested through PurchasingService.",
    });
  }

  /** A no-tier policy permits an authorized buyer to self-approve. A buyer
   * who can only create or edit may still submit the draft for human review.
   * Only a known approval restriction permits that transition. Identity errors
   * and inactive accounts must abort without changing the order. */
  async function automaticApproval(
    tx: PurchaseOrderEntryTransaction, economics: LockedLifecycleEconomics,
    userId: string | undefined, requireApproval: boolean,
  ) {
    if (!userId) throw new PurchasingError("An authenticated buyer is required.", 403, { code: "PO_APPROVAL_ACTOR_REQUIRED" });
    requireLegacyApprovalIdentity(userId);
    try {
      const actor = await readApprovalActor(tx, userId);
      if (actor.userId !== userId) throw new PurchasingError("Approval identity changed.", 403, { code: "PO_APPROVAL_ACTOR_CHANGED" });
      const authority = buildPurchaseApprovalSnapshot({ actor, requireApproval, tier: null, totalCents: economics.totalCents });
      const decision = legacyApprovalDecision(userId, economics.po.createdBy ?? null, economics.totalCents, now(), true);
      return { kind: "approved", decision, authority } as const;
    } catch (error) {
      if (error instanceof PurchaseApprovalAuthorityError) {
        const reason = error.details.code;
        if (reason === "PO_APPROVAL_PERMISSION_REQUIRED" || reason === "PO_APPROVAL_SCOPE_UNSUPPORTED") {
          return { kind: "pending", reason } as const;
        }
        throw new PurchasingError(error.message, error.statusCode, error.details);
      }
      if (error instanceof PurchasingError) {
        const reason: unknown = error.details?.code;
        if (reason === "WORKSPACE_INDEPENDENT_APPROVER_REQUIRED" || reason === "WORKSPACE_EXPLICIT_APPROVAL_REQUIRED") {
          return { kind: "pending", reason } as const;
        }
      }
      throw error;
    }
  }

  async function approvalStillCoversOrder(
    tx: PurchaseOrderEntryTransaction,
    economics: LockedLifecycleEconomics,
    tier: NonNullable<Awaited<ReturnType<typeof getMatchingApprovalTierTx>>>,
  ): Promise<boolean> {
    const [event] = await tx.select({ payloadJson: poEventsTable.payloadJson })
      .from(poEventsTable)
      .where(and(eq(poEventsTable.poId, economics.po.id), inArray(poEventsTable.eventType,
        ["approved", "quantity_amendment_approved", "line_amendment_approved", "delivery_amendment_approved"])))
      .orderBy(desc(poEventsTable.id)).limit(1).for("share");
    const evidence = z.record(z.unknown()).safeParse(event?.payloadJson);
    return evidence.success &&
      approvalCoversLockedEconomics(economics, tier, evidence.data.reviewed_lines_fingerprint) &&
      purchaseApprovalSnapshotCovers({
        snapshot: evidence.data.approval_authority, tier,
        totalCents: economics.totalCents, approvedBy: economics.po.approvedBy ?? null,
      });
  }

  // Runs in the dispatch command transaction, under the same locks as a send.
  // The buyer is recording an existing commitment. Its date, supplier
  // acknowledgement, transport evidence and payments are independent facts.
  async function placeWithoutSending(
    tx: PurchaseOrderEntryTransaction, poId: number, actorId: string, updatedAt: Date, actionId: number,
  ): Promise<void> {
    const economics = await lockLifecycleEconomics(tx, poId, {
      status: "approved", updatedAtMs: updatedAt.getTime(),
    });
    const { po } = economics;
    if (po.status !== "approved" || po.physicalStatus !== "draft" || po.sentToVendorAt != null || po.vendorAckDate != null) {
      throw new PurchasingError("Review the current order before skipping sending.", 409, { code: "PO_LIFECYCLE_CONFLICT" });
    }
    await assertLifecycleReadyToAdvanceTx(tx, economics);
    const settings = await getProcurementSettingsTx(tx);
    const tier = settings.requireApproval ? await getMatchingApprovalTierTx(tx, economics.totalCents) : null;
    if (tier && !await approvalStillCoversOrder(tx, economics, tier)) {
      throw new PurchasingError("Review the current approval before skipping sending.", 409, { code: "PO_SKIP_APPROVAL_REQUIRED" });
    }
    await updateLockedLifecycleHeader(tx, economics, {
      ...lifecycleTotalsPatch(economics), status: "placed", physicalStatus: "placed", updatedBy: actorId,
    });
    await writeLifecycleAuditTx(tx, poId, [
      { fromStatus: "approved", toStatus: "placed", notes: "Order already placed. PO sending skipped." },
    ], [{
      type: "supplier_send_skipped",
      payload: {
        from_status: "approved", to_status: "placed", physical_status: "placed",
        dispatch_action_id: actionId, total_cents: economics.totalCents, source_updated_at: po.updatedAt,
      },
    }], actorId);
  }

  async function sendWithLockedEconomics(
    poId: number,
    userId: string | undefined,
    expectation: LifecycleExpectation,
    options: {
      allowDraft: boolean;
      soloModeOnly: boolean;
      sentNotes: string;
      recordExternalSend: boolean;
      provider?: { deliveryId: number; messageId: string; sourceRevision: string };
      evidence?: { actionId: number; sourceRevision: string };
    },
    transaction?: PurchaseOrderEntryTransaction,
  ): Promise<LockedSendResult> {
    return (transaction ?? db).transaction(async (tx: any) => {
      await lockInventoryCostGraph(tx);
      const economics = await lockLifecycleEconomics(tx, poId, expectation);
      const po = economics.po;
      if (po.status !== "approved" && !(options.allowDraft && po.status === "draft")) {
        throw new PurchasingError(
          `Cannot send PO in '${po.status}' status`,
          409,
          { code: "PO_LIFECYCLE_CONFLICT" },
        );
      }
      if ((po.physicalStatus ?? "draft") !== "draft") {
        throw new PurchasingError(
          `Cannot send PO with physical status '${po.physicalStatus}'`,
          409,
          { code: "PO_LIFECYCLE_PHYSICAL_CONFLICT" },
        );
      }

      await assertLifecycleReadyToAdvanceTx(tx, economics);

      let requireApproval = false;
      if (options.soloModeOnly) {
        const activeTiers = await getActiveApprovalTiersTx(tx);
        if (activeTiers.length > 0) {
          throw new PurchasingError(
            "Approval tiers are configured. Use the individual Submit/Approve/Send steps.",
            400,
          );
        }
      } else {
        const settings = await getProcurementSettingsTx(tx);
        requireApproval = settings.requireApproval;
      }

      const tier = requireApproval
        ? await getMatchingApprovalTierTx(tx, economics.totalCents)
        : null;
      if (tier) {
        if (po.status === "draft") {
          const pendingPo = await moveLockedPoToPendingApproval(tx, economics, tier, userId);
          return { po: pendingPo, status: "pending_approval", pendingApproval: true };
        }
        if (!await approvalStillCoversOrder(tx, economics, tier)) {
          const pendingPo = await moveLockedPoToPendingApproval(
            tx,
            economics,
            tier,
            userId,
            true,
          );
          return { po: pendingPo, status: "pending_approval", pendingApproval: true };
        }
      }

      // Preparing documents is not supplier dispatch. A repeated preparation
      // of unchanged approved terms has no lifecycle or audit side effects.
      const recordDispatch = options.recordExternalSend || !!options.provider;
      if (!recordDispatch && po.status === "approved") {
        return { po, status: "approved", pendingApproval: false };
      }
      const dbTimestamp = sql`date_trunc('milliseconds', transaction_timestamp())`;
      const automatic = po.status === "draft"
        ? await automaticApproval(tx, economics, userId, requireApproval) : null;
      if (automatic?.kind === "pending") {
        const pendingPo = await moveLockedPoToPendingApproval(tx, economics, automatic, userId);
        return { po: pendingPo, status: "pending_approval", pendingApproval: true };
      }
      if (options.recordExternalSend && !options.evidence) {
        const actor = await readCommandActor(tx, userId!);
        if (!actor.active || !actor.permissions.includes("purchasing:create")) {
          throw new PurchasingError("Current purchasing create permission is required.", 403, { code: "PO_DISPATCH_FORBIDDEN" });
        }
      }
      const dispatch = options.evidence ?? (options.recordExternalSend
        ? await recordInitialExternalDispatch(tx, poId, userId!) : undefined);
      const approvalNotes = requireApproval
        ? "Auto-approved (no matching tier)"
        : options.soloModeOnly
          ? "Auto-approved (solo mode - no approval tiers)"
          : "Auto-approved (approval not required)";
      const updated = await updateLockedLifecycleHeader(tx, economics, {
        ...lifecycleTotalsPatch(economics),
        status: recordDispatch ? "sent" : "approved",
        physicalStatus: recordDispatch ? "sent" : "draft",
        ...(automatic ? {
          approvedBy: userId ?? null,
          approvedAt: dbTimestamp,
          approvalNotes,
          approvalTierId: null,
        } : {}),
        ...(recordDispatch ? {
          sentToVendorAt: dbTimestamp,
          orderDate: po.orderDate ?? dbTimestamp,
        } : {}),
        updatedBy: userId ?? null,
      });

      const histories: Array<{ fromStatus: string | null; toStatus: string; notes?: string }> = [];
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      if (automatic) {
        histories.push({ fromStatus: "draft", toStatus: "approved", notes: approvalNotes });
        events.push({
          type: "approved",
          payload: {
            from_status: "draft",
            to_status: "approved",
            auto: true,
            decision: automatic.decision,
            approval_authority: automatic.authority,
            require_approval: requireApproval,
            total_cents: economics.totalCents,
          },
        });
      }
      if (recordDispatch) {
        histories.push({ fromStatus: "approved", toStatus: "sent", notes: options.sentNotes });
        events.push({
          type: "sent_to_vendor",
          payload: {
            ...(options.provider ? {
              method: "email_provider",
              email_delivery_id: options.provider.deliveryId,
              provider_message_id: options.provider.messageId,
              document_source_revision: options.provider.sourceRevision,
            } : { method: "operator_recorded", dispatch_action_id: dispatch?.actionId, document_source_revision: dispatch?.sourceRevision }),
            delivery_verified: false,
            total_cents: economics.totalCents,
            source_updated_at: po.updatedAt,
          },
        });
      }
      await writeLifecycleAuditTx(tx, poId, histories, events, userId);
      if (automatic) await pinApprovedSupplierDocument(tx, poId, userId!);
      return { po: updated, status: recordDispatch ? "sent" : "approved", pendingApproval: false };
    });
  }

  // Each pass reads the immutable outbox entry itself. Caller-supplied evidence
  // (including a provider ID from an HTTP request) cannot authorize dispatch.
  async function reviewEmailDispatch(
    tx: PurchaseOrderEntryTransaction,
    deliveryId: number,
    stage: { kind: "before_transport"; leaseToken: string } | { kind: "provider_accepted" },
  ): Promise<boolean> {
    const [delivery] = await tx.select({
      poId: poEmailOutbox.purchaseOrderId,
      status: poEmailOutbox.status,
      actor: poEmailOutbox.createdBy,
      sourceRevision: poEmailOutbox.documentSourceRevision,
      createdAt: poEmailOutbox.createdAt,
      hold: poEmailOutbox.documentHoldReason,
      leaseToken: poEmailOutbox.leaseToken,
      providerId: poEmailOutbox.providerMessageId,
      sentAt: poEmailOutbox.sentAt,
    }).from(poEmailOutbox).where(eq(poEmailOutbox.id, deliveryId)).for("share");
    if (!delivery?.actor || !delivery.sourceRevision || delivery.hold ||
        (stage.kind === "before_transport"
          ? delivery.status !== "processing" || delivery.leaseToken !== stage.leaseToken
          : delivery.status !== "sent" || !delivery.providerId || !delivery.sentAt)) {
      throw new PurchasingError("A verified email delivery is required.", 409, { code: "PO_EMAIL_EVIDENCE_REQUIRED" });
    }

    await lockInventoryCostGraph(tx);
    if (stage.kind === "before_transport" && await hasPendingDispatch(tx, delivery.poId, deliveryId)) {
      throw new PurchasingError("Verify the earlier provider outcome first.", 409, { code: "PO_EMAIL_OUTCOME_UNCERTAIN" });
    }
    const actor = await readCommandActor(tx, delivery.actor);
    if (!actor.active || !actor.permissions.includes("purchasing:edit") || !actor.permissions.includes("purchasing:view")) {
      throw new PurchasingError("An active purchasing editor is required.", 403, { code: "PO_EMAIL_ACTOR_REQUIRED" });
    }
    const po = await readDispatchHeader(tx, delivery.poId, true);
    if (!po || !canPrepareSupplierDispatch(po.status)) {
      throw new PurchasingError("The purchase order requires review before sending.", 409, { code: "PO_EMAIL_APPROVAL_REQUIRED" });
    }
    await assertEmailMatchesApproval(tx, { poId: delivery.poId, emailId: deliveryId, actorId: delivery.actor,
      sourceRevision: delivery.sourceRevision, previouslySent: hasPriorSupplierDispatch(po) });
    // A copy requested after placement must never restart the lifecycle.
    if (po.status !== "approved") return true;
    const result = await sendWithLockedEconomics(delivery.poId, delivery.actor, {
      status: po.status, updatedAtMs: po.updatedAt.getTime(),
    }, {
      allowDraft: false,
      soloModeOnly: false,
      sentNotes: `Email provider accepted supplier document (delivery #${deliveryId})`,
      recordExternalSend: false,
      provider: stage.kind === "provider_accepted" && delivery.providerId
        ? { deliveryId, messageId: delivery.providerId, sourceRevision: delivery.sourceRevision }
        : undefined,
    }, tx);
    return !result.pendingApproval;
  }

  async function authorizeEmailDispatch(deliveryId: number, leaseToken: string): Promise<void> {
    const allowed = await db.transaction(async (tx: PurchaseOrderEntryTransaction) => {
      return reviewEmailDispatch(tx, deliveryId, { kind: "before_transport", leaseToken });
    });
    // Requiring a fresh approval must survive the decision to stop transport.
    if (!allowed) throw new PurchasingError("Approval is required.", 409, { code: "PO_EMAIL_APPROVAL_REQUIRED" });
  }

  async function recordEmailDispatch(tx: PurchaseOrderEntryTransaction, deliveryId: number): Promise<void> {
    await reviewEmailDispatch(tx, deliveryId, { kind: "provider_accepted" });
  }

  const supplierDispatch = createSupplierDispatch(ctx, async (tx, id, actorId, updatedAt, actionId, sourceRevision) => {
    const result = await sendWithLockedEconomics(id, actorId, { status: "approved", updatedAtMs: updatedAt.getTime() }, {
      allowDraft: false, soloModeOnly: false, recordExternalSend: true,
      sentNotes: `Supplier dispatch confirmed (evidence #${actionId})`,
      evidence: { actionId, sourceRevision },
    }, tx);
    if (result.pendingApproval) throw new PurchasingError("Review the approval decision before dispatching this document.",
      409, { code: "PO_EMAIL_APPROVAL_REQUIRED" });
  }, placeWithoutSending);

  async function submit(id: number, userId?: string) {
    const expectation = await observeLifecycleState(
      id,
      ["draft"],
      (status) => `Cannot submit PO in '${status}' status`,
    );
    return db.transaction(async (tx: any) => {
      await lockInventoryCostGraph(tx);
      const economics = await lockLifecycleEconomics(tx, id, expectation);
      await assertLifecycleReadyToAdvanceTx(tx, economics);
      const tier = await getMatchingApprovalTierTx(tx, economics.totalCents);
      if (tier) {
        return moveLockedPoToPendingApproval(tx, economics, tier, userId);
      }

      const settings = await getProcurementSettingsTx(tx);
      const automatic = await automaticApproval(tx, economics, userId, settings.requireApproval);
      if (automatic.kind === "pending") {
        return moveLockedPoToPendingApproval(tx, economics, automatic, userId);
      }
      const dbTimestamp = sql`date_trunc('milliseconds', transaction_timestamp())`;
      const updated = await updateLockedLifecycleHeader(tx, economics, {
        ...lifecycleTotalsPatch(economics),
        status: "approved",
        approvalTierId: null,
        approvedBy: userId ?? null,
        approvedAt: dbTimestamp,
        approvalNotes: "Auto-approved (below approval threshold)",
        updatedBy: userId ?? null,
      });
      await writeLifecycleAuditTx(
        tx,
        id,
        [{ fromStatus: "draft", toStatus: "approved", notes: "Auto-approved (below threshold)" }],
        [{
          type: "approved",
          payload: {
            from_status: "draft",
            to_status: "approved",
            auto: true,
            decision: automatic.decision,
            approval_authority: automatic.authority,
            reason: "below_threshold",
            total_cents: economics.totalCents,
          },
        }],
        userId,
      );
      await pinApprovedSupplierDocument(tx, id, userId!);
      return updated;
    });
  }

  async function returnToDraft(id: number, userId?: string, notes?: string) {
    const expectation = await observeLifecycleState(
      id,
      ["pending_approval"],
      (status) => `Cannot return PO in '${status}' status to draft`,
    );
    return db.transaction(async (tx: any) => {
      await lockInventoryCostGraph(tx);
      const economics = await lockLifecycleEconomics(tx, id, expectation);
      const updated = await updateLockedLifecycleHeader(tx, economics, {
        ...lifecycleTotalsPatch(economics),
        status: "draft",
        physicalStatus: "draft",
        approvalTierId: null,
        approvedBy: null,
        approvedAt: null,
        approvalNotes: null,
        updatedBy: userId ?? null,
      });
      await writeLifecycleAuditTx(
        tx,
        id,
        [{
          fromStatus: economics.po.status,
          toStatus: "draft",
          notes: notes || "Returned to draft",
        }],
        [{
          type: "returned_to_draft",
          payload: {
            from_status: economics.po.status,
            to_status: "draft",
            notes: notes ?? null,
            total_cents: economics.totalCents,
          },
        }],
        userId,
      );
      return updated;
    });
  }

  async function approveInTransaction(tx: any, id: number, userId: string | undefined, input: unknown, context?: ApprovalContext) {
    if (!userId?.trim()) {
      logger.warn("procurement.approval.denied", { event: "procurement.approval.denied", purchaseOrderId: id, code: "PO_APPROVAL_ACTOR_REQUIRED" });
      throw new PurchasingError("An authenticated user is required to approve this purchase order.", 403, { code: "PO_APPROVAL_ACTOR_REQUIRED" });
    }
    try {
      await lockInventoryCostGraph(tx);
      const actor = assertPurchaseApprovalPermission(await readApprovalActor(tx, userId));
      const parsed = purchaseApprovalInputSchema.safeParse(input);
      if (!parsed.success) throw new PurchasingError("Reload and review the purchase order before approving its current terms.", 400, { code: "PO_APPROVAL_REVIEW_REQUIRED" });
      const { expectedUpdatedAt, expectedTotalCents, expectedLinesFingerprint, notes } = parsed.data;
      const headers = await tx.select({ ...getTableColumns(purchaseOrdersTable) }).from(purchaseOrdersTable)
        .where(eq(purchaseOrdersTable.id, id)).limit(1).for("update");
      const reviewed = headers[0];
      if (!reviewed) throw new PurchasingError("Purchase order not found", 404);
      if (new Date(reviewed.updatedAt).getTime() !== Date.parse(expectedUpdatedAt)) {
        throw new PurchasingError("Purchase order changed since your review. Reload and review the current terms before approving.", 409, { code: "PO_APPROVAL_REVIEW_STALE" });
      }
      if (!["draft", "pending_approval"].includes(reviewed.status)) throw new PurchasingError(`Cannot approve PO in '${reviewed.status}' status`, 409, { code: "PO_APPROVAL_STATUS_CHANGED" });
      const expectation = { status: reviewed.status, updatedAtMs: Date.parse(expectedUpdatedAt) };
      const economics = await lockLifecycleEconomics(tx, id, expectation);
      if (purchaseApprovalLinesFingerprint(economics.lines) !== expectedLinesFingerprint) {
        throw new PurchasingError("Purchase order lines changed since your review. Reload and review the current supplier terms before approving.", 409, { code: "PO_APPROVAL_LINES_REVIEW_STALE" });
      }
      await assertLifecycleReadyToAdvanceTx(tx, economics);
      const settings = await getProcurementSettingsTx(tx);
      const currentTier = settings.requireApproval ? await getMatchingApprovalTierTx(tx, economics.totalCents) : null;
      const approvalAuthority = buildPurchaseApprovalSnapshot({
        actor, requireApproval: settings.requireApproval, tier: currentTier, totalCents: economics.totalCents,
      });
      if (economics.correctedLegacyEconomics || economics.totalCents !== expectedTotalCents
        || readIntegerCents(economics.po.totalCents, "total", true) !== expectedTotalCents) {
        throw new PurchasingError("The saved purchase amounts do not match the reviewed terms. Return the PO to draft, save its corrected terms, and review it again before approval.", 409, { code: "PO_APPROVAL_ECONOMICS_REVIEW_REQUIRED" });
      }
      if (
        economics.po.status === "pending_approval" &&
        currentTier &&
        Number(economics.po.approvalTierId) !== Number(currentTier.id)
      ) {
        throw new PurchasingError(
          "Purchase order economics changed to a different approval tier; submit it again",
          409,
          {
            code: "PO_APPROVAL_TIER_CHANGED",
            previousTierId: economics.po.approvalTierId ?? null,
            currentTierId: currentTier.id,
            totalCents: economics.totalCents,
          },
        );
      }

      const decision = context
        ? await confirmWorkspaceReview(tx, context, id, userId, reviewed.createdBy ?? null, economics.totalCents)
        : legacyApprovalDecision(userId, reviewed.createdBy ?? null, economics.totalCents, now());
      // The transaction can begin before a lock wait. For a delegated review
      // the receipt must show the instant PostgreSQL checked the live grants.
      const dbTimestamp = context ? new Date(decision.effectiveAt)
        : sql`date_trunc('milliseconds', transaction_timestamp())`;
      const updated = await updateLockedLifecycleHeader(tx, economics, {
        ...lifecycleTotalsPatch(economics),
        status: "approved",
        approvalTierId: currentTier?.id ?? economics.po.approvalTierId ?? null,
        approvedBy: userId ?? null,
        approvedAt: dbTimestamp,
        approvalNotes: notes ?? null,
        updatedBy: userId ?? null,
      });
      await writeLifecycleAuditTx(
        tx,
        id,
        [{ fromStatus: economics.po.status, toStatus: "approved", notes: notes || "Approved" }],
        [{
          type: "approved",
          payload: {
            from_status: economics.po.status,
            to_status: "approved",
            notes: notes ?? null,
            tier_id: currentTier?.id ?? economics.po.approvalTierId ?? null,
            total_cents: economics.totalCents,
            approval_authority: approvalAuthority,
            decision,
            reviewed_updated_at: expectedUpdatedAt,
            reviewed_lines_fingerprint: expectedLinesFingerprint,
          },
        }],
        userId,
      );
      await pinApprovedSupplierDocument(tx, id, userId);
      return { ...updated, reviewedUpdatedAt: expectedUpdatedAt, reviewedLinesFingerprint: expectedLinesFingerprint };
    } catch (error: unknown) {
      if (error instanceof PurchaseApprovalAuthorityError) {
        logger.warn("procurement.approval.denied", { event: "procurement.approval.denied", purchaseOrderId: id, actorId: userId, ...error.details });
        throw new PurchasingError(error.message, error.statusCode, error.details);
      }
      logger.error("procurement.approval.failed", { event: "procurement.approval.failed", purchaseOrderId: id, actorId: userId, code: error instanceof PurchasingError ? error.details?.code ?? "PO_APPROVAL_REJECTED" : "PO_APPROVAL_TRANSACTION_FAILED" });
      throw error;
    }
  }

  async function approve(id: number, userId?: string, notes?: string, review?: { expectedUpdatedAt: unknown; expectedTotalCents: unknown; expectedLinesFingerprint: unknown }) {
    return db.transaction((tx: any) => approveInTransaction(tx, id, userId, { ...review, ...(notes === undefined ? {} : { notes }) }));
  }

  const approvalCommands = createPurchaseApprovalCommands({
    authorize: async (actorId) => {
      requireLegacyApprovalIdentity(actorId);
      try { await db.transaction(async (tx: any) => assertPurchaseApprovalPermission(await readApprovalActor(tx, actorId))); }
      catch (error) {
        if (error instanceof PurchaseApprovalAuthorityError) throw new PurchasingError(error.message, error.statusCode, error.details);
        throw error;
      }
    },
    approve: approveInTransaction,
  }, createDrizzleFinancialCommandRepository(db));

  async function send(id: number, userId?: string, confirmation?: unknown) {
    if (!userId?.trim()) throw new PurchasingError("An authenticated operator is required to record supplier dispatch.", 401, { code: "PO_DISPATCH_ACTOR_REQUIRED" });
    const parsedConfirmation = supplierDispatchConfirmationSchema.safeParse(confirmation);
    if (!parsedConfirmation.success) {
      throw new PurchasingError("Confirm that the reviewed PO was already sent outside Echelon before recording dispatch.", 400, { code: "PO_EXTERNAL_DISPATCH_CONFIRMATION_REQUIRED" });
    }
    const expectation = await observeLifecycleState(
      id,
      ["approved"],
      (status) => `Cannot send PO in '${status}' status`,
    );
    // Bind the operator attestation to the displayed PO terms. The same
    // expectation is checked again under the header lock for waiting writers.
    if (expectation.updatedAtMs !== Date.parse(parsedConfirmation.data.expectedUpdatedAt)) {
      throw new PurchasingError("Purchase order changed since your review. Reload and review the supplier document before recording dispatch.", 409, { code: "PO_DISPATCH_REVIEW_STALE" });
    }
    const result = await sendWithLockedEconomics(id, userId, expectation, {
      allowDraft: false,
      soloModeOnly: false,
      sentNotes: "Operator recorded that the PO was sent outside Echelon",
      recordExternalSend: true,
    });
    return result.po;
  }

  /**
   * Legacy preparation entry point for solo mode. Approval makes the supplier
   * document available; recording external dispatch is a separate command.
   */
  async function sendToVendor(id: number, userId?: string) {
    const expectation = await observeLifecycleState(
      id,
      ["draft", "approved"],
      (status) => `Cannot send-to-vendor from '${status}' status. Use individual steps.`,
    );
    const result = await sendWithLockedEconomics(id, userId, expectation, {
      allowDraft: true,
      soloModeOnly: true,
      sentNotes: "Prepared for supplier review",
      recordExternalSend: false,
    });
    return result.po;
  }

  async function acknowledge(id: number, data: { vendorRefNumber?: string; confirmedDeliveryDate?: Date }, userId?: string) {
    const result = await transitionPhysical(id, "acknowledged", userId, "Vendor acknowledged", {
      vendorAckDate: new Date(),
      vendorRefNumber: data.vendorRefNumber,
      confirmedDeliveryDate: data.confirmedDeliveryDate,
    });

    return result;
  }

  /** A hold-only receipt can leave a PO in sent/acknowledged. Check physical
   * evidence under the graph, custody and PO locks before retiring any lines. */
  async function assertNoPendingReceiving(tx: ReceivingIntegrityTransaction, id: number, operation: "cancel" | "close_short") {
    const pending = await readOpenReceivingWork(tx, id);
    if (!pending.activeReceiptId && !pending.observationId) return;
    const action = operation === "cancel" ? "cancelling this purchase" : "closing this purchase short";
    throw new PurchasingError(`Finish the open receipt or resolve held goods before ${action}.`, 409, {
      code: operation === "cancel" ? "PO_CANCEL_RECEIVING_PENDING" : "PO_CLOSE_SHORT_RECEIVING_PENDING",
      purchaseOrderId: id, ...pending,
    });
  }

  async function cancel(id: number, reason: string, userId?: string, expectedUpdatedAt?: unknown) {
    if (typeof reason !== "string" || !reason.trim()) throw new PurchasingError("Cancel reason is required", 400);
    if (!userId?.trim()) {
      logger.warn("procurement.cancellation.denied", { event: "procurement.cancellation.denied", purchaseOrderId: id, code: "PO_CANCEL_ACTOR_REQUIRED" });
      throw new PurchasingError("An authenticated user is required to cancel this purchase order.", 403, { code: "PO_CANCEL_ACTOR_REQUIRED" });
    }
    reason = reason.trim();
    const expectation = await observeLifecycleVersion(id);

    const result = await db.transaction(async (tx: any) => {
      await lockInventoryCostGraph(tx);
      await lockReceivingCustodyFence(tx, "read");
      const actor = await readCommandActor(tx, userId);
      const po = await lockLifecycleHeader(tx, id, expectation);
      try {
        assertPurchaseOrderCancellationAuthority(po, actor);
      } catch (error) {
        if (error instanceof PurchaseOrderCancellationAuthorityError) {
          logger.warn("procurement.cancellation.denied", { event: "procurement.cancellation.denied", purchaseOrderId: id, ...error.details });
          throw new PurchasingError(error.message, error.statusCode, error.details);
        }
        throw error;
      }
      await assertNoPendingSupplierDispatch(tx, id);
      if (!CANCELLABLE_FROM.has(po.status) && !VOIDABLE_FROM.has(po.status)) {
        throw new PurchasingError(`Cannot cancel/void PO in '${po.status}' status`, 400);
      }
      const lines = await tx
        .select()
        .from(purchaseOrderLinesTable)
        .where(eq(purchaseOrderLinesTable.purchaseOrderId, id))
        .orderBy(purchaseOrderLinesTable.id)
        .for("update");
      await assertNoPendingReceiving(tx, id, "cancel");
      if (expectedUpdatedAt !== undefined && (typeof expectedUpdatedAt !== "string" ||
          Date.parse(expectedUpdatedAt) !== expectation.updatedAtMs)) {
        throw new PurchasingError("This purchase order changed. Review the latest version before cancelling.", 409, { code: "PO_CANCEL_STALE" });
      }
      const block = cancellationBlock(lines, await readPoCommitments(tx, id));
      if (block) throw new PurchasingError(block.message, 409, { ...block, purchaseOrderId: id });
      const clockValue = now();
      if (!(clockValue instanceof Date) || !Number.isFinite(clockValue.getTime())) {
        throw new PurchasingError("Cancellation could not obtain a valid command timestamp", 500, { code: "PO_CANCEL_CLOCK_INVALID" });
      }
      // One immutable command time ties the header, changed lines and both audit
      // records together; do not sample wall time separately at each write.
      const cancelledAt = new Date(clockValue.getTime());
      const permission = getPurchaseOrderCancellationPermission(po);
      const change = (() => {
        try {
          return buildPhysicalTransitionChange({
            po,
            target: "cancelled",
            now: cancelledAt,
            userId,
            notes: reason,
            extraPatch: { cancelReason: reason },
          });
        } catch (error) {
          return toPurchasingError(error);
        }
      })();
      const lineChanges: Array<{
        line_id: number;
        before: { status: string; cancelled_qty: number | null };
        after: { status: string; cancelled_qty: number };
      }> = [];
      for (const line of lines) {
        if (line.status === "open") {
          const updatedLine = await updatePurchaseOrderLineTx(tx, line.id, {
            status: "cancelled",
            cancelledQty: line.orderQty,
          }, cancelledAt);
          if (!updatedLine) throw new PurchasingError("Purchase order line changed during cancellation", 409, { code: "PO_CANCEL_LINE_CONFLICT", lineId: line.id });
          lineChanges.push({
            line_id: line.id,
            before: { status: line.status, cancelled_qty: line.cancelledQty ?? null },
            after: { status: updatedLine.status, cancelled_qty: updatedLine.cancelledQty },
          });
        }
      }

      const updated = await updatePurchaseOrderStatusWithHistoryTx(
        tx,
        id,
        change.patch,
        change.history,
        cancelledAt,
      );
      if (!updated) throw new PurchasingError("Purchase order changed during cancellation", 409, { code: "PO_CANCEL_HEADER_CONFLICT" });
      await emitPoEventTx(tx, id, "cancelled", userId, {
        from_status: change.history.fromStatus,
        to_status: change.history.toStatus,
        physical_status: "cancelled",
        reason,
        required_permission: `${permission.resource}:${permission.action}`,
        before: { status: po.status, physical_status: po.physicalStatus ?? null },
        after: { status: updated.status, physical_status: updated.physicalStatus },
        line_changes: lineChanges,
      }, cancelledAt);
      return updated;
    });

    try {
      await detectPastDue(id);
    } catch (detectionErr) {
      logger.error("procurement.purchasing_lifecycle_actions", { message: "[po-exceptions] detection hook failed in cancel:", error: detectionErr });
    }

    return result;
  }

  // Legacy POST /close and the pilot scheduler share this transaction. Only
  // Purchasing changes the header. No AP, inventory or valuation repair here.
  async function completeOrder(id: number, operatorId: string | undefined, automatic: boolean, notes?: string) {
    if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) {
      throw new PurchasingError("Invalid purchase order.", 400, { code: "PO_COMPLETION_ID" });
    }
    const expectation = await observeLifecycleState(
      id, ["received", "partially_received", "closed"],
      (status) => `Cannot close PO in '${status}' status`,
    );
    return db.transaction(async (tx: Transaction) => {
      await lockInventoryCostGraph(tx);
      const actorId = await authorizeCompletion(tx, operatorId, automatic);
      const po = await lockLifecycleHeader(tx, id, expectation);
      const observedAt = now();
      const observation = {
        purchaseOrderId: id, actorId, at: observedAt,
        kind: automatic ? "automatic" as const : "requested" as const,
      };
      if (automatic && !(await getProcurementSettingsTx(tx)).autoCloseOnReconcile) {
        return { updated: po, checkpoint: null };
      }
      // An existing physical close (including short close) is never rewritten.
      // Capture changes in the three independent outcomes without replaying
      // supplier history, financial postings or the original status event.
      if (po.status === "closed" || (automatic && po.status !== "received")) {
        const checkpoint = await checkpointCompletion(tx, observation, !automatic);
        return { updated: po, checkpoint };
      }
      const lines = await tx.select().from(purchaseOrderLinesTable)
        .where(eq(purchaseOrderLinesTable.purchaseOrderId, id))
        .orderBy(purchaseOrderLinesTable.id).for("update");
      const userId = automatic ? undefined : actorId;
      const change = (() => {
        try {
          return buildPoCloseChange({ po, lines, userId, notes, now: observedAt });
        } catch (error) {
          return toPurchasingError(error);
        }
      })();
      const match = await readCloseMatch(tx, id);
      if (!automatic && match.kind === "blocked") throwMatchConflict(id, match);
      const decision = await inspectCompletion(tx, id, match);
      if (decision.completion.state !== "closed" || match.kind !== "verified") {
        if (!automatic) throwCompletionConflict(decision);
        const checkpoint = await saveObservation(tx, observation, decision);
        return { updated: po, checkpoint };
      }
      const updated = await updatePurchaseOrderStatusWithHistoryTx(
        tx, id, change.patch, change.history, observedAt,
      );
      await emitPoEventTx(tx, id, "closed", userId, {
        from_status: change.history.fromStatus, to_status: change.history.toStatus,
        notes: notes ?? null, trigger: observation.kind, operator_id: actorId,
        accepted_match_variance_invoice_ids: match.acceptedInvoiceIds,
        match_source_fingerprint: match.sourceFingerprint, completion_version: decision.version,
      }, observedAt);
      await persistCompletedVendorPurchaseEvidenceTx(tx, id, observedAt, userId);
      // Hash the resulting header as well. If any owner no longer agrees, roll
      // back the entire change. A retry observes this exact checkpoint.
      const checkpoint = await checkpointCompletion(tx, observation, true, match);
      return { updated, checkpoint };
    }, { isolationLevel: "serializable" }).catch((error: unknown) => {
      const conflict = z.object({ code: z.enum(["40001", "40P01"]) });
      if (conflict.safeParse(error).success || z.object({ cause: conflict }).safeParse(error).success) {
        throw new PurchasingError("Order evidence changed. Refresh the order before retrying.", 409, {
          code: "PO_LIFECYCLE_CONFLICT", purchaseOrderId: id,
        });
      }
      throw error;
    });
  }

  async function close(id: number, userId?: string, notes?: string) {
    return (await completeOrder(id, userId, false, notes)).updated;
  }

  async function reconcileCompletion(id: number, operatorId: string) {
    return (await completeOrder(id, operatorId, true)).checkpoint;
  }

  function throwMatchConflict(id: number, outcome: Extract<CloseMatch, { kind: "blocked" }>): never {
    const nextAction = "Correct missing mappings and resolve or accept current variances before closing the PO.";
    const unresolvedParts: string[] = [];
    if (outcome.unresolvedLineCount > 0) {
      unresolvedParts.push(
        `${outcome.unresolvedLineCount} unresolved invoice line${outcome.unresolvedLineCount === 1 ? "" : "s"}`,
      );
    }
    if (outcome.unmappedInvoiceCount > 0) {
      unresolvedParts.push(
        `${outcome.unmappedInvoiceCount} invoice${outcome.unmappedInvoiceCount === 1 ? "" : "s"} without mapped PO lines`,
      );
    }
    throw new PurchasingError(
      `Cannot close PO: invoice${outcome.invoiceLabels.length === 1 ? "" : "s"} ${outcome.invoiceLabels.join(", ")} have ${unresolvedParts.join(" and ")}. ${nextAction}`,
      409,
      {
        code: "PO_CLOSE_3WAY_MATCH_BLOCKED",
        purchaseOrderId: id,
        invoiceIds: outcome.blockedInvoiceIds,
        lineIds: outcome.lineIds,
        statusCounts: outcome.statusCounts,
      },
    );
  }

  async function closeShort(id: number, reason: string, userId?: string) {
    try {
      reason = normalizePoCloseShortReason(reason);
    } catch (error) {
      return toPurchasingError(error);
    }
    const expectation = await observeLifecycleState(
      id,
      ["partially_received"],
      () => "Can only close-short a partially received PO",
    );

    return db.transaction(async (tx: any) => {
      await lockInventoryCostGraph(tx);
      await lockReceivingCustodyFence(tx, "read");
      const po = await lockLifecycleHeader(tx, id, expectation);
      const lines = await tx
        .select()
        .from(purchaseOrderLinesTable)
        .where(eq(purchaseOrderLinesTable.purchaseOrderId, id))
        .orderBy(purchaseOrderLinesTable.id)
        .for("update");
      await assertNoPendingSupplierDispatch(tx, id);
      await assertNoPendingReceiving(tx, id, "close_short");
      const shipments = pendingShortCloseShipments(await readPurchaseAssignments(tx, id, true));
      if (shipments.length) {
        throw new PurchasingError("Shipment quantities are still in progress. Review the pending deliveries before closing short.", 409,
          { code: "PO_CLOSE_SHORT_SHIPMENT_PENDING", purchaseOrderId: id, shipmentIds: shipments });
      }
      const change = (() => {
        try {
          return buildPoCloseShortChange({ po, reason, userId, now: now() });
        } catch (error) {
          return toPurchasingError(error);
        }
      })();
      const closedAt = change.patch.closedAt as Date;
      for (const line of lines) {
        const linePatch = buildPoCloseShortLinePatch(line, reason);
        if (linePatch) {
          await updatePurchaseOrderLineTx(tx, line.id, linePatch, closedAt);
        }
      }

      if (reconcileApprovedInvoiceCost) {
        for (const line of lines) {
          await reconcileApprovedInvoiceCost(Number(line.id), tx, userId);
        }
      }

      const updated = await updatePurchaseOrderStatusWithHistoryTx(
        tx,
        id,
        change.patch,
        change.history,
        closedAt,
      );
      await emitPoEventTx(tx, id, "closed_short", userId, {
        from_status: change.history.fromStatus,
        to_status: change.history.toStatus,
        reason,
      }, closedAt);
      await persistCompletedVendorPurchaseEvidenceTx(
        tx,
        id,
        closedAt,
        userId,
      );
      return updated;
    });
  }

  // ── LIFECYCLE COMMAND DISPATCH ─────────────────────────────────

  async function executeLifecycleCommand(
    id: number,
    command: PoLifecycleCommand,
    input: PoLifecycleCommandInput = {},
    userId?: string,
  ) {
    switch (command) {
      case "submit":
        return submit(id, userId);
      case "return_to_draft":
        return returnToDraft(id, userId, input.notes);
      case "approve":
        return approve(id, userId, input.notes, { expectedUpdatedAt: input.expectedUpdatedAt, expectedTotalCents: input.expectedTotalCents, expectedLinesFingerprint: input.expectedLinesFingerprint });
      case "send":
        return send(id, userId, { confirmedSentExternally: input.confirmedSentExternally, expectedUpdatedAt: input.expectedUpdatedAt });
      case "send_to_vendor":
        return sendToVendor(id, userId);
      case "acknowledge":
        return acknowledge(
          id,
          {
            vendorRefNumber: input.vendorRefNumber,
            confirmedDeliveryDate: input.confirmedDeliveryDate,
          },
          userId,
        );
      case "mark_shipped":
        return transitionPhysical(id, "shipped", userId, input.notes);
      case "mark_in_transit":
        return transitionPhysical(id, "in_transit", userId, input.notes);
      case "mark_arrived":
        return transitionPhysical(id, "arrived", userId, input.notes);
      case "create_receipt":
        return createReceiptFromPO(id, userId);
      case "cancel":
        if (!reviewedCancellation.safeParse(input).success) {
          throw new PurchasingError("Review the current PO and give a cancellation reason.", 400, { code: "PO_CANCEL_REVIEW_REQUIRED" });
        }
        return cancel(id, input.reason ?? "", userId, input.expectedUpdatedAt);
      case "close":
        return close(id, userId, input.notes);
      case "close_short":
        return closeShort(id, input.reason ?? "", userId);
      default: {
        const exhaustive: never = command;
        throw new PurchasingError(`Unknown PO lifecycle command '${exhaustive}'`, 400, {
          command: exhaustive,
        });
      }
    }
  }

  return {
    sendWithLockedEconomics,
    authorizeEmailDispatch,
    recordEmailDispatch,
    supplierDispatch,
    transitionPhysical,
    transitionFinancial,
    recomputeFinancialAggregates,
    submit,
    returnToDraft,
    approve,
    approveCommand: approvalCommands.execute,
    workspaceApproval: createWorkspaceApproval(db, approveInTransaction),
    send,
    sendToVendor,
    acknowledge,
    cancel,
    close,
    reconcileCompletion,
    closeShort,
    executeLifecycleCommand,
  };
}

export type PurchasingLifecycleActions = ReturnType<typeof createPurchasingLifecycleActions>;
