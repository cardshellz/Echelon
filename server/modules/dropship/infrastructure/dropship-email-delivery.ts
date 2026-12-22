import nodemailer from "nodemailer";
import { sendEmail } from "../../notifications/email-delivery.api";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";
import { assertDropshipSandboxHost } from "../domain/dropship-sandbox-host";
import { DropshipError } from "../domain/errors";

const sender = "sender@stage0.invalid";
const captureTimeoutMs = 3000;

interface DropshipEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export function invalidSandboxEmail(): DropshipError {
  return new DropshipError("DROPSHIP_SANDBOX_EMAIL_INVALID", "Sandbox email capture refused.", { retryable: false });
}

export async function sendDropshipEmail(message: DropshipEmail): Promise<void> {
  if (!requireDropshipSandbox()) {
    await sendEmail(message);
    return;
  }

  // Validate again here: not every caller runs inside the web process.
  assertDropshipSandboxHost(process.env);
  const port = process.env.DROPSHIP_SANDBOX_SMTP_PORT;
  const { to, subject, text, html } = message;
  if (!port || (to !== "vendor-a@stage0.invalid" && to !== "vendor-b@stage0.invalid")
    || typeof subject !== "string" || !subject.trim() || /[\r\n\0]/.test(subject)
    || typeof text !== "string" || typeof html !== "string") {
    throw invalidSandboxEmail();
  }

  try {
    // No inherited SMTP settings, credentials, TLS upgrade or additional envelope recipients.
    const transport = nodemailer.createTransport({
      host: "127.0.0.1", port: Number(port), name: "stage0.invalid",
      secure: false, ignoreTLS: true, disableFileAccess: true, disableUrlAccess: true,
      connectionTimeout: captureTimeoutMs, greetingTimeout: captureTimeoutMs, socketTimeout: captureTimeoutMs,
    });
    const result = await transport.sendMail({
      envelope: { from: sender, to: [to] }, from: sender, to, subject, text, html,
    });
    if (result.accepted.length === 1 && result.accepted[0] === to && result.rejected.length === 0
      && /^250(?: |$)/.test(result.response)) return;
  } catch {
    // SMTP errors can echo addresses or message content into persisted failure logs.
    throw captureFailure();
  }
  throw captureFailure();
}

function captureFailure(): DropshipError {
  return new DropshipError("DROPSHIP_SANDBOX_EMAIL_FAILED", "Local SMTP capture did not confirm delivery.");
}
