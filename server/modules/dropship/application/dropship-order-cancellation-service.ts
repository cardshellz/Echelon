import { createHash } from "crypto";
import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { cancellationNeedsReview, UNCONFIRMED_CANCELLATION } from "../domain/remote-cancellation";
import { CANCELLATION_AUTHORIZATION_REQUIRED, canResubmitCancellationFailure, type CancellationAuthorization } from "../domain/order-cancellation-authorization";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import { createDropshipPlatformLogger } from "./dropship-platform-logger";
import type {
  DropshipMarketplaceOrderCancellationProvider,
  DropshipMarketplaceOrderCancellationReason,
  DropshipMarketplaceOrderCancellationRequest,
  DropshipMarketplaceOrderCancellationResult,
} from "./dropship-marketplace-order-cancellation-provider";

const DEFAULT_CANCELLATION_BATCH_LIMIT = 100;
export const NON_DROPSHIP_LINES_CANCELLATION_CODE = "DROPSHIP_ORDER_CANCELLATION_HAS_NON_DROPSHIP_LINES";

const processDropshipOrderCancellationsInputSchema = z.object({
  workerId: z.string().trim().min(1).max(255),
  limit: z.number().int().positive().max(500).optional(),
}).strict();

export interface DropshipOrderCancellationCandidate {
  intakeId: number;
  attemptCount: number;
  vendorId: number;
  storeConnectionId: number;
  platform: "ebay" | "shopify";
  externalOrderId: string;
  externalOrderNumber: string | null;
  sourceOrderId: string | null;
  orderedAt: string | null;
  rejectionReason: string | null;
  authorization: CancellationAuthorization | null;
  cancellationStatus:
    | "payment_hold_expired"
    | "order_intake_rejected"
    | "marketplace_cancellation_retrying"
    | "marketplace_cancellation_processing";
  /**
   * Whether every line of the marketplace order sold through one of the
   * store's dropship listings. Unknown ownership must stop dispatch.
   */
  onlyDropshipLines: boolean | null;
}

export interface DropshipOrderCancellationRepository {
  claimPendingCancellations(input: {
    now: Date;
    limit: number;
    workerId: string;
  }): Promise<DropshipOrderCancellationCandidate[]>;

  isDispatchAuthorized(candidate: DropshipOrderCancellationCandidate, now: Date): Promise<boolean>;

  /** Outcome writes return false if a newer attempt or another transition owns the intake. */
  recordMarketplaceCancellationSuccess(input: {
    candidate: DropshipOrderCancellationCandidate;
    workerId: string;
    now: Date;
    result: DropshipMarketplaceOrderCancellationResult;
  }): Promise<boolean>;

  recordMarketplaceCancellationFailure(input: {
    candidate: DropshipOrderCancellationCandidate;
    workerId: string;
    now: Date;
    errorCode: string;
    errorMessage: string;
    externalCancellationId?: string | null;
    retryable: boolean;
    httpStatus?: number;
  }): Promise<boolean>;
}

export interface DropshipOrderCancellationSweepResult {
  claimed: number;
  attempted: number;
  succeeded: number;
  retrying: number;
  failed: number;
}

export class DropshipOrderCancellationService {
  constructor(
    private readonly deps: {
      repository: DropshipOrderCancellationRepository;
      marketplaceCancellation: DropshipMarketplaceOrderCancellationProvider;
      clock: DropshipClock;
      logger: DropshipLogger;
    },
  ) {}

  async processPendingCancellations(input: unknown): Promise<DropshipOrderCancellationSweepResult> {
    const parsed = parseProcessCancellationsInput(input);
    const now = this.deps.clock.now();
    const candidates = await this.deps.repository.claimPendingCancellations({
      now,
      limit: parsed.limit ?? DEFAULT_CANCELLATION_BATCH_LIMIT,
      workerId: parsed.workerId,
    });
    const result: DropshipOrderCancellationSweepResult = {
      claimed: candidates.length,
      attempted: 0,
      succeeded: 0,
      retrying: 0,
      failed: 0,
    };

    for (const candidate of candidates) {
      result.attempted += 1;
      let receipt: string | null = null;
      let submitted = false;
      try {
        const request = buildCancellationRequest(candidate);
        const assertAuthorized = async (): Promise<void> => {
          if (!await this.deps.repository.isDispatchAuthorized(candidate, this.deps.clock.now())) {
            throw new DropshipError(CANCELLATION_AUTHORIZATION_REQUIRED,
              "Cancellation claim or authorization changed. Verify the marketplace before further action.",
              { intakeId: candidate.intakeId, retryable: false });
          }
        };
        // A batch may wait on earlier orders. Check both before loading credentials
        // and after any asynchronous token refresh, at the outbound write boundary.
        await assertAuthorized();
        submitted = true;
        const cancellation = await this.deps.marketplaceCancellation.cancelOrder(request, assertAuthorized);
        receipt = cancellation.externalCancellationId;
        if (cancellation.status !== "cancelled" && cancellation.status !== "already_cancelled") {
          throw new DropshipError(UNCONFIRMED_CANCELLATION, "The store has not confirmed cancellation. Verify the existing request before further action.");
        }
        const saved = await this.deps.repository.recordMarketplaceCancellationSuccess({
          candidate,
          workerId: parsed.workerId,
          now: this.deps.clock.now(),
          result: cancellation,
        });
        if (!saved) {
          this.reportLostClaim(candidate, parsed.workerId, receipt);
          result.failed += 1;
          continue;
        }
        result.succeeded += 1;
        this.deps.logger.info({
          code: "DROPSHIP_MARKETPLACE_ORDER_CANCELLATION_SUCCEEDED",
          message: "Dropship marketplace order cancellation succeeded.",
          context: {
            intakeId: candidate.intakeId,
            vendorId: candidate.vendorId,
            storeConnectionId: candidate.storeConnectionId,
            platform: candidate.platform,
            externalOrderId: candidate.externalOrderId,
            externalCancellationId: cancellation.externalCancellationId,
            status: cancellation.status,
            workerId: parsed.workerId,
          },
        });
      } catch (error) {
        const classified = classifyCancellationError(error, submitted);
        const httpStatus = error instanceof DropshipError && typeof error.context?.status === "number" ? error.context.status : undefined;
        const retryable = submitted && receipt === null && classified.retryable && canResubmitCancellationFailure(classified.code, httpStatus);
        const saved = await this.deps.repository.recordMarketplaceCancellationFailure({
          candidate,
          workerId: parsed.workerId,
          now: this.deps.clock.now(),
          errorCode: classified.code,
          errorMessage: classified.message,
          externalCancellationId: receipt,
          retryable,
          httpStatus,
        });
        if (!saved) {
          this.reportLostClaim(candidate, parsed.workerId, receipt);
          result.failed += 1;
          continue;
        }
        if (retryable) {
          result.retrying += 1;
        } else {
          result.failed += 1;
        }
        this.deps.logger.warn({
          code: "DROPSHIP_MARKETPLACE_ORDER_CANCELLATION_FAILED",
          message: "Dropship marketplace order cancellation failed.",
          context: {
            intakeId: candidate.intakeId,
            vendorId: candidate.vendorId,
            storeConnectionId: candidate.storeConnectionId,
            platform: candidate.platform,
            externalOrderId: candidate.externalOrderId,
            errorCode: classified.code,
            retryable,
            workerId: parsed.workerId,
          },
        });
      }
    }

    return result;
  }

  private reportLostClaim(candidate: DropshipOrderCancellationCandidate, workerId: string, receipt: string | null): void {
    this.deps.logger.error({
      code: "DROPSHIP_MARKETPLACE_CANCELLATION_CLAIM_LOST",
      message: "Cancellation attempt no longer owns the intake. Verify the marketplace before further action.",
      context: { intakeId: candidate.intakeId, storeConnectionId: candidate.storeConnectionId,
        attemptCount: candidate.attemptCount, workerId, externalCancellationId: receipt },
    });
  }
}

/**
 * A marketplace cancels a whole order. Echelon asks for that only when every
 * line of the order sold through one of the store's dropship listings: any
 * other line is the vendor's own sale, and cancelling it would cancel the
 * vendor's own business. Such an order is refused as a permanent failure, so
 * it is left for review and never sent to the marketplace.
 */
export function assertCancellationCoversOnlyDropshipLines(
  candidate: Pick<
    DropshipOrderCancellationCandidate,
    "intakeId" | "storeConnectionId" | "externalOrderId" | "onlyDropshipLines"
  >,
): void {
  if (candidate.onlyDropshipLines === true) return;
  throw new DropshipError(
    NON_DROPSHIP_LINES_CANCELLATION_CODE,
    "Exclusive dropship ownership could not be verified for every line. Review the order without cancelling it.",
    {
      intakeId: candidate.intakeId,
      storeConnectionId: candidate.storeConnectionId,
      externalOrderId: candidate.externalOrderId,
      retryable: false,
    },
  );
}

export function buildCancellationRequest(
  candidate: DropshipOrderCancellationCandidate,
): DropshipMarketplaceOrderCancellationRequest {
  assertCancellationCoversOnlyDropshipLines(candidate);
  if (candidate.cancellationStatus === "marketplace_cancellation_processing") {
    throw new DropshipError(UNCONFIRMED_CANCELLATION, "Previous worker stopped before recording an outcome. Verify the store before further action.");
  }
  const reason = cancellationReasonFromCandidate(candidate);
  return {
    intakeId: candidate.intakeId,
    vendorId: candidate.vendorId,
    storeConnectionId: candidate.storeConnectionId,
    platform: candidate.platform,
    externalOrderId: candidate.externalOrderId,
    externalOrderNumber: candidate.externalOrderNumber,
    sourceOrderId: candidate.sourceOrderId,
    orderedAt: candidate.orderedAt,
    reason,
    idempotencyKey: deriveOrderCancellationIdempotencyKey({ ...candidate, cancellationStatus: reason }),
  };
}

export function deriveOrderCancellationIdempotencyKey(
  candidate: Pick<DropshipOrderCancellationCandidate, "intakeId" | "externalOrderId" | "cancellationStatus">,
): string {
  const digest = createHash("sha256")
    .update(`${candidate.externalOrderId}:${candidate.cancellationStatus}`)
    .digest("hex")
    .slice(0, 32);
  return `order:${candidate.intakeId}:cancel:${digest}`;
}

export function makeDropshipOrderCancellationLogger(): DropshipLogger {
  return createDropshipPlatformLogger("dropship.order_cancellation");
}

export const systemDropshipOrderCancellationClock: DropshipClock = {
  now: () => new Date(),
};

function cancellationReasonFromCandidate(
  candidate: DropshipOrderCancellationCandidate,
): DropshipMarketplaceOrderCancellationReason {
  const proof = candidate.authorization;
  if (proof && (proof.reason === "payment_hold_expired" || proof.reason === "order_intake_rejected")
    && proof.rejectionReason === candidate.rejectionReason && candidate.rejectionReason?.trim()
    && (candidate.cancellationStatus === proof.reason || candidate.cancellationStatus === "marketplace_cancellation_retrying")) {
    return proof.reason;
  }
  throw new DropshipError(
    CANCELLATION_AUTHORIZATION_REQUIRED,
    "Cancellation authority is unverified. Review the order, payment, fulfillment and store history before further action.",
    { intakeId: candidate.intakeId, retryable: false },
  );
}

function parseProcessCancellationsInput(
  input: unknown,
): z.infer<typeof processDropshipOrderCancellationsInputSchema> {
  const result = processDropshipOrderCancellationsInputSchema.safeParse(input);
  if (!result.success) {
    throw new DropshipError(
      "DROPSHIP_ORDER_CANCELLATION_INVALID_INPUT",
      "Dropship order cancellation input failed validation.",
      {
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      },
    );
  }
  return result.data;
}

function classifyCancellationError(error: unknown, submitted: boolean): {
  code: string;
  message: string;
  retryable: boolean;
} {
  if (error instanceof DropshipError) {
    if (cancellationNeedsReview(error.code, error.context?.status)) {
      return {
        code: UNCONFIRMED_CANCELLATION,
        message: "Remote outcome unknown. Verify the original request with the marketplace before further action.",
        retryable: false,
      };
    }
    return {
      code: error.code,
      message: error.message,
      retryable: error.context?.retryable === true,
    };
  }
  return {
    code: submitted ? UNCONFIRMED_CANCELLATION : "DROPSHIP_MARKETPLACE_ORDER_CANCELLATION_UNEXPECTED_ERROR",
    message: submitted ? "Cancellation outcome unknown. Check the marketplace before further action." : "Cancellation could not be prepared.",
    retryable: false,
  };
}

