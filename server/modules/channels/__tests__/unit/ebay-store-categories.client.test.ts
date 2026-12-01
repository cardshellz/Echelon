import { describe, expect, it, vi } from "vitest";
import { EbayAuthService } from "../../adapters/ebay/ebay-auth.service";
import {
  EbayStoreCategoriesApiError,
  fetchEbayChannelStoreCategories,
  syncEbayChannelStoreCategories,
} from "../../adapters/ebay/ebay-store-categories.client";

describe("Modernized eBay Sell Stores REST API client & OAuth scope handling", () => {
  it("flattens multi-level store categories and skips root -999 sentinel via GET /sell/stores/v1/store/categories", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        storeCategories: [
          {
            categoryId: -999,
            categoryName: "Root",
            childrenCategories: [
              {
                categoryId: 1001,
                categoryName: "Toploaders",
                childrenCategories: [
                  { categoryId: "1002", categoryName: "35PT Toploaders" },
                ],
              },
            ],
          },
          {
            categoryId: 2001,
            categoryName: "Sleeves",
          },
        ],
      }),
    );

    const categories = await fetchEbayChannelStoreCategories({
      accessToken: "oauth-token-1",
      environment: "sandbox",
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.sandbox.ebay.com/sell/stores/v1/store/categories");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer oauth-token-1");
    expect(categories).toEqual([
      { id: "1001", name: "Toploaders" },
      { id: "1002", name: "35PT Toploaders", parentId: "1001" },
      { id: "2001", name: "Sleeves" },
    ]);
  });

  it("returns an empty list on HTTP 404 when seller has no eBay Store subscription", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ errors: [{ message: "Store not found" }] }), { status: 404 }),
    );
    await expect(
      fetchEbayChannelStoreCategories({
        accessToken: "oauth-token",
        environment: "production",
        fetchImpl: fetchMock,
      }),
    ).resolves.toEqual([]);
  });

  it("skips existing store categories and polls async task Location sequentially for newly added categories", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let taskReads = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: urlStr, body: parsedBody });

      if (method === "GET" && urlStr.endsWith("/sell/stores/v1/store/categories")) {
        return Response.json({
          storeCategories: [{ categoryId: 1001, categoryName: "Toploaders" }],
        });
      }
      if (method === "POST" && urlStr.endsWith("/sell/stores/v1/store/categories")) {
        const taskNum = parsedBody.categoryName === "Binders" ? "task-1" : "task-2";
        return new Response(null, {
          status: 202,
          headers: {
            Location: `https://api.ebay.com/sell/stores/v1/store/tasks/${taskNum}`,
          },
        });
      }
      if (method === "GET" && urlStr.includes("/sell/stores/v1/store/tasks/")) {
        taskReads += 1;
        return Response.json({ status: taskReads === 1 ? "IN_PROGRESS" : "COMPLETED" });
      }
      throw new Error(`Unexpected request: ${method} ${urlStr}`);
    });

    const result = await syncEbayChannelStoreCategories({
      accessToken: "prod-token",
      environment: "production",
      productTypeNames: ["Toploaders", "Binders", "Magnetic Holders", "binders"],
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });

    expect(result).toEqual({
      success: true,
      taskId: "task-2",
      message: "Created 2 store categories (1 already existed)",
      categoriesRequested: ["Toploaders", "Binders", "Magnetic Holders"],
      categoriesCreated: ["Binders", "Magnetic Holders"],
      categoriesSkippedExisting: ["Toploaders"],
    });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /sell/stores/v1/store/categories",
      "POST /sell/stores/v1/store/categories",
      "GET /sell/stores/v1/store/tasks/task-1",
      "GET /sell/stores/v1/store/tasks/task-1",
      "POST /sell/stores/v1/store/categories",
      "GET /sell/stores/v1/store/tasks/task-2",
    ]);
  });

  it("surfaces terminal FAILED store category task errors", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && String(url).endsWith("/categories")) {
        return Response.json({ storeCategories: [] });
      }
      if (method === "POST") {
        return new Response(null, {
          status: 202,
          headers: { Location: "https://api.ebay.com/sell/stores/v1/store/tasks/task-fail" },
        });
      }
      return Response.json({ status: "FAILED", message: "Duplicate category name" });
    });

    await expect(
      syncEbayChannelStoreCategories({
        accessToken: "prod-token",
        environment: "production",
        productTypeNames: ["Sleeves"],
        fetchImpl: fetchMock,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(EbayStoreCategoriesApiError);
  });

  it("includes sell.stores in consent URL while omitting scope on refresh_token grant", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    let capturedRefreshBody = "";
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                channelId: 67,
                environment: "production",
                accessToken: "expired",
                accessTokenExpiresAt: new Date(now.getTime() - 1000),
                refreshToken: "stored-refresh",
                refreshTokenExpiresAt: new Date("2027-12-01T00:00:00Z"),
                scopes: "https://api.ebay.com/oauth/api_scope/sell.inventory",
              },
            ],
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ externalAccountId: "acct-1" }],
          }),
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      capturedRefreshBody = String(init?.body ?? "");
      return Response.json({ access_token: "fresh-token", expires_in: 7200 });
    });

    const auth = new EbayAuthService(
      fakeDb as any,
      {
        clientId: "cid",
        clientSecret: "csec",
        ruName: "runame",
        environment: "production",
      },
      { fetch: fetchMock, now: () => now },
    );

    const consentUrl = auth.getConsentUrl("csrf-1");
    expect(consentUrl).toContain(
      encodeURIComponent("https://api.ebay.com/oauth/api_scope/sell.stores"),
    );

    await expect(auth.getAccessToken(67)).resolves.toBe("fresh-token");
    const refreshParams = new URLSearchParams(capturedRefreshBody);
    expect(refreshParams.get("grant_type")).toBe("refresh_token");
    expect(refreshParams.get("refresh_token")).toBe("stored-refresh");
    expect(refreshParams.has("scope")).toBe(false);
  });
});
