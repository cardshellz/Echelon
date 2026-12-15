import { useLocation, useRouter } from "wouter";
import { parsePurchaseWorkspaceSelection, purchaseWorkspaceInspectHref, purchaseWorkspaceCloseHref, type ProcurementWorkspaceRef } from "@/lib/purchase-workspace-selection";
import {
  parseProcurementJourney,
  parseProcurementRecord,
  procurementBackHref,
  procurementChildHref,
  procurementRecordHref,
  procurementRecordLabel,
  procurementTabHref,
  type ProcurementChildNavigationOptions,
} from "@/lib/procurement-navigation";

// Wouter's useSearch decodes escape sequences before URLSearchParams gets
// the query. Keep nested references such as "Boxes & labels!" intact.
export function useProcurementSearch(): string {
  const router = useRouter();
  const useRawSearch = router.searchHook;
  return useRawSearch(router).replace(/^\?/, "");
}

/** URL-backed document context works with browser history, reload and copied links. */
export function useProcurementNavigation() {
  const [path, navigate] = useLocation();
  const search = useProcurementSearch();
  const current = parseProcurementRecord(path, search);
  const journey = parseProcurementJourney(search);
  const parent = journey.trail.at(-1) ?? (journey.shipmentList ? null : journey.purchase);
  return {
    record: current,
    workspace: parsePurchaseWorkspaceSelection(search),
    inspectHref: (target: ProcurementWorkspaceRef) => purchaseWorkspaceInspectHref(path, search, target),
    inspectorBackHref: () => purchaseWorkspaceCloseHref(path, search, true),
    closeInspectorHref: () => purchaseWorkspaceCloseHref(path, search),
    tab: current?.tab ?? "lines",
    setTab: (tab: string) => {
      const href = procurementTabHref(path, search, tab);
      if (href && tab !== current?.tab) navigate(href);
    },
    childHref: (destination: string, options?: ProcurementChildNavigationOptions) => procurementChildHref(path, search, destination, options),
    backHref: (fallback: string) => procurementBackHref(search, fallback),
    backLabel: parent ? `Back to ${procurementRecordLabel(parent)}` : journey.shipmentList ? "Back to shipments" : null,
    purchaseHref: parent?.kind === "order" && journey.purchase?.kind === "order"
      ? procurementBackHref(search, "/purchase-orders")
      : journey.purchase ? procurementRecordHref(journey.purchase) : null,
    purchaseId: journey.purchase?.id ?? null,
    purchaseLabel: journey.purchase ? procurementRecordLabel(journey.purchase) : null,
  };
}

export type ProcurementNavigation = ReturnType<typeof useProcurementNavigation>;
