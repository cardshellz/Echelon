import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useSearch } from "wouter";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { PoSupplierChange } from "@/features/purchasing/PoSupplierChange";
import { formatWorkspaceMoney } from "@/features/purchasing/purchase-workspace-format";
import { ReopenPurchaseOrder } from "@/features/procurement/ReopenPurchaseOrder";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { useAuth } from "@/lib/auth";
import { procurementListChildHref } from "@/lib/procurement-navigation";
import { procurementScheduleDateInput } from "@/lib/procurement-schedule-date";
import { PoScheduleDialog } from "@/pages/purchase-order-detail/PoScheduleDialog";
import { useDeliverySchedule } from "@/pages/purchase-order-detail/use-delivery-schedule";
import { PoEditorSections } from "./PoEditorSections";
import { supplierSourceSchema } from "./po-revision-command";
import { isImmutableRecommendationPurchaseOrder } from "./purchase-order-editability";
import type { PoRevision } from "./use-po-revision";

const amount = z.number().int().safe().nullish();
const text = z.string().nullish();
const orderSchema = supplierSourceSchema.extend({
  vendor: z.object({ id: z.number().int().optional(), name: z.string().optional() }).nullish(),
  metadata: z.unknown(), physicalStatus: text, referenceNumber: text, internalNotes: text, vendorNotes: text,
  orderDate: text, createdAt: text, sentToVendorAt: text, expectedDeliveryDate: text, confirmedDeliveryDate: text,
  paymentTermsType: text, paymentTermsDays: z.number().int().nonnegative().nullish(),
  shipToAddress: text, incoterms: text, shippingCostCents: amount, taxCents: amount, discountCents: amount,
}).refine(po => po.vendor?.id === undefined || po.vendorId === po.vendor.id);
type Order = z.infer<typeof orderSchema>;

function Info({ label, value }: { label: string; value?: string | null }) {
  return <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="whitespace-pre-wrap break-words font-medium">{value || "Not set"}</dd>
  </div>;
}

interface Props {
  order: unknown; purchaseOrderId: number; pendingLines: boolean; locked: boolean;
  revision: PoRevision; children: ReactNode;
}

/** Keep the approved line review and the schedule/supplier owners separate.
 * A draft replacement is only available after Purchasing reopens the order. */
export function ControlledPurchaseTabs({ order, purchaseOrderId, ...props }: Props) {
  const result = orderSchema.safeParse(order);
  if (!result.success || result.data.id !== purchaseOrderId) return <>{props.children}</>;
  return <SectionEditor key={purchaseOrderId} po={result.data} {...props} />;
}

function SectionEditor({ po, revision, pendingLines, locked, children }: Omit<Props, "order" | "purchaseOrderId"> & { po: Order }) {
  const [section, setSection] = useState("items");
  const [loadedVersion] = useState(po.updatedAt);
  const navigation = useProcurementNavigation();
  const [path, navigate] = useLocation();
  const search = useSearch();
  const { hasPermission } = useAuth();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const editReopenedDraft = () => {
    if (mounted.current) navigate(procurementListChildHref(path, search, "/purchase-orders/" + po.id + "/edit"));
  };
  const schedule = useDeliverySchedule({ ...po, physicalStatus: po.physicalStatus ?? undefined }, revision, () => ({
    poId: po.id, childHref: navigation.childHref, isCurrent: () => mounted.current,
  }));
  const canReopen = po.status === "approved" && !isImmutableRecommendationPurchaseOrder(po)
    && hasPermission("purchasing", "edit") && hasPermission("purchasing", "approve");
  const canAdjustDate = schedule.canEdit && (po.status !== "approved" || hasPermission("purchasing", "approve"));
  const headerLocked = locked || pendingLines;
  const amountLabel = (value: number | null | undefined) => value == null ? "Not recorded" : formatWorkspaceMoney(value, po.currency ?? null);
  const terms = [po.paymentTermsType, po.paymentTermsType === "net" ? po.paymentTermsDays : null].filter(part => part != null).join(" ");
  return <Tabs className="flex min-h-0 flex-col" value={section} onValueChange={setSection}>
    {revision.saved?.body.kind === "reopen" &&
      <ReopenPurchaseOrder recoveryOnly revision={revision} poId={po.id} updatedAt={po.updatedAt}
        disabled={headerLocked} onReopened={editReopenedDraft} />}
    <PoEditorSections disabled={revision.pending || locked} />
    <TabsContent forceMount value="items" className="flex min-h-0 flex-col data-[state=inactive]:hidden">
      {!locked && po.updatedAt !== loadedVersion
        ? <p role="alert" className="rounded-lg bg-muted p-3 text-sm">The order changed. Close and reopen Edit PO to review current line prices and quantities.</p>
        : children}
    </TabsContent>
    {section !== "items" && <div className="space-y-4 overflow-y-auto text-sm">
      {pendingLines && <p className="mt-3 rounded-lg bg-muted p-3">Finish the line edits before changing other order details.</p>}
      {revision.error && <p role="alert" className="text-destructive">{revision.error}</p>}
      <TabsContent value="details" className="space-y-3">
        <dl className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
          <Info label="Supplier" value={po.vendor?.name ?? "Supplier #" + po.vendorId} />
          <Info label="Payment terms" value={terms} />
          <Info label="Incoterms" value={po.incoterms} />
          <Info label="Requested delivery" value={procurementScheduleDateInput(po.expectedDeliveryDate)} />
          <Info label="Supplier confirmed" value={procurementScheduleDateInput(po.confirmedDeliveryDate)} />
          <Info label="Delivery destination" value={po.shipToAddress} />
        </dl>
        <div className="flex flex-wrap items-center gap-3">
          {schedule.retry
            ? <Button variant="outline" disabled={headerLocked} onClick={schedule.retry}>Check saved delivery change</Button>
            : canAdjustDate && <Button variant="outline" disabled={headerLocked} onClick={schedule.open}>Edit delivery dates</Button>}
          <PoSupplierChange order={po} revision={revision} disabled={headerLocked} />
        </div>
        <PoScheduleDialog {...schedule.dialog}
          scheduleMinimumDate={procurementScheduleDateInput(po.sentToVendorAt ?? po.orderDate ?? po.createdAt)} />
      </TabsContent>
      <TabsContent value="charges" className="space-y-3">
        <dl className="grid gap-4 rounded-lg border p-4 tabular-nums sm:grid-cols-2 lg:grid-cols-4">
          <Info label="Order discount" value={amountLabel(po.discountCents)} />
          <Info label="Supplier tax / duties" value={amountLabel(po.taxCents)} />
          <Info label="Supplier freight" value={amountLabel(po.shippingCostCents)} />
          <Info label="Order total" value={amountLabel(po.totalCents)} />
        </dl>
        <p className="text-muted-foreground">Edit each product’s packaging, tax and discount under Line items. Record inbound freight on its shipment.</p>
      </TabsContent>
      <TabsContent value="notes">
        <dl className="grid gap-4 rounded-lg border p-4">
          <Info label="Reference" value={po.referenceNumber} />
          <Info label="Supplier notes" value={po.vendorNotes} />
          <Info label="Internal notes" value={po.internalNotes} />
        </dl>
      </TabsContent>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        {canReopen ? <>
          <p className="max-w-prose text-muted-foreground">To change terms, destination, order charges or notes, return this order to draft. It will need approval again.</p>
          {revision.saved?.body.kind !== "reopen" && <ReopenPurchaseOrder revision={revision} poId={po.id} updatedAt={po.updatedAt}
            disabled={headerLocked || revision.blocked} onReopened={editReopenedDraft} />}
        </> : <p className="text-muted-foreground">Terms, destination, order charges and notes are locked on this order.</p>}
      </div>
    </div>}
  </Tabs>;
}
