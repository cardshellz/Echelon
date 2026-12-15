import { z } from "zod";

const deliverySchema = z.object({
  id: z.number().int().positive().safe(),
  purchaseOrderId: z.number().int().positive().safe(),
  status: z.enum(["queued", "processing", "sent", "partially_sent", "dead_letter"]),
  toEmail: z.string().min(1),
  createdAt: z.string().datetime(),
  documentHoldReason: z.string().nullish(),
  lastErrorCode: z.string().nullish(),
  providerMessageId: z.string().nullish(),
  lastErrorMessage: z.string().nullish(),
  replayOfId: z.number().int().positive().safe().nullish(),
  sentAt: z.string().datetime().nullish(),
  attemptCount: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().optional(),
});

export function parsePoEmailDeliveries(value: unknown, poId: number) {
  const result = z.object({ deliveries: z.array(deliverySchema) }).safeParse(value);
  if (!result.success || result.data.deliveries.some(delivery => delivery.purchaseOrderId !== poId)) {
    throw new Error("Email history could not be verified. Refresh before requesting another email.");
  }
  return result.data;
}

export function parsePoEmailCommandResult(value: unknown, poId: number, replayOfId?: number) {
  const result = z.object({ ok: z.literal(true), delivery: deliverySchema }).safeParse(value);
  if (!result.success || result.data.delivery.purchaseOrderId !== poId
      || (result.data.delivery.replayOfId ?? undefined) !== replayOfId) {
    throw new Error("Email request could not be verified. Review email history before retrying.");
  }
  return result.data.delivery;
}

/** Transport evidence is provider acceptance, not confirmation of recipient delivery. */
export interface PoEmailDeliveryState {
  status: "queued" | "processing" | "sent" | "partially_sent" | "dead_letter";
  documentHoldReason?: string | null;
  lastErrorCode?: string | null;
  providerMessageId?: string | null;
}

export function poEmailDeliveryPresentation(delivery: PoEmailDeliveryState): {
  label: string;
  description: string;
  needsAttention: boolean;
  canReplay: boolean;
} {
  const held = Boolean(delivery.documentHoldReason);
  if (held && delivery.status !== "sent" && delivery.status !== "partially_sent") {
    return {
      label: "Held for document review",
      description: "This saved document cannot be sent or replayed. Review the current purchase order and create a new email request.",
      needsAttention: true,
      canReplay: false,
    };
  }
  if (
    delivery.status === "dead_letter"
    && (Boolean(delivery.providerMessageId) || delivery.lastErrorCode === "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT")
  ) {
    return {
      label: "Accepted by provider (history sync needs attention)",
      description: "The email provider accepted the message before local completion failed. Automatic retry and replay are disabled to prevent duplicate purchase orders.",
      needsAttention: true,
      canReplay: false,
    };
  }
  if (delivery.status === "dead_letter" && delivery.lastErrorCode === "PO_EMAIL_REVIEW_REQUIRED") {
    return {
      label: "Purchase order review required",
      description: "Email stopped before sending. Check the current document, approval and access before requesting another email.",
      needsAttention: true,
      canReplay: false,
    };
  }
  if (delivery.status === "dead_letter" && ["SMTP_OUTCOME_UNCERTAIN", "LEASE_EXHAUSTED"].includes(delivery.lastErrorCode ?? "")) {
    return {
      label: "Provider outcome uncertain",
      description: "Provider acceptance could not be confirmed. Check with the supplier or email provider. Replay is disabled to prevent duplicate orders.",
      needsAttention: true,
      canReplay: false,
    };
  }
  const presentations = {
    queued: { label: "Queued", description: "The saved document is waiting for an email attempt.", needsAttention: false, canReplay: false },
    processing: { label: "Sending", description: "An email attempt is in progress. Provider acceptance is not yet recorded.", needsAttention: false, canReplay: false },
    sent: { label: "Accepted by email provider", description: "The email provider accepted the message. Recipient delivery is not confirmed.", needsAttention: false, canReplay: false },
    partially_sent: { label: "Partially accepted by provider", description: "The email provider accepted only some recipients. Review the recorded error before contacting the supplier.", needsAttention: true, canReplay: false },
    dead_letter: { label: "Needs attention", description: "Automatic attempts stopped. Review the recorded error before replaying the saved document.", needsAttention: true, canReplay: true },
  };
  const presentation = presentations[delivery.status];
  return held ? {
    ...presentation,
    description: presentation.description + " This document also has a recorded review hold; it cannot be replayed.",
    needsAttention: true,
    canReplay: false,
  } : presentation;
}
