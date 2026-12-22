import { useRef, useState } from "react";
import { Archive, Ban, Copy, Ellipsis, FileDown, Mail, Printer, Send } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ActionFooter } from "@/components/ui/workspace";
import { useToast } from "@/hooks/use-toast";
import type { usePurchaseOrderEntry } from "@/hooks/use-purchase-order-entry";
import type { PoDocumentMode } from "./PoLifecycleAndDocumentDialogs";
import { duplicateCommand, reviewPoDuplicate, type PoDuplicateReview } from "./po-duplicate-review";

type PurchaseEntry = ReturnType<typeof usePurchaseOrderEntry>;

export interface PoMoreActionsProps {
  order: unknown;
  poId: number;
  purchaseEntry: PurchaseEntry;
  entryBlocked: boolean;
  onDocument?: (mode: PoDocumentMode) => Promise<void>;
  onExternalSend?: () => void;
  onEmail?: () => void;
  sendPending: boolean;
  closeShortPending: boolean;
  onCloseShort?: () => void;
  cancellationLabel: string;
  onCancel?: () => void;
}

type Review = PoDuplicateReview & { visit: ReturnType<PurchaseEntry["captureVisit"]> };

export function PoMoreActions({
  order, poId, purchaseEntry, entryBlocked, onDocument, onExternalSend, onEmail, sendPending,
  onCloseShort, closeShortPending, cancellationLabel, onCancel,
}: PoMoreActionsProps) {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const cache = useQueryClient();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const current = purchaseEntry.allowed("duplicate") ? reviewPoDuplicate(order, poId, purchaseEntry.operatorId) : null;
  const visibleReview = review?.visit.isCurrent() ? review : null;
  const disabled = entryBlocked || !current;

  async function createDraft() {
    if (!visibleReview || submitting.current || disabled) return;
    submitting.current = true;
    setError("");
    try {
      const result = await purchaseEntry.execute(duplicateCommand(visibleReview, current));
      void cache.invalidateQueries({ queryKey: ["/api/purchase-orders"] });
      if (!visibleReview.visit.isCurrent()) return;
      setReview(null);
      toast({ title: "Draft created", description: `Review ${result.po.poNumber} before approval. No email was sent.` });
      navigate(purchaseEntry.allowed("save-draft") ? `/purchase-orders/${result.po.id}/edit` : `/purchase-orders/${result.po.id}`);
    } catch (failure) {
      if (visibleReview.visit.isCurrent()) {
        setError(failure instanceof Error ? failure.message : "The new draft could not be confirmed. Check saved requests.");
        void cache.invalidateQueries({ queryKey: [`/api/purchase-orders/${poId}`] });
      }
    } finally {
      submitting.current = false;
    }
  }

  const showMenu = onDocument || onExternalSend || onEmail || current || onCloseShort || onCancel;
  return <>
    {/* Selecting an action can immediately open a modal. Only that dialog
        should acquire the page's focus and pointer lock. */}
    {showMenu && <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="icon" aria-label="More order actions">
          <Ellipsis aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="w-56" aria-label="Order actions">
        {onDocument && <>
          <DropdownMenuItem onSelect={() => void onDocument("print")}>
            <Printer aria-hidden="true" />View / Print PO
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void onDocument("pdf")}>
            <FileDown aria-hidden="true" />Save as PDF
          </DropdownMenuItem>
        </>}
        {onEmail && <DropdownMenuItem disabled={sendPending} onSelect={onEmail}>
          <Mail aria-hidden="true" />Email PO
        </DropdownMenuItem>}
        {onExternalSend && <DropdownMenuItem disabled={sendPending} onSelect={onExternalSend}>
          <Send aria-hidden="true" />Record external send
        </DropdownMenuItem>}
        {current && <DropdownMenuItem disabled={entryBlocked} onSelect={() => {
          setError("");
          setReview({ ...current, visit: purchaseEntry.captureVisit() });
        }}>
          <Copy aria-hidden="true" />Duplicate PO
        </DropdownMenuItem>}
        {onCloseShort && <DropdownMenuItem disabled={closeShortPending} onSelect={onCloseShort}>
          <Archive aria-hidden="true" />Close short
        </DropdownMenuItem>}
        {onCancel && <>
          {(onDocument || onExternalSend || onEmail || current || onCloseShort) && <DropdownMenuSeparator />}
          <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={onCancel}>
            <Ban aria-hidden="true" />{cancellationLabel}
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>}
    <Dialog open={!!visibleReview} onOpenChange={open => { if (!open && !submitting.current) setReview(null); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Duplicate PO?</DialogTitle>
          <DialogDescription>
            Create a new draft from {visibleReview?.poNumber} with the same supplier,
            {" "}{visibleReview?.lineCount} active {visibleReview?.lineCount === 1 ? "line" : "lines"}, Incoterms and notes.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm">Current supplier terms and available catalog prices apply. Check the new total and add any order-level charges and discounts before approval.</p>
        <p className="text-sm text-muted-foreground">Delivery dates, approvals, dispatches, bills, payments and receipts stay with the original.</p>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {purchaseEntry.recovery && !purchaseEntry.pending &&
          <p role="alert" className="text-sm">Close this dialog and check the saved purchase request before continuing.</p>}
        <ActionFooter
          secondaryAction={<Button type="button" variant="outline" disabled={purchaseEntry.pending} onClick={() => setReview(null)}>Cancel</Button>}
          primaryAction={<Button type="button" disabled={disabled || !visibleReview} onClick={() => void createDraft()}>
            {purchaseEntry.pending ? "Creating draft…" : "Create draft"}
          </Button>}
        />
      </DialogContent>
    </Dialog>
  </>;
}
