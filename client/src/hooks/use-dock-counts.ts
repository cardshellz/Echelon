import { useLayoutEffect, useState, type SetStateAction } from "react";
import { readCountDrafts, type CountDrafts } from "@/lib/dock-counts";

interface Snapshot { key: string | null; drafts: CountDrafts; changed: boolean }

export function useDockCounts(operatorId: string | null, receiptId: number | null) {
  const key = operatorId && receiptId ? `echelon:count-draft:v1:${encodeURIComponent(operatorId)}:${receiptId}` : null;
  const [snapshot, setSnapshot] = useState<Snapshot>({ key: null, drafts: {}, changed: false });
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    try {
      const drafts = readCountDrafts(key ? window.sessionStorage.getItem(key) : null);
      setSnapshot({ key, drafts, changed: false });
      setError(null);
    } catch {
      setSnapshot({ key, drafts: {}, changed: false });
      setError("Saved count drafts could not be read. Check the receipt before discarding local drafts.");
    }
  }, [key]);
  useLayoutEffect(() => {
    if (!key || snapshot.key !== key || !snapshot.changed) return;
    try {
      if (Object.keys(snapshot.drafts).length) window.sessionStorage.setItem(key, JSON.stringify(snapshot.drafts));
      else window.sessionStorage.removeItem(key);
      setError(null);
    } catch {
      setError("Count drafts could not be saved on this device. Confirm your counts before leaving.");
    }
  }, [key, snapshot]);
  return {
    drafts: snapshot.key === key ? snapshot.drafts : {},
    error,
    setDrafts: (next: SetStateAction<CountDrafts>) => setSnapshot(previous => {
      if (previous.key !== key) return previous;
      return { key, changed: true, drafts: typeof next === "function" ? next(previous.drafts) : next };
    }),
  };
}
