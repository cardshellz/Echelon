import { DropshipError } from "../domain/errors";
import type {
  DropshipMarketplaceOrderCancellationProvider,
  DropshipMarketplaceOrderCancellationRequest,
  DropshipMarketplaceOrderCancellationResult,
} from "../application/dropship-marketplace-order-cancellation-provider";
import type {
  DropshipMarketplaceCredentialRepository,
  DropshipMarketplaceStoreCredentials,
} from "./dropship-marketplace-credentials";
import {
  isEbayResourceAuthFailureStatus,
  recordEbayAccessTokenRejection,
} from "./dropship-ebay-auth-failure";
import { DropshipEbayTokenOwner, resolveDropshipEbayProviderEnvironment } from "./dropship-ebay-token-owner";
import { buildEbayPostOrderAuthorization } from "./dropship-ebay-post-order-auth";

type FetchLike = typeof fetch;
type EbayEnvironment = "sandbox" | "production";

interface Clock {
  now(): Date;
}

interface EbayCancellationConfig {
  environment: EbayEnvironment;
  cancelReason: string;
  buyerPaid: boolean | null;
}

interface EbayCancellationResponse {
  cancelId?: string;
  cancellationId?: string;
}

const EBAY_BASE_URLS: Record<EbayEnvironment, string> = {
  sandbox: "https://api.sandbox.ebay.com",
  production: "https://api.ebay.com",
};
export const DEFAULT_EBAY_ORDER_CANCEL_REASON = "OUT_OF_STOCK_OR_CANNOT_FULFILL";
export const EBAY_ORDER_CANCELLATION_TIMEOUT_MS = 15_000;

export class EbayDropshipOrderCancellationProvider implements DropshipMarketplaceOrderCancellationProvider {
  private readonly tokenOwner: DropshipEbayTokenOwner;

  constructor(
    private readonly credentials: DropshipMarketplaceCredentialRepository,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly clock: Clock = { now: () => new Date() },
  ) {
    this.tokenOwner = new DropshipEbayTokenOwner({
      credentials,
      fetchFn: fetchImpl,
      clock,
    });
  }

  async cancelOrder(
    input: DropshipMarketplaceOrderCancellationRequest,
    assertAuthorized: () => Promise<void>,
  ): Promise<DropshipMarketplaceOrderCancellationResult> {
    const credential = await this.tokenOwner.loadFreshForStoreConnection({
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
      operation: "order_cancellation",
    });
    const config = {
      ...parseEbayCancellationConfig(credential.config),
      environment: resolveDropshipEbayProviderEnvironment(credential),
    };

    const body = buildEbayCancellationPayload(input, config);
    await assertAuthorized();
    const cancellation = await this.requestEbay<EbayCancellationResponse>({
      credential,
      config,
      method: "POST",
      path: "/post-order/v2/cancellation",
      body,
    });
    const id = cancellation?.cancelId ?? cancellation?.cancellationId;
    const externalCancellationId = typeof id === "string" && id.trim().length > 0 ? id : null;
    return {
      // A cancellation request ID is a receipt, not the resulting marketplace order state.
      status: "unconfirmed",
      externalCancellationId,
      rawResult: {
        provider: "ebay",
        environment: config.environment,
        externalCancellationId,
      },
    };
  }

  private async requestEbay<T>(input: {
    credential: DropshipMarketplaceStoreCredentials;
    config: EbayCancellationConfig;
    method: "POST";
    path: string;
    body: unknown;
  }): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${EBAY_BASE_URLS[input.config.environment]}${input.path}`, {
        method: input.method,
        headers: {
          Authorization: buildEbayPostOrderAuthorization(input.credential.accessToken),
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Language": "en-US",
        },
        body: JSON.stringify(input.body),
        signal: AbortSignal.timeout(EBAY_ORDER_CANCELLATION_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      throw new DropshipError(
        "DROPSHIP_EBAY_ORDER_CANCELLATION_NETWORK_ERROR",
        error instanceof Error ? error.message : "eBay order cancellation request failed.",
        { retryable: true },
      );
    }
    const text = await response.text();
    if (!response.ok) {
      const accessTokenRejected = isEbayResourceAuthFailureStatus(response.status);
      if (accessTokenRejected) {
        await recordEbayAccessTokenRejection({
          credentials: this.credentials,
          credential: input.credential,
          status: response.status,
          failureCode: "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR",
          message: `eBay order cancellation failed with HTTP ${response.status}.`,
          now: this.clock.now(),
        });
      }
      throw new DropshipError(
        "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR",
        `eBay order cancellation failed with HTTP ${response.status}.`,
        {
          retryable: accessTokenRejected || response.status === 429 || response.status >= 500,
          status: response.status,
          body: text.slice(0, 1000),
        },
      );
    }
    return parseEbayJson<T>({
      text,
      code: "DROPSHIP_EBAY_ORDER_CANCELLATION_INVALID_RESPONSE",
      message: "eBay order cancellation returned invalid JSON.",
    });
  }

}

function parseEbayCancellationConfig(config: Record<string, unknown>): Omit<EbayCancellationConfig, "environment"> {
  const cancellation = recordFromConfig(config, "cancellation");
  return {
    cancelReason: resolveCancelReason(cancellation),
    buyerPaid: optionalConfigBoolean(cancellation, "buyerPaid"),
  };
}

function buildEbayCancellationPayload(
  input: DropshipMarketplaceOrderCancellationRequest,
  config: EbayCancellationConfig,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    legacyOrderId: input.sourceOrderId ?? input.externalOrderId,
    cancelReason: config.cancelReason,
  };
  if (config.buyerPaid !== null) {
    payload.buyerPaid = config.buyerPaid;
    if (config.buyerPaid) {
      if (!input.orderedAt) {
        throw new DropshipError(
          "DROPSHIP_EBAY_ORDER_CANCELLATION_PAID_DATE_REQUIRED",
          "eBay paid order cancellation requires an orderedAt timestamp.",
          { intakeId: input.intakeId, retryable: false },
        );
      }
      payload.buyerPaidDate = input.orderedAt;
    }
  }
  return payload;
}

function resolveCancelReason(config: Record<string, unknown>): string {
  const value = config.cancelReason;
  if (value === undefined || value === null) {
    const envDefault = process.env.DROPSHIP_EBAY_DEFAULT_CANCEL_REASON?.trim();
    return envDefault && envDefault.length > 0 ? envDefault : DEFAULT_EBAY_ORDER_CANCEL_REASON;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new DropshipError(
      "DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED",
      "eBay order cancellation configuration is incomplete.",
      { missingKey: "cancellation.cancelReason", retryable: false },
    );
  }
  return value.trim();
}

function optionalConfigBoolean(config: Record<string, unknown>, key: string): boolean | null {
  const value = config[key];
  return typeof value === "boolean" ? value : null;
}

function recordFromConfig(config: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = config[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseEbayJson<T>(input: {
  text: string;
  code: string;
  message: string;
}): T {
  if (!input.text) return {} as T;
  try {
    return JSON.parse(input.text) as T;
  } catch {
    throw new DropshipError(input.code, input.message, { retryable: true });
  }
}
