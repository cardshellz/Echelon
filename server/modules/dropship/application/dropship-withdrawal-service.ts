import { z } from "zod";
import type { DropshipClock, DropshipLogger, DropshipNotificationSender } from "./dropship-ports";
import type { WithdrawalProvider, WithdrawalResult, WithdrawalTarget } from "./dropship-withdrawal-provider";
import { DROPSHIP_NOTIFICATION_EVENTS } from "./dropship-notification-events";

export interface WithdrawalClaim {
  readonly id: number;
  readonly version: number;
  readonly vendorId: number;
  readonly storeId: number;
  readonly startedAt: Date;
  readonly attempts: number;
  readonly action:
    | { kind: "notify"; count: number; scope: "selection" | "disconnect" }
    | { kind: "completed"; current: boolean }
    | { kind: "item"; target: WithdrawalTarget }
    | { kind: "ebayPoll"; cutoffMs: number; targets: readonly WithdrawalTarget[] }
    | { kind: "orders"; targets: readonly WithdrawalTarget[] }
    | { kind: "local"; listingId: number | null; result: WithdrawalResult };
}

export interface WithdrawalRepository {
  claim(now: Date): Promise<WithdrawalClaim | null>;
  authorizeSend(claim: WithdrawalClaim, now: Date): Promise<boolean>;
  settle(claim: WithdrawalClaim, result: WithdrawalResult, now: Date, due: Date): Promise<void>;
  notified(claim: WithdrawalClaim, now: Date): Promise<void>;
}

const outcome = z
  .object({
    kind: z.enum(["confirmed", "retry", "review"]),
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/),
  })
  .strict();
const MAX_CHECKS = 8;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 15 * 60_000;
const review = (code: string): WithdrawalResult => ({ kind: "review", code });

export class DropshipWithdrawalService {
  constructor(
    private readonly deps: {
      repo: WithdrawalRepository;
      providers: Record<WithdrawalTarget["platform"], WithdrawalProvider>;
      clock: DropshipClock;
      logger: DropshipLogger;
      notifications: DropshipNotificationSender;
    },
  ) {}

  // Claim one operation per scheduler tick. A persisted lease allows another process to recover a crash.
  async tick(): Promise<void> {
    const { repo, clock, logger } = this.deps;
    const claim = await repo.claim(clock.now());
    if (!claim) return;
    const context = {
      requestId: claim.id,
      storeConnectionId: claim.storeId,
      vendorId: claim.vendorId,
      version: claim.version,
    };
    if (claim.action.kind === "completed") {
      // A reconnect can supersede the notice before the next scheduler tick.
      if (claim.action.current)
        await this.deps.notifications.send({
          vendorId: claim.vendorId,
          eventType: DROPSHIP_NOTIFICATION_EVENTS.STORE_DISCONNECTED,
          channels: ["in_app", "email"],
          critical: true,
          title: "Store disconnected",
          message:
            "Your managed listings were confirmed off sale and the final order checks passed. New orders and listing updates are paused. Go to Settings to reconnect.",
          payload: context,
          idempotencyKey: "withdrawal-complete:" + claim.id,
        });
      await repo.notified(claim, clock.now());
      return;
    }
    if (claim.action.kind === "notify") {
      const selection = claim.action.scope === "selection";
      await this.deps.notifications.send({
        vendorId: claim.vendorId,
        eventType: DROPSHIP_NOTIFICATION_EVENTS.LISTING_END_FAILED,
        channels: ["in_app", "email"],
        critical: true,
        title: selection ? "Check your Shopify listing removal" : "Check your store before you stop selling",
        message: selection
          ? "We could not confirm that every selected listing is off sale. Check Shopify and recheck the removal in .ops Settings. Your store stays connected."
          : "We could not confirm all listing removals or final orders. Check your marketplace and review the store in .ops Settings. Existing orders still need attention.",
        payload: { ...context, unresolved: claim.action.count },
        idempotencyKey: "withdrawal-review:" + claim.id,
      });
      await repo.notified(claim, clock.now());
      return;
    }
    let result: WithdrawalResult;
    try {
      const checked = outcome.safeParse(await this.execute(claim));
      result = checked.success ? checked.data : review("INVALID_PROVIDER_OUTCOME");
    } catch {
      // A committed authorization survives even if the transport or database loses the response.
      logger.error({ code: "WITHDRAWAL_ATTEMPT_FAILED", message: "Listing verification interrupted.", context });
      result = { kind: "retry", code: "ATTEMPT_INTERRUPTED" };
    }
    if (result.kind === "retry" && claim.attempts + 1 >= MAX_CHECKS)
      result = review("CHECK_LIMIT_" + result.code.slice(0, 84));
    if (result.kind === "review") {
      logger.error({
        code: "STORE_WITHDRAWAL_REVIEW",
        message: "Listing removal needs review.",
        context: { ...context, reason: result.code },
      });
    }
    const now = clock.now();
    const delay =
      result.kind === "retry"
        ? Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(claim.attempts, MAX_CHECKS))
        : 0;
    await repo.settle(claim, result, now, new Date(now.getTime() + delay));
  }

  private async execute(claim: WithdrawalClaim): Promise<WithdrawalResult> {
    const { action } = claim;
    if (action.kind === "local") return action.result;
    if (action.kind === "ebayPoll") return { kind: "confirmed", code: "FINAL_POLL_RECORDED" };
    if (action.kind === "orders") {
      const [target] = action.targets;
      const provider = target && this.deps.providers[target.platform];
      if (!provider?.checkOrders) return review("ORDER_CHECK_UNAVAILABLE");
      return provider.checkOrders(target, claim.startedAt, action.targets);
    }
    if (action.kind !== "item") return review("UNEXPECTED_WITHDRAWAL_ACTION");
    const target = action.target;
    return this.deps.providers[target.platform].withdraw(
      target,
      async () => !target.verifyOnly && this.deps.repo.authorizeSend(claim, this.deps.clock.now()),
    );
  }
}
