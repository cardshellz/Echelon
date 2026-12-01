import { z } from "zod";

const EBAY_STORES_BASE_URLS = {
  sandbox: "https://api.sandbox.ebay.com",
  production: "https://api.ebay.com",
} as const;

const MAX_STORE_CATEGORY_NODES = 2_000;
const MAX_STORE_CATEGORY_DEPTH = 10;
const STORE_API_TIMEOUT_MS = 15_000;
const TASK_POLL_ATTEMPTS = 10;
const TASK_POLL_INTERVAL_MS = 300;

export interface EbayChannelStoreCategoryItem {
  id: string;
  name: string;
  parentId?: string;
}

export interface SyncEbayChannelStoreCategoriesResult {
  success: true;
  taskId: string | null;
  message: string;
  categoriesRequested: string[];
  categoriesCreated: string[];
  categoriesSkippedExisting: string[];
}

export class EbayStoreCategoriesApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly providerStatus?: number,
  ) {
    super(message);
    this.name = "EbayStoreCategoriesApiError";
  }
}

const ebayErrorBodySchema = z
  .object({
    errors: z
      .array(
        z
          .object({
            errorId: z.number().int().optional(),
            message: z.string().optional(),
            longMessage: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

function extractEbayRestErrorMessage(rawText: string, fallback: string): string {
  try {
    const parsed = ebayErrorBodySchema.safeParse(JSON.parse(rawText));
    if (parsed.success && parsed.data.errors && parsed.data.errors.length > 0) {
      const first = parsed.data.errors[0];
      const msg = (first.longMessage || first.message || "").trim();
      if (msg) return msg;
    }
  } catch {
    // Ignore non-JSON error payloads
  }
  return fallback;
}

export function flattenEbayStoreCategoriesPayload(
  rawPayload: unknown,
): EbayChannelStoreCategoryItem[] {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    throw new EbayStoreCategoriesApiError(
      "eBay Stores API returned an invalid response object.",
      502,
    );
  }
  const storeCategories = (rawPayload as { storeCategories?: unknown }).storeCategories;
  if (storeCategories === undefined || storeCategories === null) {
    return [];
  }
  if (!Array.isArray(storeCategories)) {
    throw new EbayStoreCategoriesApiError(
      "eBay Stores API returned a malformed storeCategories collection.",
      502,
    );
  }

  const flattened: EbayChannelStoreCategoryItem[] = [];
  const seenIds = new Set<string>();
  let visited = 0;

  const visit = (nodes: readonly unknown[], parentId: string | undefined, depth: number): void => {
    if (depth > MAX_STORE_CATEGORY_DEPTH) {
      throw new EbayStoreCategoriesApiError(
        "eBay Store category hierarchy exceeded the supported nesting depth.",
        502,
      );
    }
    for (const node of nodes) {
      visited += 1;
      if (visited > MAX_STORE_CATEGORY_NODES) {
        throw new EbayStoreCategoriesApiError(
          "eBay Store category hierarchy exceeded the supported node limit.",
          502,
        );
      }
      if (!node || typeof node !== "object" || Array.isArray(node)) {
        continue;
      }
      const record = node as Record<string, unknown>;
      const rawId =
        typeof record.categoryId === "number" && Number.isSafeInteger(record.categoryId)
          ? String(record.categoryId)
          : typeof record.categoryId === "string"
            ? record.categoryId.trim()
            : "";
      const rawName = typeof record.categoryName === "string" ? record.categoryName.trim() : "";
      if (rawId && rawName && rawId !== "-999" && !seenIds.has(rawId)) {
        seenIds.add(rawId);
        flattened.push(parentId ? { id: rawId, name: rawName, parentId } : { id: rawId, name: rawName });
      }
      if (Array.isArray(record.childrenCategories) && record.childrenCategories.length > 0) {
        visit(record.childrenCategories, rawId && rawId !== "-999" ? rawId : parentId, depth + 1);
      }
    }
  };

  visit(storeCategories, undefined, 1);
  return flattened;
}

/**
 * Fetch eBay Store custom categories via the Modernized REST Sell Stores API:
 * `GET /sell/stores/v1/store/categories`
 */
export async function fetchEbayChannelStoreCategories(input: {
  accessToken: string;
  environment: "sandbox" | "production";
  fetchImpl?: typeof fetch;
}): Promise<EbayChannelStoreCategoryItem[]> {
  const fetchFn = input.fetchImpl ?? fetch;
  const baseUrl = EBAY_STORES_BASE_URLS[input.environment];
  const resp = await fetchFn(`${baseUrl}/sell/stores/v1/store/categories`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(STORE_API_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      Accept: "application/json",
    },
  });

  const bodyText = await resp.text();
  if (!resp.ok) {
    if (resp.status === 404) {
      // Seller account has no active eBay Store subscription configured
      return [];
    }
    const detail = extractEbayRestErrorMessage(
      bodyText,
      resp.status === 401 || resp.status === 403
        ? "eBay denied Store category access. Reconnect the eBay account in Channel Settings so the sell.stores OAuth scope is granted."
        : `eBay Stores API returned HTTP ${resp.status}.`,
    );
    throw new EbayStoreCategoriesApiError(
      detail,
      resp.status === 401 || resp.status === 403 ? 403 : 502,
      resp.status,
    );
  }

  if (!bodyText.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new EbayStoreCategoriesApiError("eBay Stores API returned invalid JSON.", 502);
  }
  return flattenEbayStoreCategoriesPayload(parsed);
}

function extractTaskIdFromLocation(locationHeader: string | null, expectedOrigin: string): string | null {
  if (!locationHeader || !locationHeader.trim()) return null;
  try {
    const resolved = new URL(locationHeader, expectedOrigin);
    if (resolved.origin !== expectedOrigin) return null;
    const match = /\/sell\/stores\/v1\/store\/tasks\/([^/?#]+)$/.exec(resolved.pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

async function waitForStoreCategoryTaskCompletion(input: {
  baseUrl: string;
  taskId: string;
  accessToken: string;
  fetchFn: typeof fetch;
  sleepFn: (ms: number) => Promise<void>;
}): Promise<void> {
  const taskUrl = `${input.baseUrl}/sell/stores/v1/store/tasks/${encodeURIComponent(input.taskId)}`;
  for (let attempt = 0; attempt < TASK_POLL_ATTEMPTS; attempt += 1) {
    const resp = await input.fetchFn(taskUrl, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(STORE_API_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        Accept: "application/json",
      },
    });
    if (!resp.ok) {
      // Non-fatal if task read endpoint is momentarily laggy; stop polling only when completed or terminal error
      if (resp.status >= 400 && resp.status < 500) return;
    } else {
      const text = await resp.text();
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text) as { status?: unknown; message?: unknown };
          const status = typeof parsed.status === "string" ? parsed.status.toUpperCase() : "";
          if (status === "COMPLETED") return;
          if (status === "FAILED" || status === "ABORTED") {
            const msg =
              typeof parsed.message === "string" && parsed.message.trim()
                ? parsed.message.trim()
                : `eBay store category task ${input.taskId} ended with status ${status}.`;
            throw new EbayStoreCategoriesApiError(msg, 400);
          }
        } catch (err) {
          if (err instanceof EbayStoreCategoriesApiError) throw err;
        }
      }
    }
    if (attempt + 1 < TASK_POLL_ATTEMPTS) {
      await input.sleepFn(TASK_POLL_INTERVAL_MS);
    }
  }
}

/**
 * Create missing top-level eBay Store categories via the Modernized REST Sell Stores API:
 * `POST /sell/stores/v1/store/categories` (`addStoreCategory`)
 *
 * Replaces the decommissioned legacy XML `SetStoreCategories` Trading API call.
 * Because eBay's `addStoreCategory` allows only one in-flight store category task at a time,
 * each newly created category polls its task resource before submitting the next category.
 */
export async function syncEbayChannelStoreCategories(input: {
  accessToken: string;
  environment: "sandbox" | "production";
  productTypeNames: readonly string[];
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<SyncEbayChannelStoreCategoriesResult> {
  const fetchFn = input.fetchImpl ?? fetch;
  const sleepFn =
    input.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const baseUrl = EBAY_STORES_BASE_URLS[input.environment];

  const normalizedRequested: string[] = [];
  const seenLower = new Set<string>();
  for (const raw of input.productTypeNames) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seenLower.has(key)) {
      seenLower.add(key);
      normalizedRequested.push(trimmed);
    }
  }

  const existing = await fetchEbayChannelStoreCategories({
    accessToken: input.accessToken,
    environment: input.environment,
    fetchImpl: fetchFn,
  });
  const existingNamesLower = new Set(existing.map((c) => c.name.trim().toLowerCase()));

  const categoriesCreated: string[] = [];
  const categoriesSkippedExisting: string[] = [];
  let lastTaskId: string | null = null;

  for (const categoryName of normalizedRequested) {
    if (existingNamesLower.has(categoryName.toLowerCase())) {
      categoriesSkippedExisting.push(categoryName);
      continue;
    }

    const resp = await fetchFn(`${baseUrl}/sell/stores/v1/store/categories`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(STORE_API_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ categoryName }),
    });

    const respText = await resp.text();
    if (!resp.ok) {
      const detail = extractEbayRestErrorMessage(
        respText,
        resp.status === 401 || resp.status === 403
          ? "eBay denied Store category creation. Reconnect the eBay account in Channel Settings so the sell.stores OAuth scope is granted."
          : `eBay addStoreCategory failed with HTTP ${resp.status} for "${categoryName}".`,
      );
      throw new EbayStoreCategoriesApiError(
        detail,
        resp.status >= 400 && resp.status < 500 ? 400 : 502,
        resp.status,
      );
    }

    const taskId = extractTaskIdFromLocation(resp.headers.get("Location"), baseUrl);
    if (taskId) {
      lastTaskId = taskId;
      await waitForStoreCategoryTaskCompletion({
        baseUrl,
        taskId,
        accessToken: input.accessToken,
        fetchFn,
        sleepFn,
      });
    }

    categoriesCreated.push(categoryName);
    existingNamesLower.add(categoryName.toLowerCase());
  }

  const message =
    categoriesCreated.length === 0
      ? `All ${categoriesSkippedExisting.length} store categories already exist on eBay`
      : categoriesSkippedExisting.length > 0
        ? `Created ${categoriesCreated.length} store categor${categoriesCreated.length === 1 ? "y" : "ies"} (${categoriesSkippedExisting.length} already existed)`
        : `Created ${categoriesCreated.length} store categor${categoriesCreated.length === 1 ? "y" : "ies"}`;

  return {
    success: true,
    taskId: lastTaskId,
    message,
    categoriesRequested: normalizedRequested,
    categoriesCreated,
    categoriesSkippedExisting,
  };
}
