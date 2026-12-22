import { useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import { invoiceBody, invoiceSource, poInvoiceRecovery, sendPoInvoice, type InvoiceForm, type PoInvoiceIntent } from "./po-invoice-command";
import type { NavigationSnapshot } from "./po-detail-types-and-helpers";

type Session = {
  visit: NavigationSnapshot;
  store: ReturnType<typeof poInvoiceRecovery>;
  updatedAt: string | null | undefined;
  vendorId: number;
};
const emptyForm: InvoiceForm = { invoiceNumber: "", invoiceDate: "", dueDate: "", notes: "" };
const today = () => new Date().toISOString().slice(0, 10);
const newKey = () => "po-invoice-" + crypto.randomUUID();

export function usePoInvoiceCreation({ poId, po, captureNavigation, navigate }: {
  poId: number | null; po: unknown; captureNavigation: () => NavigationSnapshot;
  navigate: (to: string) => void;
}, invoiceDate = today, generateKey = newKey) {
  const { toast } = useToast();
  const { user, hasPermission } = useAuth();
  const cache = useQueryClient();
  const source = invoiceSource(po, poId);
  const authorized = hasPermission("purchasing", "create");
  const store = useMemo(() => authorized && user?.id && poId
    ? poInvoiceRecovery(() => window.sessionStorage, user.id, poId) : null, [authorized, user?.id, poId]);
  const active = useRef(store);
  active.current = store;
  const opening = useRef(0);
  const submitting = useRef(false);
  const [session, setSession] = useState<Session | null>(null);
  const [invoiceForm, setInvoiceForm] = useState<InvoiceForm>(emptyForm);
  const [saved, setSaved] = useState<PoInvoiceIntent | null>(null);
  const [message, setMessage] = useState("");
  const current = (review: Session) => review.visit.isCurrent() && review.store === active.current;
  const visible = session && current(session) ? session : null;
  const changed = !visible || !source || source.vendorId !== visible.vendorId || source.updatedAt !== visible.updatedAt;

  const createInvoiceMutation = useMutation({
    retry: false, networkMode: "always",
    mutationFn: ({ intent, review }: { intent: PoInvoiceIntent; review: Session }) => {
      if (!current(review)) throw new Error("Review the current purchase order and operator before creating a bill.");
      return sendPoInvoice(intent, review.store);
    },
    onSuccess: (invoice, { review }) => {
      if (current(review)) {
        setSession(null);
        toast({ title: "Invoice created", description: "Invoice " + invoice.invoiceNumber + " was linked to this order." });
        navigate(review.visit.childHref("/ap-invoices/" + invoice.id));
      }
      void invalidatePurchaseCosts(cache);
    },
    onError: (error, { review }) => {
      if (!current(review)) return;
      setMessage(error.message);
      try { setSaved(review.store.read()); }
      catch (failure) { setMessage(failure instanceof Error ? failure.message : "The saved invoice could not be read."); }
      void cache.invalidateQueries({ queryKey: ["/api/purchase-orders/" + review.visit.poId + "/invoices"] });
    },
    onSettled: () => { submitting.current = false; },
  });

  async function openCreateInvoiceDialogFromPo() {
    if (!source || !store) {
      toast({ title: "Cannot create invoice", description: "Check your purchasing access, supplier and order details.", variant: "destructive" });
      return;
    }
    if (submitting.current) return;
    const review: Session = { store, visit: captureNavigation(), updatedAt: source.updatedAt, vendorId: source.vendorId };
    const request = ++opening.current;
    let intent: PoInvoiceIntent | null;
    try { intent = store.read(); }
    catch (error) {
      toast({ title: "Check invoice recovery", description: error instanceof Error ? error.message : "Invoice recovery unavailable.", variant: "destructive" });
      return;
    }
    let suggestion = "";
    let problem = "";
    if (!intent) {
      try {
        const response = await fetch("/api/vendor-invoices/next-number");
        const body: unknown = response.ok ? await response.json() : null;
        if (!body || typeof body !== "object" || !("invoiceNumber" in body) || typeof body.invoiceNumber !== "string" ||
            !body.invoiceNumber.trim() || body.invoiceNumber.length > 100) throw new Error("Missing invoice reference");
        suggestion = body.invoiceNumber;
      } catch {
        problem = "No invoice number could be suggested. Enter the supplier’s invoice reference.";
      }
    }
    if (!current(review) || request !== opening.current) return;
    setSaved(intent);
    setMessage(problem);
    setInvoiceForm(intent ? {
      invoiceNumber: intent.body.invoiceNumber, notes: intent.body.notes ?? "",
      invoiceDate: intent.body.invoiceDate ?? "", dueDate: intent.body.dueDate ?? "",
    } : { ...emptyForm, invoiceNumber: suggestion, invoiceDate: invoiceDate() });
    setSession(review);
  }

  function submitInvoice() {
    if (!visible || !store || !source || changed || submitting.current) return;
    submitting.current = true;
    setMessage("");
    try {
      const intent = saved ?? store.acquire(invoiceBody(source, invoiceForm), generateKey);
      if (intent.body.vendorId !== source.vendorId) throw new Error("The saved request belongs to another supplier. Check the original invoice.");
      setSaved(intent);
      createInvoiceMutation.mutate({ intent, review: visible });
    } catch (error) {
      submitting.current = false;
      setMessage(error instanceof Error ? error.message : "The invoice could not be submitted.");
    }
  }

  return {
    openCreateInvoiceDialogFromPo, createInvoiceMutation, submitInvoice, invoiceForm, setInvoiceForm,
    invoiceMessage: changed ? "The order changed. Reopen the invoice to review the current order." : message,
    savedInvoice: saved, invoiceSourceChanged: changed, showCreateInvoiceDialog: !!visible,
    setShowCreateInvoiceDialog(open: boolean) { if (!open && !submitting.current) setSession(null); },
  };
}
