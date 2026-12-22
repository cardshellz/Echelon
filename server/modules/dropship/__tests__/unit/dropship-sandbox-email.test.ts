import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SmtpDropshipAuthEmailSender } from "../../infrastructure/dropship-auth-email.sender";
import { SmtpDropshipNotificationEmailSender } from "../../infrastructure/dropship-notification-email.sender";

const smtp = vi.hoisted(() => ({ transport: vi.fn(), send: vi.fn(), generic: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: smtp.transport } }));
vi.mock("../../../notifications/email-delivery.api", () => ({ sendEmail: smtp.generic }));

const vendorA = "vendor-a@stage0.invalid";
const vendorB = "vendor-b@stage0.invalid";
const sender = "sender@stage0.invalid";
const portKey = "DROPSHIP_SANDBOX_SMTP_PORT";
const auth = new SmtpDropshipAuthEmailSender();
const notices = new SmtpDropshipNotificationEmailSender();
const challenge = {
  toEmail: vendorA, code: "001234", action: "connect_store", expiresAt: new Date("2026-12-22T12:00:00Z"),
} as const;
const notice = { toEmail: vendorB, title: "Notice", message: "Fixture", eventType: "test", payload: {} };

describe("Dropship loopback email capture", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    smtp.transport.mockReturnValue({ sendMail: smtp.send });
    vi.stubEnv("ECHELON_TEST_DATABASE_URL", undefined);
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", "https://echelon.fixture.test");
    vi.stubEnv("DATABASE_URL", "postgresql://echelon:" + "a".repeat(64) + "@127.0.0.1:41234/echelon");
    vi.stubEnv("SERVER_HOST", "127.0.0.1");
    vi.stubEnv("PORT", "0");
    vi.stubEnv("DISABLE_SCHEDULERS", "true");
    vi.stubEnv(portKey, "41025");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("uses one fixed envelope per message and never passes credentials or extra recipients", async () => {
    for (const to of [vendorA, vendorB]) {
      smtp.send.mockResolvedValue({ accepted: [to], rejected: [], response: "250 Captured" });
      await auth.sendVerificationCode({ ...challenge, toEmail: to });
      await notices.send({ ...notice, toEmail: to });
    }
    expect(smtp.transport).toHaveBeenCalledTimes(4);
    for (const [options] of smtp.transport.mock.calls) {
      expect(options).toMatchObject({ host: "127.0.0.1", port: 41025, secure: false, ignoreTLS: true });
      expect(options).not.toHaveProperty("auth");
    }
    expect(smtp.send.mock.calls.map(([mail]) => mail.envelope)).toEqual(
      [vendorA, vendorA, vendorB, vendorB].map(to => ({ from: sender, to: [to] })),
    );
    expect(smtp.generic).not.toHaveBeenCalled();
  });

  it.each([
    [portKey, undefined], ["SMTP_HOST", "127.0.0.1"], ["SMTP_FROM", sender], ["MAIL_URL", "override"],
    ["DROPSHIP_SANDBOX_SMTP_HOST", "127.0.0.1"], ["DROPSHIP_SANDBOX_SMTP_TO", vendorB],
    ["DROPSHIP_REQUIRE_SANDBOX", "false"], ["DROPSHIP_REQUIRE_SANDBOX", undefined],
  ] as const)("stops both senders on missing or conflicting %s", async (name, value) => {
    if (name === "DROPSHIP_REQUIRE_SANDBOX") vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", undefined);
    vi.stubEnv(name, value);
    await expect(auth.sendVerificationCode(challenge)).rejects.toThrow();
    await expect(notices.send(notice)).rejects.toThrow();
    expect(smtp.transport).not.toHaveBeenCalled();
    expect(smtp.generic).not.toHaveBeenCalled();
  });

  it("rejects malformed codes, headers and non-exact recipients before connecting", async () => {
    for (const toEmail of ["", "someone@example.test", vendorA.toUpperCase(), " " + vendorA,
      vendorA + "," + vendorB, vendorA + "\r\nBcc: " + vendorB, "<" + vendorB + ">"]) {
      await expect(auth.sendVerificationCode({ ...challenge, toEmail })).rejects.toThrow();
      await expect(notices.send({ ...notice, toEmail })).rejects.toThrow();
    }
    await expect(auth.sendVerificationCode({ ...challenge, code: "1234" })).rejects.toThrow();
    await expect(notices.send({ ...notice, title: "Test\r\nCc: " + vendorA })).rejects.toThrow();
    expect(smtp.transport).not.toHaveBeenCalled();
    expect(smtp.generic).not.toHaveBeenCalled();
  });

  it("requires positive acceptance for exactly the intended address and redacts SMTP errors", async () => {
    smtp.send.mockRejectedValueOnce(new Error(vendorA + " " + challenge.code))
      .mockResolvedValueOnce({ accepted: [vendorB], rejected: [], response: "250 OK" })
      .mockResolvedValueOnce({ accepted: [vendorA], rejected: [vendorB], response: "250 OK" })
      .mockResolvedValueOnce({ accepted: [vendorA], rejected: [], response: "550 refused" });
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(auth.sendVerificationCode(challenge)).rejects.toMatchObject({
        code: "DROPSHIP_SANDBOX_EMAIL_FAILED", message: "Local SMTP capture did not confirm delivery.",
      });
    }
    expect(smtp.generic).not.toHaveBeenCalled();
  });

  it("preserves ordinary email delivery without sandbox settings", async () => {
    for (const name of [portKey, "DROPSHIP_REQUIRE_SANDBOX", "DROPSHIP_SANDBOX_ORIGIN"]) vi.stubEnv(name, undefined);
    await auth.sendVerificationCode({ ...challenge, toEmail: "ordinary@example.test" });
    await notices.send({ ...notice, toEmail: "ordinary@example.test" });
    expect(smtp.generic).toHaveBeenCalledTimes(2);
    expect(smtp.transport).not.toHaveBeenCalled();
  });
});
