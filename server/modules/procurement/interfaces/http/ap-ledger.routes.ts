import { db } from "../../../../db";
import { registerDirectChargeInvoiceRoutes } from "./direct-charge-invoice.routes";
import { DocumentNumberError } from "../../../../platform/document-numbering/document-number";
import { registerSupplierReturnRoutes } from "./supplier-return.routes";
import { SupplierCreditEvidenceError } from "../../infrastructure/supplier-credit-settlement.repository";
import { registerSupplierCreditRoutes } from "./supplier-credit.routes";
import { paymentCalendarDateSchema, paymentCalendarDateToUtc } from "@shared/procurement/ap-payment-contract";
import { z } from "zod";
import { invoiceWorkListQuerySchema, paymentWorkListQuerySchema } from "@shared/procurement/ap-work-list";
import { registerPoFinancialEvidenceRoutes } from "./po-financial-evidence.routes";
import { invoiceCostReviewCommands } from "../../application/invoice-cost-review.service";
import { registerInvoiceCostReviewRoute } from "./invoice-cost-review.routes";
import { previewInvoiceCostReview } from "../../application/invoice-cost-review-preview.service";
import { registerInvoiceCostReviewPreviewRoute } from "./invoice-cost-review-preview.routes";
import { registerInvoiceQuantityCorrectionRoutes } from "./invoice-quantity-correction.routes";
﻿import type { Express } from "express";
import { requirePermission, upload } from "../../../../routes/middleware";
import { requireIdempotency } from "../../../../middleware/idempotency";
import * as apLedger from "../../application/ap-ledger.service";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import {
  FinancialCommandError,
  type FinancialCommandResult,
} from "../../../../platform/commands/transactional-command.service";
import { apPaymentCommands } from "../../application/ap-payment-commands";
import { apInvoiceCommands } from "../../application/ap-invoice-commands";
import { apInvoiceReplacementCommands } from "../../application/ap-invoice-replacement.commands";
import { invoiceReplacementInputSchema } from "@shared/procurement/invoice-replacement";
import { registerInvoiceTransitionPreviewRoutes } from "./ap-invoice-transition.routes";
import { invoiceTransitionIdSchema } from "../../application/ap-invoice-transition.service";
import { logger } from "../../../../platform/observability/logger";

function handleApLedgerError(res: any, err: any, fallbackStatus = 400) {
  if (err?.name === "ApLedgerError" || err instanceof SupplierCreditEvidenceError) {
    return res.status(err.statusCode).json({ error: err.message, details: err.details });
  }
  return res.status(err?.statusCode ?? fallbackStatus).json({ error: err.message });
}

function getUserId(req: any): string | undefined {
  return req.user?.id ?? req.session?.user?.id;
}

function sendFinancialCommandResult(res: any, result: FinancialCommandResult): any {
  res.setHeader("Idempotency-Replayed", result.replayed ? "true" : "false");
  return res.status(result.httpStatus).json(result.body);
}

function sendFinancialCommandError(res: any, error: FinancialCommandError): any {
  for (const [name, value] of Object.entries(error.responseHeaders ?? {})) {
    res.setHeader(name, value);
  }
  return res.status(error.statusCode).json({
    error: error.message,
    details: { code: error.code, ...(error.details ?? {}) },
  });
}

export function registerApLedgerRoutes(app: Express) {
  registerDirectChargeInvoiceRoutes(app, db);
  registerInvoiceTransitionPreviewRoutes(app);
  registerInvoiceCostReviewPreviewRoute(app, previewInvoiceCostReview);
  registerSupplierCreditRoutes(app);
  registerSupplierReturnRoutes(app);
  registerInvoiceQuantityCorrectionRoutes(app);
  registerPoFinancialEvidenceRoutes(app);
  // ============================================================
  // AP LEDGER - Vendor invoices
  // ============================================================

  // Dedicated paged reads preserve legacy array/envelope consumers.
  // Register these before /:id so "work-list" is never interpreted as a record ID.
  app.get("/api/vendor-invoices/work-list", requirePermission("purchasing", "view"), async (req, res) => {
    const query = invoiceWorkListQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: "Invalid invoice list filters", details: { code: "AP_WORK_LIST_QUERY_INVALID", issues: query.error.issues } });
      return;
    }
    try {
      res.json(await apLedger.listInvoiceWorkList(query.data, new Date()));
    } catch (error) {
      logger.error("procurement.ap_ledger_routes", { message: "AP invoice work list failed", code: "AP_WORK_LIST_READ_FAILED", error });
      res.status(500).json({ error: "Unable to load invoices. Retry the list.", details: { code: "AP_WORK_LIST_READ_FAILED" } });
    }
  });

  app.get("/api/ap-payments/work-list", requirePermission("purchasing", "view"), async (req, res) => {
    const query = paymentWorkListQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: "Invalid payment list filters", details: { code: "AP_WORK_LIST_QUERY_INVALID", issues: query.error.issues } });
      return;
    }
    try {
      res.json(await apLedger.listPaymentWorkList(query.data));
    } catch (error) {
      logger.error("procurement.ap_ledger_routes", { message: "AP payment work list failed", code: "AP_WORK_LIST_READ_FAILED", error });
      res.status(500).json({ error: "Unable to load payments. Retry the list.", details: { code: "AP_WORK_LIST_READ_FAILED" } });
    }
  });

  app.get("/api/vendor-invoices", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const { vendorId, inboundShipmentId, status, overdue, dueBefore, limit, offset } = req.query;
      const invoices = await apLedger.listInvoices({
        vendorId: vendorId ? Number(vendorId) : undefined,
        inboundShipmentId: inboundShipmentId ? Number(inboundShipmentId) : undefined,
        status: status ? (Array.isArray(status) ? status as string[] : (status as string).split(",")) : undefined,
        overdue: overdue === "true",
        dueBefore: dueBefore ? new Date(dueBefore as string) : undefined,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      });
      res.json({ invoices });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/vendor-invoices/next-number", requirePermission("purchasing", "view"), async (_req, res) => {
    try {
      const invoiceNumber = await apLedger.generateInvoiceNumber();
      res.json({ invoiceNumber });
    } catch (error) {
      if (error instanceof DocumentNumberError) {
        res.status(error.statusCode).json({ error: error.message, details: { code: error.code } });
        return;
      }
      logger.error("procurement.ap_ledger_routes", { message: "AP invoice number suggestion failed", code: "AP_INVOICE_NUMBER_SUGGESTION_FAILED", error });
      res.status(500).json({ error: "Unable to suggest an invoice number. Retry or enter the supplier invoice reference.", details: { code: "AP_INVOICE_NUMBER_SUGGESTION_FAILED" } });
    }
  });

  app.post("/api/vendor-invoices", requirePermission("purchasing", "create"), requireIdempotency(), async (req, res) => {
    try {
      const body = req.body;
      if (!body.vendorId || !body.invoiceNumber) {
        return res.status(400).json({ error: "vendorId and invoiceNumber are required" });
      }
      const invoice = await apLedger.createInvoice({
        ...body,
        invoiceDate: body.invoiceDate ? new Date(body.invoiceDate) : undefined,
        dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
        createdBy: getUserId(req),
      });
      res.status(201).json(invoice);
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.get("/api/vendor-invoices/:id", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const invoice = await apLedger.getInvoiceById(Number(req.params.id), getUserId(req));
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      res.json(invoice);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch("/api/vendor-invoices/:id", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const invoice = await apLedger.updateInvoice(Number(req.params.id), {
        ...req.body,
        invoiceDate: req.body.invoiceDate ? new Date(req.body.invoiceDate) : undefined,
        dueDate: req.body.dueDate ? new Date(req.body.dueDate) : undefined,
      }, getUserId(req));
      res.json(invoice);
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.post("/api/vendor-invoices/:id/approve", requirePermission("purchasing", "approve"), async (req, res) => {
    try {
      const id = invoiceTransitionIdSchema.safeParse(req.params.id);
      if (!id.success) return res.status(400).json({ error: "Choose a valid invoice." });
      const invoiceId = id.data;
      const descriptor = financialCommandFromRequest(req, {
        actorId: getUserId(req),
        routeTemplate: "/api/vendor-invoices/:id/approve",
        resourceKey: `vendor_invoice:${invoiceId}`,
        commandName: "ap.invoice.approve",
      });
      const result = await apInvoiceCommands.approveInvoice(invoiceId, {
        userId: getUserId(req),
        transitionReview: req.body,
      }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  app.post("/api/vendor-invoices/:id/dispute", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const { reason } = req.body;
      const id = invoiceTransitionIdSchema.safeParse(req.params.id);
      if (!id.success) return res.status(400).json({ error: "Choose a valid invoice." });
      const invoiceId = id.data;
      const descriptor = financialCommandFromRequest(req, {
        actorId: getUserId(req),
        routeTemplate: "/api/vendor-invoices/:id/dispute",
        resourceKey: `vendor_invoice:${invoiceId}`,
        commandName: "ap.invoice.dispute",
      });
      const result = await apInvoiceCommands.disputeInvoice(invoiceId, {
        reason,
        userId: getUserId(req),
        transitionReview: req.body,
      }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  app.post("/api/vendor-invoices/:id/void", requirePermission("purchasing", "approve"), async (req, res) => {
    try {
      const { reason } = req.body;
      const id = invoiceTransitionIdSchema.safeParse(req.params.id);
      if (!id.success) return res.status(400).json({ error: "Choose a valid invoice." });
      const invoiceId = id.data;
      const descriptor = financialCommandFromRequest(req, {
        actorId: getUserId(req),
        routeTemplate: "/api/vendor-invoices/:id/void",
        resourceKey: `vendor_invoice:${invoiceId}`,
        commandName: "ap.invoice.void",
      });
      const result = await apInvoiceCommands.voidInvoice(invoiceId, {
        reason,
        userId: getUserId(req),
        transitionReview: req.body,
      }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  app.post("/api/vendor-invoices/:id/replacement", requirePermission("purchasing", "create"), requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const invoiceId = Number(req.params.id);
      const descriptor = financialCommandFromRequest(req, {
        actorId: getUserId(req),
        routeTemplate: "/api/vendor-invoices/:id/replacement",
        resourceKey: `vendor_invoice:${invoiceId}`,
        commandName: "ap.invoice.replacement",
      });
      const input = invoiceReplacementInputSchema.safeParse(req.body);
      if (!input.success) return res.status(400).json({ error: "Invalid invoice replacement request", details: { code: "AP_INVOICE_REPLACEMENT_INPUT_INVALID", issues: input.error.issues } });
      const result = await apInvoiceReplacementCommands.createReplacement(invoiceId, {
        ...input.data,
        userId: getUserId(req),
      }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  app.post("/api/vendor-invoices/:id/po-links", requirePermission("purchasing", "edit"), requireIdempotency(), async (req, res) => {
    try {
      const { purchaseOrderId, allocatedAmountCents, notes } = req.body;
      if (!purchaseOrderId) return res.status(400).json({ error: "purchaseOrderId is required" });
      const link = await apLedger.linkPoToInvoice(
        Number(req.params.id),
        purchaseOrderId,
        allocatedAmountCents,
        notes,
        getUserId(req),
      );
      res.status(201).json(link);
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.delete("/api/vendor-invoices/:id/po-links/:poId", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const result = await apLedger.unlinkPoFromInvoice(
        Number(req.params.id),
        Number(req.params.poId),
        getUserId(req),
      );
      res.json(result);
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.get("/api/purchase-orders/:id/invoices", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const invoices = await apLedger.getInvoicesForPo(Number(req.params.id));
      res.json({ invoices });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Invoice lines

  app.post("/api/vendor-invoices/:id/lines/from-po", requirePermission("purchasing", "edit"), requireIdempotency(), async (req, res) => {
    try {
      const { purchaseOrderId } = req.body;
      if (!purchaseOrderId) return res.status(400).json({ error: "purchaseOrderId is required" });
      const lines = await apLedger.importLinesFromPO(
        Number(req.params.id),
        purchaseOrderId,
        getUserId(req),
      );
      res.status(201).json({ lines });
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.post("/api/vendor-invoices/:id/lines", requirePermission("purchasing", "edit"), requireIdempotency(), async (req, res) => {
    try {
      const line = await apLedger.addInvoiceLine(
        Number(req.params.id),
        req.body,
        getUserId(req),
      );
      res.status(201).json(line);
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  registerInvoiceCostReviewRoute(app, invoiceCostReviewCommands);

  app.patch("/api/vendor-invoice-lines/:lineId", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const line = await apLedger.updateInvoiceLine(
        Number(req.params.lineId),
        req.body,
        getUserId(req),
      );
      res.json(line);
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.delete("/api/vendor-invoice-lines/:lineId", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      await apLedger.removeInvoiceLine(Number(req.params.lineId), getUserId(req));
      res.json({ ok: true });
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  app.post("/api/vendor-invoices/:id/match", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const lines = await apLedger.runInvoiceMatch(Number(req.params.id), getUserId(req));
      res.json({ lines });
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  // Invoice attachments

  app.post("/api/vendor-invoices/:id/attachments", requirePermission("purchasing", "edit"), upload.single("file"), async (req, res) => {
    let writtenFilePath: string | undefined;
    try {
      const invoiceId = Number(req.params.id);
      const file = req.file;
      if (!file) return res.status(400).json({ error: "No file uploaded" });

      // Store to disk: uploads/invoices/{invoiceId}/
      const fs = await import("fs");
      const path = await import("path");
      const dir = path.join("uploads", "invoices", String(invoiceId));
      fs.mkdirSync(dir, { recursive: true });

      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filePath = path.join(dir, `${Date.now()}_${safeName}`);
      fs.writeFileSync(filePath, file.buffer);
      writtenFilePath = filePath;

      const attachment = await apLedger.addAttachment(invoiceId, {
        fileName: file.originalname,
        fileType: file.mimetype,
        fileSizeBytes: file.size,
        filePath,
        uploadedBy: getUserId(req),
        notes: req.body.notes,
      });
      writtenFilePath = undefined;
      res.status(201).json(attachment);
    } catch (err: any) {
      if (writtenFilePath) {
        const fs = await import("fs");
        try { fs.unlinkSync(writtenFilePath); } catch {}
      }
      handleApLedgerError(res, err, 500);
    }
  });

  app.get("/api/vendor-invoices/:id/attachments", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const attachments = await apLedger.getAttachments(Number(req.params.id));
      res.json({ attachments });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/vendor-invoice-attachments/:id/download", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const attachment = await apLedger.getAttachmentById(Number(req.params.id));
      if (!attachment) return res.status(404).json({ error: "Attachment not found" });

      const fs = await import("fs");
      if (!fs.existsSync(attachment.filePath)) return res.status(404).json({ error: "File not found on disk" });

      res.download(attachment.filePath, attachment.fileName);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/vendor-invoice-attachments/:id", requirePermission("purchasing", "edit"), async (req, res) => {
    try {
      const attachment = await apLedger.removeAttachment(Number(req.params.id), getUserId(req));
      if (attachment) {
        const fs = await import("fs");
        try {
          fs.unlinkSync(attachment.filePath);
        } catch (error: any) {
          if (error?.code !== "ENOENT") {
            logger.error("procurement.ap_ledger_routes", { message: "[AP Ledger] Failed to delete invoice attachment file after database removal", attachmentId: attachment.id, filePath: attachment.filePath, error: error?.message });
          }
        }
      }
      res.json({ ok: true, removed: Boolean(attachment) });
    } catch (err: any) {
      handleApLedgerError(res, err, 500);
    }
  });

  // ============================================================
  // AP LEDGER - Payments
  // ============================================================

  app.get("/api/ap-payments", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const { vendorId, status, paymentMethod, dateFrom, dateTo, limit, offset } = req.query;
      const rows = await apLedger.listPayments({
        vendorId: vendorId ? Number(vendorId) : undefined,
        status: status ? (Array.isArray(status) ? status as string[] : (status as string).split(",")) : undefined,
        paymentMethod: paymentMethod as string | undefined,
        dateFrom: dateFrom ? new Date(dateFrom as string) : undefined,
        dateTo: dateTo ? new Date(dateTo as string) : undefined,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      });
      res.json({ payments: rows.map(r => ({ ...r.payment, vendorName: r.vendorName, vendorCode: r.vendorCode })) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/ap-payments", requirePermission("purchasing", "approve"), async (req, res) => {
    try {
      const body = req.body;
      if (!body.vendorId || !body.paymentDate || !body.paymentMethod || body.totalAmountCents == null) {
        return res.status(400).json({ error: "vendorId, paymentDate, paymentMethod, and totalAmountCents are required" });
      }
      const calendar = paymentCalendarDateSchema.safeParse(body.paymentDate);
      const legacy = z.string().datetime({ offset: true }).safeParse(body.paymentDate);
      // Invalid date evidence reaches the durable owner as Invalid Date, so a reviewed
      // request receives a saved rejection and can be safely corrected with a new key.
      const descriptor = financialCommandFromRequest(req, {
        actorId: getUserId(req),
        routeTemplate: "/api/ap-payments",
        resourceKey: `vendor:${body.vendorId}`,
        commandName: "ap.payment.record",
      });
      const result = await apPaymentCommands.recordPayment({
        payment: {
          ...body,
          paymentDate: calendar.success ? paymentCalendarDateToUtc(calendar.data) : new Date(legacy.success ? legacy.data : ""),
          paymentCalendarDate: calendar.success ? calendar.data : null,
          allocations: body.allocations ?? [],
          createdBy: getUserId(req),
        },
      }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  app.get("/api/ap-payments/:id", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const payment = await apLedger.getPaymentById(Number(req.params.id));
      if (!payment) return res.status(404).json({ error: "Payment not found" });
      res.json(payment);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/ap-payments/:id/applications", requirePermission("purchasing", "approve"), async (req, res) => {
    try {
      const paymentId = Number(req.params.id);
      if (!Number.isInteger(paymentId) || paymentId <= 0 || paymentId > 2_147_483_647)
        return res.status(400).json({ error: "Invalid payment id.", details: { code: "AP_PAYMENT_ID_INVALID" } });
      const descriptor = financialCommandFromRequest(req, { actorId: getUserId(req), routeTemplate: "/api/ap-payments/:id/applications",
        resourceKey: `ap_payment:${paymentId}`, commandName: "ap.payment.apply" });
      const result = await apPaymentCommands.applyPayment(paymentId, { application: req.body, userId: getUserId(req) }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  app.post("/api/ap-payments/:id/void", requirePermission("purchasing", "approve"), async (req, res) => {
    try {
      const { reason } = req.body;
      const paymentId = Number(req.params.id);
      const descriptor = financialCommandFromRequest(req, {
        actorId: getUserId(req),
        routeTemplate: "/api/ap-payments/:id/void",
        resourceKey: `ap_payment:${paymentId}`,
        commandName: "ap.payment.void",
      });
      const result = await apPaymentCommands.voidPayment(paymentId, {
        reason,
        userId: getUserId(req),
      }, descriptor);
      return sendFinancialCommandResult(res, result);
    } catch (err: any) {
      if (err instanceof FinancialCommandError) return sendFinancialCommandError(res, err);
      handleApLedgerError(res, err);
    }
  });

  // ============================================================
  // AP LEDGER - Summary / Aging
  // ============================================================

  app.get("/api/ap/summary", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const summary = await apLedger.getApSummary();
      res.json(summary);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/ap/command-events", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const events = await apLedger.listApLedgerCommandAudit(req.query.limit ? Number(req.query.limit) : undefined);
      res.json({ events });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

}
