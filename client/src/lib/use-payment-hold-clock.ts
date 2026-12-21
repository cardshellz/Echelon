import { useEffect, useMemo, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { DropshipOrderListResponse, DropshipPaymentHoldSummaryResponse } from "./dropship-ops-surface";
import { isWaitingOnPayment, orderHoldDeadline } from "./dropship-payment-holds";

const COUNTDOWN_TICK_MS = 60_000;
type ClockQuery<T> = Pick<UseQueryResult<T>, "data" | "refetch">;

// Share one reading across the banner and all visible rows. A response may keep
// the earliest hold past due, so schedule every visible deadline independently.
export function usePaymentHoldClock(
  orders: ClockQuery<DropshipOrderListResponse>,
  summary: ClockQuery<DropshipPaymentHoldSummaryResponse>,
  readTime: () => number = Date.now,
): Date {
  const [now, setNow] = useState(() => readTime());
  const items = orders.data?.items;
  const earliest = summary.data?.summary.earliestExpiresAt;
  const deadlines = useMemo(() => {
    const dates = [earliest, ...(items ?? []).filter(isWaitingOnPayment).map(orderHoldDeadline)];
    return dates.flatMap(date => date ? [Date.parse(date)] : []).filter(Number.isFinite);
  }, [earliest, items]);
  const refetchSummary = summary.refetch;
  const refetchOrders = orders.refetch;

  useEffect(() => {
    let timer: number | undefined;
    let last = readTime();
    function update(resumed: boolean) {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const current = readTime();
      setNow(current);
      if (resumed || deadlines.some(deadline => last < deadline && deadline <= current)) {
        // Query errors stay visible through the pages' existing error panels.
        void refetchOrders({ cancelRefetch: false });
        void refetchSummary({ cancelRefetch: false });
      }
      last = current;
      const next = Math.min(...deadlines.filter(deadline => deadline > current));
      if (Number.isFinite(next)) {
        timer = window.setTimeout(() => update(false), Math.min(COUNTDOWN_TICK_MS, next - current));
      }
    }
    const resume = () => update(true);
    function restore(event: PageTransitionEvent) {
      if (event.persisted) resume();
    }
    update(false);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", restore);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", restore);
    };
  }, [deadlines, readTime, refetchOrders, refetchSummary]);

  return new Date(now);
}
