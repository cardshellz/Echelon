import { z } from "zod";
import { pool } from "../../../db";
import {
  createDropshipEbayQuantityRequestAdmission,
  quantityProviderResponseRecovery,
} from "../../inventory-planning/quantity-publication.api";
import {
  EbayMarketplaceRegistrationObserver,
  FetchEbayRegistrationReadTransport,
  ebayProviderAccountNamespace,
  type EbayRegistrationCredentialProvider,
  type EbayRegistrationReadTransport,
} from "../../marketplace-listings/ebay-registration.api";
import type {
  DropshipListingEndProvider, ListingEndCredential, ListingEndWithdrawResult,
} from "../application/dropship-listing-end-service";
import { systemDropshipListingPreviewClock } from "../application/dropship-listing-preview-service";
import type { WithdrawalProvider, WithdrawalResult, WithdrawalTarget } from "../application/dropship-withdrawal-provider";
import { DropshipError } from "../domain/errors";
import { listingEndQuantityScope, parseListingEndResolvedIdentity, type ListingEndResolvedIdentity } from "../domain/listing-end-claims";
import {
  admissionSentNothing, classifyAdmissionRefusal, classifyCredentialError, classifyInspectionThrow,
  classifyWithdrawNotSent, LISTING_END_CODES as codes, listingEndClassOf, listingEndErrorFacts, type ListingEndFailure,
} from "../domain/listing-end-errors";
import { resolveListingEndObservation, type ListingEndObservation } from "../domain/listing-end-observation";
import {
  DropshipEbayListingEndAdapter, type DropshipEbayListingEndAdapterDependencies,
} from "./dropship-ebay-listing-end.adapter";
import { RefreshingDropshipEbayRegistrationCredentialProvider } from "./dropship-ebay-registration-credentials";
import { PgDropshipListingEndRepository } from "./dropship-listing-end.repository";
import { createDropshipMarketplaceCredentialRepositoryFromEnv } from "./dropship-marketplace-credentials";
import { createDropshipMarketplaceRegistrationOwnerAdaptersFromEnv } from "./dropship-marketplace-registration.factory";

interface Dependencies extends Omit<DropshipEbayListingEndAdapterDependencies, "inspector"> {
  repository: Pick<PgDropshipListingEndRepository, "withRemoteMemberLock" | "readSharedWith">;
  recovery: Pick<typeof quantityProviderResponseRecovery, "reconcile" | "hasOutstanding">;
  registration: EbayRegistrationCredentialProvider;
  transport: EbayRegistrationReadTransport;
  now: () => Date;
  dryRun: boolean;
}

const id = z.number().int().positive().max(2_147_483_647);
const exact = (max: number) => z.string().min(1).max(max).refine(value => value.trim() === value);
// A missing marketplace or recovery flag must never silently default to a writable target.
const targetSchema = z.object({
  vendorId: id, storeConnectionId: id, listingId: id, productId: id, productVariantId: id,
  platform: z.literal("ebay"), accountId: exact(240), environment: z.enum(["production", "sandbox"]),
  marketplaceId: z.string().max(100).regex(/^[A-Za-z0-9_-]+$/), sku: exact(100),
  externalListingId: exact(255), externalOfferId: exact(255), verifyOnly: z.boolean(),
});

function failure({ code }: ListingEndFailure): WithdrawalResult {
  const kind = listingEndClassOf(code);
  return { kind: kind === "transient" || kind === "deferral" ? "retry" : "review", code };
}

export class EbayWithdrawalProvider implements WithdrawalProvider {
  constructor(private readonly deps: Dependencies) {}

  async withdraw(input: WithdrawalTarget, authorizeSend: () => Promise<boolean>): Promise<WithdrawalResult> {
    if (this.deps.dryRun) return { kind: "review", code: "EBAY_WITHDRAWAL_DRY_RUN" };
    const parsed = targetSchema.safeParse(input);
    if (!parsed.success) return failure({ code: codes.identityMissing });
    const target = parsed.data;
    const identity = parseListingEndResolvedIdentity({
      destinationKind: "dropship_store_connection", connectionId: target.storeConnectionId, channelId: null,
      vendorId: target.vendorId, provider: target.platform, accountId: target.accountId, environment: target.environment,
      market: target.marketplaceId, productId: target.productId, productVariantId: target.productVariantId,
      externalSku: target.sku, externalProductId: target.externalListingId, externalVariantId: target.externalOfferId,
      externalInventoryItemId: null, identityConflict: false,
    });
    // Hold retirement's remote-member lock through both observations. The orchestrator records the
    // returned code and owns crash recovery if a database error escapes after authorization.
    const locked = await this.deps.repository.withRemoteMemberLock(identity, () =>
      this.withdrawLocked(identity, target, authorizeSend));
    return locked.acquired ? locked.value : failure({ code: codes.remoteBusy });
  }

  private async withdrawLocked(identity: ListingEndResolvedIdentity, target: z.infer<typeof targetSchema>,
    authorizeSend: () => Promise<boolean>): Promise<WithdrawalResult> {
    const provider = this.createAdapter(identity);
    let credential: ListingEndCredential;
    try {
      credential = await provider.loadCredential({ vendorId: identity.vendorId, storeConnectionId: identity.connectionId });
    } catch (error) {
      return failure(classifyCredentialError(listingEndErrorFacts(error)));
    }
    if (!(credential.externalAccountVerifiedAt instanceof Date) || !Number.isFinite(credential.externalAccountVerifiedAt.getTime())) {
      return { kind: "review", code: codes.storeAccountUnverified };
    }
    if (credential.externalAccountId !== identity.accountId || credential.environment !== identity.environment) {
      return failure({ code: codes.accountChanged });
    }
    const before = await observe(provider, identity);
    if (before.kind === "failure") return failure(before.failure);
    const blocked = await this.reconcile(provider, identity);
    if (blocked) return blocked;
    if (await this.deps.repository.readSharedWith({ row: { listingId: target.listingId }, identity }) !== null) {
      return failure({ code: codes.sharedListing });
    }
    if (before.kind === "unpublished") return { kind: "confirmed", code: "EBAY_ALREADY_UNPUBLISHED" };
    if (target.verifyOnly) return failure({ code: codes.readbackPending });
    if ((await authorizeSend()) !== true) return { kind: "review", code: "EBAY_WITHDRAWAL_CLAIM_CHANGED" };

    let result: ListingEndWithdrawResult;
    try {
      result = await provider.withdraw({ credential, storeConnectionId: identity.connectionId, offerId: identity.externalVariantId });
    } catch {
      result = { outcome: "uncertain", status: null, detail: {} };
    }
    if (result.outcome === "not_sent") {
      return { kind: "review", code: classifyWithdrawNotSent(result).code };
    }
    if (result.outcome === "admission" && admissionSentNothing(result.code)) {
      return { kind: "review", code: classifyAdmissionRefusal(result).code };
    }

    const after = await observe(provider, identity);
    if (result.outcome !== "ok" && result.outcome !== "rejected") {
      // As in DropshipListingEndService.failUncertain, readback cannot settle an uncertain inventory attempt.
      await this.reconcile(provider, identity);
      return failure({ code: codes.withdrawUncertain });
    }
    if (after.kind === "failure") return failure(after.failure);
    if (after.kind === "unpublished") return { kind: "confirmed", code: "EBAY_UNPUBLISHED" };
    return failure({ code: result.outcome === "ok" ? codes.readbackPending : codes.rejected });
  }

  private async reconcile(provider: DropshipListingEndProvider, identity: ListingEndResolvedIdentity): Promise<WithdrawalResult | null> {
    const scope = listingEndQuantityScope(identity);
    const recovered = await provider.reconcile(scope);
    if (recovered.busy) return failure({ code: codes.quantityBusy });
    // Reconcile is bounded and skips locked attempts. An empty batch alone cannot clear a resumed send.
    if (recovered.unresolved.length > 0 || await this.deps.recovery.hasOutstanding([scope])) {
      return failure({ code: codes.priorQuantityUnresolved });
    }
    return null;
  }

  private createAdapter(identity: ListingEndResolvedIdentity): DropshipListingEndProvider {
    // Never let a second credential lookup verify a different token from the one that will write.
    // The token lives only for this locked call, never in the target, result or audit.
    let token: string | undefined;
    const inspector = new EbayMarketplaceRegistrationObserver({
      loadFreshCredential: async owner => {
        const current = await this.deps.registration.loadFreshCredential(owner);
        if (!token || current.accessToken !== token || current.environment !== identity.environment) {
          throw new DropshipError("DROPSHIP_CREDENTIAL_CHANGED", "The eBay credential changed during withdrawal.");
        }
        return current;
      },
    }, this.deps.transport, { now: this.deps.now });
    return new DropshipEbayListingEndAdapter({
      credentialRepository: this.deps.credentialRepository, inspector, recovery: this.deps.recovery,
      credentials: {
        loadFreshForStoreConnection: async input => {
          const current = await this.deps.credentials.loadFreshForStoreConnection(input);
          if (current.status !== "connected" || current.externalAccountIdentityScheme !== "provider_user_id") {
            throw new DropshipError("DROPSHIP_EBAY_WITHDRAWAL_UNVERIFIED", "A connected, verified eBay account is required.",
              { retryable: false });
          }
          token = current.accessToken;
          return current;
        },
      },
      createClient: this.deps.createClient,
      createAdmission: input => {
        const admission = this.deps.createAdmission(input);
        // The shared client re-reads the offer's SKU immediately before admission. Fail closed if
        // it moved after inspection or the operation is anything except a single-SKU reduction.
        const refuse = (): never => {
          throw new DropshipError("EBAY_REGISTRATION_OFFER_SKU_MISMATCH", "Only the inspected eBay SKU may be withdrawn.");
        };
        return {
          item: refuse, group: refuse,
          reducing: (sku, work, members) => sku === identity.externalSku && members === undefined
            ? admission.reducing(sku, work) : refuse(),
        };
      },
    });
  }
}

async function observe(provider: DropshipListingEndProvider, identity: ListingEndResolvedIdentity): Promise<ListingEndObservation> {
  try {
    const inspection = await provider.inspect({ storeConnectionId: identity.connectionId, productId: identity.productId,
      productVariantId: identity.productVariantId, marketplaceId: identity.market, sku: identity.externalSku });
    if (inspection.providerAccount.accountNamespace !== ebayProviderAccountNamespace(identity.environment)) {
      return { kind: "failure", failure: { code: codes.accountChanged } };
    }
    const observed = resolveListingEndObservation(identity, inspection);
    if (observed.kind === "failure") return observed;
    const offer = inspection.skus[0]?.offers[0];
    if (inspection.skus.length !== 1 || offer?.sku !== identity.externalSku
        || (offer.listingId !== null && offer.listingId !== identity.externalProductId)) {
      return { kind: "failure", failure: { code: codes.identityMismatch } };
    }
    if (observed.kind === "unpublished") {
      const target = inspection.unpublishedTarget;
      if (inspection.publicationIssue || !target || target.groupKey !== null
          || target.skus.length !== 1 || target.skus[0] !== identity.externalSku) {
        return { kind: "failure", failure: { code: codes.readFailed } };
      }
    }
    return observed;
  } catch (error) {
    return { kind: "failure", failure: classifyInspectionThrow(listingEndErrorFacts(error)) };
  }
}

export function createEbayWithdrawalProvider(): WithdrawalProvider {
  const credentialRepository = createDropshipMarketplaceCredentialRepositoryFromEnv();
  return new EbayWithdrawalProvider({
    repository: new PgDropshipListingEndRepository(pool),
    credentials: RefreshingDropshipEbayRegistrationCredentialProvider.fromEnv(credentialRepository),
    credentialRepository, registration: createDropshipMarketplaceRegistrationOwnerAdaptersFromEnv().credentials,
    transport: new FetchEbayRegistrationReadTransport(), recovery: quantityProviderResponseRecovery,
    createAdmission: createDropshipEbayQuantityRequestAdmission, now: systemDropshipListingPreviewClock.now,
    dryRun: process.env.DRY_RUN === "true",
  });
}
