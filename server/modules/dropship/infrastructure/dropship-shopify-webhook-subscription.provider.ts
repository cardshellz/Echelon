import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { dropshipSandboxOrigin } from "../domain/dropship-sandbox";
import { authorizeShopifyTestStore } from "../domain/shopify-test-store";
import { resolveShopifyVendorOAuthConfig } from "../domain/shopify-oauth-config";
import { sandboxShopifyId } from "./dropship-shopify-admin";
import { normalizeShopifyShopDomain } from "../domain/store-connection";
import type { DropshipStoreConnectionPostConnectProvider } from "../application/dropship-store-connection-service";

type FetchLike = typeof fetch;

type ShopifyWebhookTopic = "APP_UNINSTALLED" | "ORDERS_CREATE" | "ORDERS_PAID";

interface ShopifyWebhookSubscriptionConfig {
  apiVersion: string;
  publicBaseUrl: string | null;
}

interface ShopifyWebhookSubscriptionDefinition {
  topic: ShopifyWebhookTopic;
  path: string;
}

interface ShopifyGraphqlResponse<TData> {
  data?: TData;
  errors?: Array<{
    message?: string;
    extensions?: Record<string, unknown>;
  }>;
}

interface ShopifyWebhookSubscriptionsData {
  webhookSubscriptions?: {
    nodes?: Array<{
      id?: string;
      topic?: string;
      uri?: string | null;
    }>;
    pageInfo?: {
      hasNextPage?: boolean;
      endCursor?: string | null;
    } | null;
  } | null;
}

interface ShopifyWebhookSubscriptionCreateData {
  webhookSubscriptionCreate?: {
    webhookSubscription?: {
      id?: string;
      topic?: string;
      uri?: string | null;
    } | null;
    userErrors?: ShopifyUserError[];
  } | null;
}

interface ShopifyUserError {
  field?: string[] | null;
  message?: string;
}

const DEFAULT_SHOPIFY_GRAPHQL_API_VERSION = "2026-04";
const SHOPIFY_MAX_ATTEMPTS = 3;
const SHOPIFY_WEBHOOK_SUBSCRIPTION_PAGE_SIZE = 100;
const SHOPIFY_WEBHOOK_SUBSCRIPTION_MAX_PAGES = 10;

const SHOPIFY_DROPSHIP_WEBHOOK_SUBSCRIPTIONS = [
  {
    topic: "APP_UNINSTALLED",
    path: "/api/dropship/webhooks/shopify/app/uninstalled",
  },
  {
    topic: "ORDERS_CREATE",
    path: "/api/dropship/webhooks/shopify/orders/create",
  },
  {
    topic: "ORDERS_PAID",
    path: "/api/dropship/webhooks/shopify/orders/paid",
  },
] as const satisfies readonly ShopifyWebhookSubscriptionDefinition[];

const sandboxSubscription = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/WebhookSubscription\/[1-9][0-9]*$/),
  topic: z.string(),
  uri: z.string(),
});
const sandboxPage = z.object({
  nodes: z.array(sandboxSubscription).max(SHOPIFY_WEBHOOK_SUBSCRIPTION_PAGE_SIZE),
  pageInfo: z.object({
    hasNextPage: z.boolean(),
    endCursor: z.string().regex(/^\S+$/).nullable(),
  }),
});
type Subscription = z.infer<typeof sandboxSubscription>;
type Destination = { topic: ShopifyWebhookTopic; uri: string };

function invalidSandboxSubscription(): never {
  throw new DropshipError("DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID",
    "Could not verify the isolated Shopify webhook subscriptions.", { retryable: false });
}

function validateSandboxPage(
  connection: unknown,
  expected: readonly Destination[],
  previous: readonly Subscription[],
  seenCursors: ReadonlySet<string>,
): void {
  const parsed = sandboxPage.safeParse(connection);
  if (!parsed.success) invalidSandboxSubscription();
  const { nodes, pageInfo: { hasNextPage, endCursor } } = parsed.data;
  if ((hasNextPage && !endCursor) || (nodes.length === 0 && (endCursor || previous.length > 0))) {
    invalidSandboxSubscription();
  }
  if (endCursor && seenCursors.has(endCursor)) invalidSandboxSubscription();
  const topics = new Set(previous.map(node => node.topic));
  const ids = new Set(previous.map(node => node.id));
  for (const node of nodes) {
    if (topics.has(node.topic) || ids.has(node.id)
        || !expected.some(destination => destination.topic === node.topic && destination.uri === node.uri)) {
      invalidSandboxSubscription();
    }
    topics.add(node.topic);
    ids.add(node.id);
  }
}

export class ShopifyDropshipWebhookSubscriptionProvider implements DropshipStoreConnectionPostConnectProvider {
  private readonly config: ShopifyWebhookSubscriptionConfig;
  private readonly fetchImpl: FetchLike;

  constructor(
    config: ShopifyWebhookSubscriptionConfig,
    fetchImpl: FetchLike = fetch,
  ) {
    this.config = {
      ...config,
      apiVersion: assertShopifyApiVersion(config.apiVersion),
    };
    this.fetchImpl = fetchImpl;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ShopifyDropshipWebhookSubscriptionProvider {
    return new ShopifyDropshipWebhookSubscriptionProvider({
      apiVersion: resolveShopifyApiVersion(env),
      publicBaseUrl: resolveShopifyWebhookBaseUrl(env),
    });
  }

  async afterStoreConnected(
    input: Parameters<DropshipStoreConnectionPostConnectProvider["afterStoreConnected"]>[0],
  ): Promise<void> {
    if (input.platform !== "shopify") {
      return;
    }
    if (!input.accessToken.trim()) {
      throw new DropshipError(
        "DROPSHIP_SHOPIFY_WEBHOOK_ACCESS_TOKEN_REQUIRED",
        "Shopify webhook subscription setup requires an access token.",
        { storeConnectionId: input.storeConnectionId, retryable: false },
      );
    }
    const shopDomain = normalizeShopifyShopDomain(input.shopDomain ?? "");
    sandboxShopifyId(shopDomain);
    const sandbox = dropshipSandboxOrigin();
    if (sandbox && this.config.publicBaseUrl !== sandbox) {
      throw new DropshipError("DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID",
        "The Shopify webhook must target the isolated application.", { retryable: false });
    }
    const testTarget = authorizeShopifyTestStore(input.vendorId, shopDomain);
    const publicBaseUrl = testTarget
      ? new URL(resolveShopifyVendorOAuthConfig(process.env).redirectUri).origin
      : assertPublicWebhookBaseUrl(this.config.publicBaseUrl);
    const expectedSubscriptions = SHOPIFY_DROPSHIP_WEBHOOK_SUBSCRIPTIONS.map((subscription) => ({
      topic: subscription.topic,
      uri: buildWebhookUri(publicBaseUrl, subscription.path),
    }));
    const lookup = {
      shopDomain,
      accessToken: input.accessToken,
      expected: expectedSubscriptions,
      sandbox: sandbox !== null || testTarget !== null,
    };
    const existingSubscriptions = await this.listExistingSubscriptions(lookup);
    const confirmed = [...existingSubscriptions];

    for (const subscription of expectedSubscriptions) {
      if (hasExistingSubscription(existingSubscriptions, subscription)) {
        continue;
      }
      const created = await this.createSubscription({
        shopDomain,
        accessToken: input.accessToken,
        topic: subscription.topic,
        uri: subscription.uri,
        sandbox: lookup.sandbox,
      });
      if (created) {
        if (confirmed.some(node => node.id === created.id)) invalidSandboxSubscription();
        confirmed.push(created);
      }
    }
    if (lookup.sandbox && existingSubscriptions.length !== expectedSubscriptions.length) {
      const observed = await this.listExistingSubscriptions(lookup);
      if (observed.length !== expectedSubscriptions.length
          || confirmed.some(node => !observed.some(item => item.topic === node.topic && item.id === node.id))) {
        invalidSandboxSubscription();
      }
    }
  }

  private async listExistingSubscriptions(input: {
    shopDomain: string;
    accessToken: string;
    expected: readonly Destination[];
    sandbox: boolean;
  }): Promise<Subscription[]> {
    const subscriptions: Subscription[] = [];
    const seenCursors = new Set<string>();
    let after: string | null = null;

    for (let page = 1; page <= SHOPIFY_WEBHOOK_SUBSCRIPTION_MAX_PAGES; page++) {
      const response: ShopifyGraphqlResponse<ShopifyWebhookSubscriptionsData> = await this.callGraphql<ShopifyWebhookSubscriptionsData>({
        shopDomain: input.shopDomain,
        accessToken: input.accessToken,
        policy: input.sandbox ? "sandbox-read" : "standard",
        payload: {
          query: WEBHOOK_SUBSCRIPTIONS_QUERY,
          variables: {
            first: SHOPIFY_WEBHOOK_SUBSCRIPTION_PAGE_SIZE,
            after,
            // Inspect all subscriptions visible to this grant. This cannot
            // attest to app-level registrations outside this query.
            topics: input.sandbox ? null : input.expected.map(subscription => subscription.topic),
          },
        },
      });
      const connection: ShopifyWebhookSubscriptionsData["webhookSubscriptions"] = response.data?.webhookSubscriptions;
      if (input.sandbox) validateSandboxPage(connection, input.expected, subscriptions, seenCursors);
      for (const node of connection?.nodes ?? []) {
        if (node.id && node.topic && node.uri) {
          subscriptions.push({
            id: node.id,
            topic: node.topic,
            uri: node.uri,
          });
        }
      }

      if (!connection?.pageInfo?.hasNextPage) {
        return subscriptions;
      }
      after = connection.pageInfo.endCursor ?? null;
      if (!after) {
        throw new DropshipError(
          "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_PAGINATION_INVALID",
          "Shopify webhook subscription pagination did not return the next cursor.",
          { shopDomain: input.shopDomain, retryable: true },
        );
      }
      if (input.sandbox) seenCursors.add(after);
    }

    throw new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_PAGE_LIMIT_EXCEEDED",
      "Shopify webhook subscription setup exceeded the pagination guard.",
      { shopDomain: input.shopDomain, retryable: true },
    );
  }

  private async createSubscription(input: {
    shopDomain: string;
    accessToken: string;
    topic: ShopifyWebhookTopic;
    uri: string;
    sandbox: boolean;
  }): Promise<Subscription | undefined> {
    const response = await this.callGraphql<ShopifyWebhookSubscriptionCreateData>({
      shopDomain: input.shopDomain,
      accessToken: input.accessToken,
      // A lost response may follow a successful write. A new setup attempt
      // must read the subscriptions again before creating anything.
      policy: input.sandbox ? "sandbox-create" : "standard",
      payload: {
        query: WEBHOOK_SUBSCRIPTION_CREATE_MUTATION,
        variables: {
          topic: input.topic,
          webhookSubscription: {
            uri: input.uri,
          },
        },
      },
    });
    const result = response.data?.webhookSubscriptionCreate;
    if (input.sandbox) {
      const created = sandboxSubscription.safeParse(result?.webhookSubscription);
      if (!Array.isArray(result?.userErrors) || result.userErrors.length !== 0 || !created.success
          || created.data.topic !== input.topic || created.data.uri !== input.uri) {
        invalidSandboxSubscription();
      }
      return created.data;
    }
    const userErrors = result?.userErrors ?? [];
    if (userErrors.length > 0) {
      throw new DropshipError(
        "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_REJECTED",
        "Shopify rejected the webhook subscription.",
        { topic: input.topic, uri: input.uri, userErrors, retryable: false },
      );
    }
    if (!result?.webhookSubscription?.id) {
      throw new DropshipError(
        "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_MISSING_ID",
        "Shopify webhook subscription setup did not return a subscription id.",
        { topic: input.topic, uri: input.uri, retryable: true },
      );
    }
    return undefined;
  }

  private async callGraphql<TData>(input: {
    shopDomain: string;
    accessToken: string;
    policy: "standard" | "sandbox-read" | "sandbox-create";
    payload: {
      query: string;
      variables: Record<string, unknown>;
    };
  }): Promise<ShopifyGraphqlResponse<TData>> {
    const maxAttempts = input.policy === "sandbox-create" ? 1 : SHOPIFY_MAX_ATTEMPTS;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(`https://${input.shopDomain}/admin/api/${this.config.apiVersion}/graphql.json`, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": input.accessToken,
          },
          body: JSON.stringify(input.payload),
        });
      } catch (error) {
        if (attempt < maxAttempts) {
          await delay(resolveRetryDelayMs(null, attempt));
          continue;
        }
        throw new DropshipError(
          "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_NETWORK_ERROR",
          "Shopify webhook subscription setup failed before receiving an HTTP response.",
          input.policy === "standard" ? { retryable: true, cause: formatUnknownError(error) } : { retryable: true },
        );
      }

      const text = await response.text();
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < maxAttempts) {
          await delay(resolveRetryDelayMs(response, attempt));
          continue;
        }
        throw new DropshipError(
          "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_HTTP_ERROR",
          `Shopify webhook subscription setup failed with HTTP ${response.status}.`,
          {
            retryable,
            status: response.status,
            ...(input.policy === "standard" ? { body: text.slice(0, 1000) } : {}),
          },
        );
      }

      const parsed = parseShopifyGraphqlResponse<TData>(text);
      if (input.policy !== "standard" && (!parsed?.data
          || (parsed.errors !== undefined && (!Array.isArray(parsed.errors) || parsed.errors.length > 0)))) {
        invalidSandboxSubscription();
      }
      if (parsed.errors?.length) {
        throw new DropshipError(
          "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_GRAPHQL_ERROR",
          "Shopify webhook subscription setup failed with GraphQL errors.",
          { retryable: false, errors: parsed.errors },
        );
      }
      return parsed;
    }

    throw new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_RETRY_EXHAUSTED",
      "Shopify webhook subscription setup retry attempts were exhausted.",
      { retryable: true },
    );
  }
}

export function resolveShopifyWebhookBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const sandbox = dropshipSandboxOrigin(env);
  if (sandbox) return sandbox;
  return [
    env.DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL,
    env.DROPSHIP_PUBLIC_BASE_URL,
    env.DROPSHIP_API_BASE_URL,
    env.APP_BASE_URL,
    env.PUBLIC_APP_URL,
  ].map((value) => value?.trim()).find((value): value is string => Boolean(value)) ?? null;
}

export function assertPublicWebhookBaseUrl(value: string | null): string {
  if (!value) {
    throw new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL_REQUIRED",
      "Shopify webhook subscription setup requires a public HTTPS base URL.",
      {
        env: [
          "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL",
          "DROPSHIP_PUBLIC_BASE_URL",
          "DROPSHIP_API_BASE_URL",
          "APP_BASE_URL",
          "PUBLIC_APP_URL",
        ],
        retryable: false,
      },
    );
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL_INVALID",
      "Shopify webhook subscription base URL must be a valid HTTPS URL.",
      { value, retryable: false },
    );
  }
  if (url.protocol !== "https:") {
    throw new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL_INVALID",
      "Shopify webhook subscription base URL must use HTTPS.",
      { value, retryable: false },
    );
  }
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.origin;
}

function resolveShopifyApiVersion(env: NodeJS.ProcessEnv): string {
  const configured = env.DROPSHIP_SHOPIFY_GRAPHQL_API_VERSION
    ?? env.SHOPIFY_API_VERSION
    ?? DEFAULT_SHOPIFY_GRAPHQL_API_VERSION;
  return assertShopifyApiVersion(configured);
}

function assertShopifyApiVersion(value: string): string {
  const configured = value.trim();
  if (!/^\d{4}-\d{2}$/.test(configured)) {
    throw new DropshipError("DROPSHIP_SHOPIFY_API_VERSION_INVALID", "Shopify API version is invalid.", {
      apiVersion: configured,
      retryable: false,
    });
  }
  return configured;
}

function buildWebhookUri(publicBaseUrl: string, path: string): string {
  return new URL(path, publicBaseUrl).toString();
}

function hasExistingSubscription(
  existingSubscriptions: Array<{ topic: string; uri: string }>,
  expectedSubscription: { topic: ShopifyWebhookTopic; uri: string },
): boolean {
  const expectedUri = normalizeWebhookUri(expectedSubscription.uri);
  return existingSubscriptions.some((subscription) => (
    subscription.topic === expectedSubscription.topic
      && normalizeWebhookUri(subscription.uri) === expectedUri
  ));
}

function normalizeWebhookUri(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    return url.toString();
  } catch {
    return value.trim();
  }
}

function parseShopifyGraphqlResponse<TData>(text: string): ShopifyGraphqlResponse<TData> {
  if (!text) return {};
  try {
    return JSON.parse(text) as ShopifyGraphqlResponse<TData>;
  } catch {
    throw new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_INVALID_RESPONSE",
      "Shopify webhook subscription setup returned invalid JSON.",
      { retryable: true },
    );
  }
}

function resolveRetryDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("Retry-After");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return seconds * 1000;
    }
  }
  return Math.min(1000 * Math.pow(2, attempt - 1), 10_000);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const WEBHOOK_SUBSCRIPTIONS_QUERY = `
query DropshipShopifyWebhookSubscriptions(
  $first: Int!
  $after: String
  $topics: [WebhookSubscriptionTopic!]
) {
  webhookSubscriptions(first: $first, after: $after, topics: $topics) {
    nodes {
      id
      topic
      uri
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;

const WEBHOOK_SUBSCRIPTION_CREATE_MUTATION = `
mutation DropshipShopifyWebhookSubscriptionCreate(
  $topic: WebhookSubscriptionTopic!
  $webhookSubscription: WebhookSubscriptionInput!
) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
    webhookSubscription {
      id
      topic
      uri
    }
    userErrors {
      field
      message
    }
  }
}
`;
