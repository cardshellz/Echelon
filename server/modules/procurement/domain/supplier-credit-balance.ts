type CreditHeader = {
  vendorId: number;
  currency: string;
  status: string;
  sourceInvoiceId: number;
  totalAmountCents: number;
};

type CreditLine = {
  line: { amountCents: number };
  source: { vendorInvoiceId: number } | null;
};

type CreditApplication = {
  application: { appliedAmountCents: number };
  reversal: { id: number } | null;
  invoice: { vendorId: number; currency: string } | null;
};

/** Shared by credit detail and PO completion. An application reversal is
 * retained as evidence but no longer spends the supplier's credit. */
export function supplierCreditBalance(credit: CreditHeader, lineRows: readonly CreditLine[], applicationRows: readonly CreditApplication[]) {
  const issues: Array<{ code: string; message: string }> = [];
  const total = credit.totalAmountCents;
  let lineTotal = BigInt(0);
  let applied = BigInt(0);
  for (const { line, source } of lineRows) {
    if (!Number.isSafeInteger(line.amountCents) || line.amountCents <= 0 || source?.vendorInvoiceId !== credit.sourceInvoiceId) {
      issues.push({ code: "SUPPLIER_CREDIT_LINE_REVIEW", message: "Original invoice line evidence is missing or invalid." });
    } else {
      lineTotal += BigInt(line.amountCents);
    }
  }
  if (!Number.isSafeInteger(total) || total <= 0 || lineTotal !== BigInt(total)) {
    issues.push({ code: "SUPPLIER_CREDIT_TOTAL_REVIEW", message: "Credit lines do not reconcile to the original document amount." });
  }
  for (const { application, reversal, invoice } of applicationRows) {
    if (!Number.isSafeInteger(application.appliedAmountCents) || application.appliedAmountCents <= 0 || !invoice
      || invoice.vendorId !== credit.vendorId || invoice.currency !== credit.currency || (!reversal && credit.status !== "approved")) {
      issues.push({ code: "SUPPLIER_CREDIT_APPLICATION_REVIEW", message: "A retained credit application has incompatible evidence." });
    } else if (!reversal) {
      applied += BigInt(application.appliedAmountCents);
    }
  }
  if ((Number.isSafeInteger(total) && applied > BigInt(total)) || applied > BigInt(Number.MAX_SAFE_INTEGER)) {
    issues.push({ code: "SUPPLIER_CREDIT_OVERAPPLIED", message: "Credit applications exceed the recorded supplier document." });
  }
  return { total, applied, issues };
}
