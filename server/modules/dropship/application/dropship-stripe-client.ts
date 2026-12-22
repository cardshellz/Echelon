import Stripe from "stripe";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";
import { DropshipError } from "../domain/errors";

const STRIPE_API_VERSION = "2024-12-18.acacia";

interface StripeConfiguration {
  readonly stripeClient?: Stripe;
  readonly secretKey?: string;
  readonly webhookSecret?: string;
}

interface SandboxClient {
  readonly stripe: Stripe;
  readonly key: string;
  readonly accountId: string;
  verification?: Promise<void>;
}

function createClient(key: string): Stripe {
  return new Stripe(key, {
    apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion,
    typescript: true,
    timeout: 15_000,
  });
}

function sandboxError(message: string): DropshipError {
  return new DropshipError("DROPSHIP_STRIPE_SANDBOX_INVALID", message, { retryable: false });
}

async function verifyAccount(client: SandboxClient): Promise<void> {
  let account: Stripe.Account;
  try {
    account = await client.stripe.accounts.retrieve();
  } catch {
    // The SDK can include key fragments in its error message.
    throw new DropshipError("DROPSHIP_STRIPE_SANDBOX_UNVERIFIED",
      "Could not verify the configured Stripe sandbox account.", { retryable: true });
  }
  if (account.id !== client.accountId) {
    throw sandboxError("The Stripe key belongs to a different sandbox account.");
  }
}

/** Keep the unguarded and sandbox clients separate even if configuration changes. */
export class DropshipStripeClient {
  private standard?: Stripe;
  private sandbox?: SandboxClient;

  constructor(
    private readonly config: StripeConfiguration,
    private readonly purpose: "funding" | "subscription billing",
  ) {}

  private resolve(): { stripe: Stripe; sandbox?: SandboxClient; webhookSecret?: string } {
    const key = this.config.secretKey ?? process.env.STRIPE_SECRET_KEY;
    const dedicated = this.config.webhookSecret
      ?? process.env.DROPSHIP_STRIPE_WEBHOOK_SECRET
      ?? process.env.STRIPE_DROPSHIP_WEBHOOK_SECRET;
    if (!requireDropshipSandbox()) {
      this.standard ??= this.config.stripeClient;
      if (!this.standard) {
        if (!key) {
          throw new DropshipError("DROPSHIP_STRIPE_SECRET_NOT_CONFIGURED",
            `Stripe ${this.purpose} is not configured.`, { env: "STRIPE_SECRET_KEY" });
        }
        this.standard = createClient(key);
      }
      return {
        stripe: this.standard,
        webhookSecret: dedicated ?? (process.env.NODE_ENV === "production" ? undefined : process.env.STRIPE_WEBHOOK_SECRET),
      };
    }

    // An injected SDK could use different credentials than the ones we validated.
    if (this.config.stripeClient || !key || !/^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
      throw sandboxError("Stripe sandbox mode requires a test key and a locally constructed client.");
    }
    const accountId = process.env.DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID;
    if (!accountId || !/^acct_[A-Za-z0-9]+$/.test(accountId)) {
      throw sandboxError("Set DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID to the expected Stripe account.");
    }
    if (!dedicated || !/^whsec_[A-Za-z0-9]+$/.test(dedicated)) {
      throw sandboxError("A dedicated Dropship Stripe webhook secret is required in sandbox mode.");
    }
    if (this.sandbox?.key !== key || this.sandbox.accountId !== accountId) {
      this.sandbox = { stripe: createClient(key), key, accountId };
    }
    return { stripe: this.sandbox.stripe, sandbox: this.sandbox, webhookSecret: dedicated };
  }

  private async verify(sandbox?: SandboxClient): Promise<void> {
    if (!sandbox) return;
    // Concurrent requests share one check. A failed lookup must never unlock a dispatch.
    sandbox.verification ??= verifyAccount(sandbox).catch((error: unknown) => {
      sandbox.verification = undefined;
      throw error;
    });
    await sandbox.verification;
  }

  async get(): Promise<Stripe> {
    const { stripe, sandbox } = this.resolve();
    await this.verify(sandbox);
    return stripe;
  }

  async parseWebhook(input: { rawBody: Buffer; signature: string }): Promise<Stripe.Event> {
    const { stripe, sandbox, webhookSecret } = this.resolve();
    if (!webhookSecret) {
      throw new DropshipError("DROPSHIP_STRIPE_WEBHOOK_SECRET_NOT_CONFIGURED",
        "Stripe webhook secret is not configured.",
        this.purpose === "funding" ? { env: "DROPSHIP_STRIPE_WEBHOOK_SECRET" } : undefined);
    }
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(input.rawBody, input.signature, webhookSecret);
    } catch (error) {
      if (!sandbox && this.purpose === "subscription billing") throw error;
      throw new DropshipError("DROPSHIP_STRIPE_WEBHOOK_SIGNATURE_INVALID",
        "Stripe webhook signature verification failed.",
        { provider: "stripe", detail: !sandbox && error instanceof Error ? error.message : "unknown" });
    }
    // Platform events can omit account. Verify their endpoint signature and the
    // configured account before doing any SDK hydration or returning to the inbox.
    if (sandbox) {
      const resource = event.data?.object;
      // Some Stripe resources have no mode flag. When supplied it must agree
      // with the signed envelope before any provider read or inbox claim.
      if (event.livemode !== false || (event.account !== undefined && event.account !== sandbox.accountId)
        || !resource || typeof resource !== "object" || Array.isArray(resource)
        || ("livemode" in resource && resource.livemode !== false)) {
        throw sandboxError("Stripe webhook does not match the configured sandbox.");
      }
    }
    await this.verify(sandbox);
    return event;
  }
}
