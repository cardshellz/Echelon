import { useQuery } from "@tanstack/react-query";
import {
  holdDetailSchema,
  holdPageSchema,
  holdResultSchema,
  HOLD_REFRESH_MS,
  type PlaceHold,
  type ReviewHold,
} from "@shared/types/warehouse-holds";

export type HoldTarget = { orderId: number; itemId?: number | null; review?: boolean };
export const holdKey = "warehouse-holds";

async function request(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { credentials: "include", ...init });
  const result = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof result?.error === "string" ? result.error : "Could not verify the hold. Refresh and check again.",
    );
  return result;
}

export function useHoldPage(enabled: boolean, page?: number) {
  return useQuery({
    queryKey: [holdKey, "queue", page ?? "summary"],
    enabled,
    refetchInterval: HOLD_REFRESH_MS,
    staleTime: 30000,
    retry: false,
    queryFn: async ({ signal }) =>
      holdPageSchema.parse(
        await request("/api/warehouse-holds?" + (page === undefined ? "summary=true" : "page=" + page), {
          signal,
        }),
      ),
  });
}

export function useHoldDetail(orderId: number) {
  return useQuery({
    queryKey: [holdKey, "order", orderId],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) =>
      holdDetailSchema.parse(await request("/api/orders/" + orderId + "/holds", { signal })),
  });
}

export async function sendHold(orderId: number, itemId: number | null, input: PlaceHold | ReviewHold) {
  const action =
    "reason" in input
      ? "hold"
      : input.action === "release" || input.action === "override"
        ? "release-hold"
        : "review-hold";
  const path = "/api/orders/" + orderId + (itemId === null ? "" : "/items/" + itemId) + "/" + action;
  return holdResultSchema.parse(
    await request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
}
