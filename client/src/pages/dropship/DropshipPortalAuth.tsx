import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Fingerprint,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import {
  dropshipPortalPath,
  type DropshipAuthEmailStatus,
  useDropshipAuth,
} from "@/lib/dropship-auth";
import { OPS_MEMBERSHIP_URL } from "@/lib/dropship-listing-access";
import { vendorErrorMessage } from "@/lib/dropship-vendor-labels";

type AuthStep = "email" | "returning" | "code" | "password" | "reset-password" | "ineligible";
type PendingAction =
  | "lookup"
  | "sso-handoff"
  | "code-start"
  | "code-complete"
  | "password"
  | "passkey"
  | "reset-start"
  | "reset-complete"
  | null;

export default function DropshipPortalAuth() {
  const [, setLocation] = useLocation();
  const {
    completeBootstrap,
    completePasswordReset,
    exchangeSsoHandoff,
    isAuthenticated,
    loginWithPasskey,
    loginWithPassword,
    lookupAuthEmail,
    passkeysSupported,
    platformPasskeyAvailable,
    startBootstrap,
    startPasswordReset,
  } = useDropshipAuth();
  const [step, setStep] = useState<AuthStep>("email");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [resetPassword, setResetPassword] = useState("");
  const [resetPasswordConfirm, setResetPasswordConfirm] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [emailStatus, setEmailStatus] = useState<DropshipAuthEmailStatus | null>(null);
  const [codeSent, setCodeSent] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const ssoHandledRef = useRef(false);

  useEffect(() => {
    if (isAuthenticated) {
      setLocation(dropshipPortalPath("/home"));
    }
  }, [isAuthenticated, setLocation]);

  useEffect(() => {
    if (ssoHandledRef.current || typeof window === "undefined") {
      return;
    }
    const url = new URL(window.location.href);
    const handoffToken = url.searchParams.get("handoff")?.trim();
    if (!handoffToken) {
      return;
    }
    ssoHandledRef.current = true;
    url.searchParams.delete("handoff");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);

    setPendingAction("sso-handoff");
    setError("");
    setMessage("Signing you in from your Card Shellz account...");
    exchangeSsoHandoff(handoffToken)
      .then(() => {
        setMessage("");
        setLocation(dropshipPortalPath("/home"));
      })
      .catch((caught) => {
        setMessage("");
        setError(vendorErrorMessage(caught));
      })
      .finally(() => {
        setPendingAction(null);
      });
  }, [exchangeSsoHandoff, setLocation]);

  const canUsePasskey = passkeysSupported && emailStatus?.hasPasskey;
  const passkeyLabel = useMemo(
    () => platformPasskeyAvailable ? "Continue with passkey" : "Continue with security key",
    [platformPasskeyAvailable],
  );
  const normalizedEmail = emailValue(email);

  async function run(action: PendingAction, task: () => Promise<void>) {
    setPendingAction(action);
    setError("");
    setMessage("");
    try {
      await task();
    } catch (caught) {
      // The server's message is written for Card Shellz staff; the vendor sees words for its code.
      setError(vendorErrorMessage(caught));
    } finally {
      setPendingAction(null);
    }
  }

  async function sendVerificationCode() {
    await startBootstrap(normalizedEmail);
    setCodeSent(true);
    setVerificationCode("");
    setStep("code");
    setMessage("Verification code sent.");
  }

  function resetToEmail() {
    setStep("email");
    setEmailStatus(null);
    setCodeSent(false);
    setVerificationCode("");
    setPassword("");
    setResetPassword("");
    setResetPasswordConfirm("");
    setMessage("");
    setError("");
  }

  function continueToPortal() {
    setLocation(dropshipPortalPath("/home"));
  }

  async function startResetPassword() {
    await startPasswordReset(normalizedEmail);
    setVerificationCode("");
    setResetPassword("");
    setResetPasswordConfirm("");
    setStep("reset-password");
    setMessage("Password reset code sent.");
  }

  return (
    <main className="min-h-screen bg-zinc-50 text-zinc-950">
      <div className="mx-auto grid min-h-screen w-full max-w-6xl grid-cols-1 lg:grid-cols-[1fr_440px]">
        <section className="hidden border-r border-zinc-200 bg-white px-10 py-12 lg:flex lg:flex-col lg:justify-center">
          <div>
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-md bg-[#C060E0] text-white">
                <ShieldCheck className="h-6 w-6" />
              </div>
              <div>
                <div className="text-lg font-semibold">Card Shellz</div>
                <div className="text-sm text-zinc-500">Dropship Portal</div>
              </div>
            </div>
            <div className="mt-20 max-w-xl">
              <h1 className="text-4xl font-semibold tracking-normal text-zinc-950">
                Secure vendor access for `.ops` members.
              </h1>
              <p className="mt-5 text-base leading-7 text-zinc-600">
                Start with the email on your Card Shellz account. Eligible members can continue with a code, password, or passkey.
              </p>
              <p className="mt-6 text-sm text-zinc-500">
                <Link href={dropshipPortalPath("/privacy")} className="underline hover:text-zinc-700" data-testid="auth-privacy-link">Privacy policy</Link>
              </p>
            </div>
          </div>
        </section>

        <section className="flex items-center justify-center px-4 py-10 sm:px-8">
          <div className="w-full max-w-[440px] rounded-md border border-zinc-200 bg-white p-6 shadow-sm">
            <div className="mb-6 lg:hidden">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-md bg-[#C060E0] text-white">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <div className="text-base font-semibold">Card Shellz</div>
                  <div className="text-xs text-zinc-500">Dropship Portal</div>
                </div>
              </div>
            </div>

            {step !== "email" && (
              <Button
                type="button"
                variant="ghost"
                onClick={resetToEmail}
                className="-ml-2 mb-4 h-9 gap-2 px-2 text-zinc-600"
              >
                <ArrowLeft className="h-4 w-4" />
                Change email
              </Button>
            )}

            <div className="space-y-2">
              <h2 className="text-2xl font-semibold tracking-normal">{headingForStep(step, emailStatus)}</h2>
              <p className="text-sm text-zinc-500">{descriptionForStep(step, normalizedEmail)}</p>
            </div>

            {error && (
              <Alert variant="destructive" className="mt-5">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {message && (
              <Alert className="mt-5 border-emerald-200 bg-emerald-50 text-emerald-900">
                <ShieldCheck className="h-4 w-4" />
                <AlertDescription>{message}</AlertDescription>
              </Alert>
            )}

            {step === "email" && (
              <form
                className="mt-6 space-y-5"
                onSubmit={(event) => {
                  event.preventDefault();
                  run("lookup", async () => {
                    const status = await lookupAuthEmail(normalizedEmail);
                    setEmailStatus(status);
                    if (!status.eligible) {
                      setStep("ineligible");
                      return;
                    }
                    if (status.status === "eligible_returning") {
                      setStep("returning");
                      return;
                    }
                    await sendVerificationCode();
                  });
                }}
              >
                <EmailField email={email} onEmailChange={setEmail} />
                <Button
                  type="submit"
                  disabled={!normalizedEmail || pendingAction === "lookup"}
                  className="h-11 w-full gap-2 bg-[#C060E0] hover:bg-[#a94bc9]"
                >
                  {pendingAction === "lookup" ? "Checking access" : "Continue"}
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </form>
            )}

            {step === "returning" && (
              <div className="mt-6 space-y-3">
                {canUsePasskey && (
                  <Button
                    type="button"
                    disabled={pendingAction === "passkey"}
                    onClick={() => run("passkey", async () => {
                      await loginWithPasskey(normalizedEmail);
                      continueToPortal();
                    })}
                    className="h-11 w-full gap-2 bg-[#C060E0] text-white hover:bg-[#a94bc9]"
                  >
                    <Fingerprint className="h-4 w-4" />
                    {pendingAction === "passkey" ? "Waiting for passkey" : passkeyLabel}
                  </Button>
                )}
                {emailStatus?.hasPassword && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setPassword("");
                      setStep("password");
                    }}
                    className="h-11 w-full gap-2"
                  >
                    <KeyRound className="h-4 w-4" />
                    Continue with password
                  </Button>
                )}
                <Button
                  type="button"
                  variant={emailStatus?.hasPassword || canUsePasskey ? "secondary" : "default"}
                  disabled={pendingAction === "code-start"}
                  onClick={() => run("code-start", sendVerificationCode)}
                  className="h-11 w-full gap-2"
                >
                  <Mail className="h-4 w-4" />
                  {pendingAction === "code-start" ? "Sending code" : "Email me a code"}
                </Button>
              </div>
            )}

            {step === "password" && (
              <form
                className="mt-6 space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  run("password", async () => {
                    await loginWithPassword({ email: normalizedEmail, password });
                    continueToPortal();
                  });
                }}
              >
                <div className="space-y-2">
                  <Label htmlFor="dropship-password">Password</Label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
                    <Input
                      id="dropship-password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      autoComplete="current-password"
                      className="h-11 pl-10"
                    />
                  </div>
                </div>
                <Button
                  type="submit"
                  disabled={!password || pendingAction === "password"}
                  className="h-11 w-full gap-2 bg-[#C060E0] hover:bg-[#a94bc9]"
                >
                  {pendingAction === "password" ? "Signing in" : "Sign in"}
                  <ArrowRight className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={pendingAction === "code-start"}
                  onClick={() => run("code-start", sendVerificationCode)}
                  className="h-10 w-full gap-2"
                >
                  <Mail className="h-4 w-4" />
                  Email me a code instead
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={pendingAction === "reset-start"}
                  onClick={() => run("reset-start", startResetPassword)}
                  className="h-10 w-full gap-2"
                >
                  <KeyRound className="h-4 w-4" />
                  Reset password
                </Button>
              </form>
            )}

            {step === "reset-password" && (
              <div className="mt-6 space-y-4">
                <div className="space-y-2">
                  <Label>Verification code</Label>
                  <InputOTP
                    maxLength={6}
                    value={verificationCode}
                    onChange={setVerificationCode}
                    containerClassName="justify-between"
                  >
                    <InputOTPGroup>
                      {Array.from({ length: 6 }).map((_, index) => (
                        <InputOTPSlot key={index} index={index} className="h-11 w-11 text-base" />
                      ))}
                    </InputOTPGroup>
                  </InputOTP>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="dropship-reset-password">New password</Label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
                    <Input
                      id="dropship-reset-password"
                      type="password"
                      value={resetPassword}
                      onChange={(event) => setResetPassword(event.target.value)}
                      autoComplete="new-password"
                      className="h-11 pl-10"
                    />
                  </div>
                  <p className="text-xs text-zinc-500">Use at least 12 characters with uppercase, lowercase, and a number.</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="dropship-reset-password-confirm">Confirm password</Label>
                  <Input
                    id="dropship-reset-password-confirm"
                    type="password"
                    value={resetPasswordConfirm}
                    onChange={(event) => setResetPasswordConfirm(event.target.value)}
                    autoComplete="new-password"
                    className="h-11"
                  />
                </div>

                <Button
                  type="button"
                  disabled={
                    verificationCode.length !== 6 ||
                    !resetPassword ||
                    resetPassword !== resetPasswordConfirm ||
                    pendingAction === "reset-complete"
                  }
                  onClick={() => run("reset-complete", async () => {
                    await completePasswordReset({
                      email: normalizedEmail,
                      verificationCode,
                      password: resetPassword,
                    });
                    continueToPortal();
                  })}
                  className="h-11 w-full gap-2 bg-[#C060E0] hover:bg-[#a94bc9]"
                >
                  {pendingAction === "reset-complete" ? "Resetting password" : "Reset password"}
                  <ArrowRight className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pendingAction === "reset-start"}
                  onClick={() => run("reset-start", startResetPassword)}
                  className="h-11 w-full gap-2"
                >
                  <Mail className="h-4 w-4" />
                  {pendingAction === "reset-start" ? "Sending code" : "Send another code"}
                </Button>
              </div>
            )}

            {step === "code" && (
              <div className="mt-6 space-y-4">
                <div className="space-y-2">
                  <Label>Verification code</Label>
                  <InputOTP
                    maxLength={6}
                    value={verificationCode}
                    onChange={setVerificationCode}
                    containerClassName="justify-between"
                  >
                    <InputOTPGroup>
                      {Array.from({ length: 6 }).map((_, index) => (
                        <InputOTPSlot key={index} index={index} className="h-11 w-11 text-base" />
                      ))}
                    </InputOTPGroup>
                  </InputOTP>
                </div>
                <Button
                  type="button"
                  disabled={verificationCode.length !== 6 || pendingAction === "code-complete"}
                  onClick={() => run("code-complete", async () => {
                    await completeBootstrap({
                      email: normalizedEmail,
                      verificationCode,
                    });
                    continueToPortal();
                  })}
                  className="h-11 w-full gap-2 bg-[#C060E0] hover:bg-[#a94bc9]"
                >
                  {pendingAction === "code-complete" ? "Verifying" : codeSent ? "Continue" : "Verify code"}
                  <ArrowRight className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pendingAction === "code-start"}
                  onClick={() => run("code-start", sendVerificationCode)}
                  className="h-11 w-full gap-2"
                >
                  <Mail className="h-4 w-4" />
                  {pendingAction === "code-start" ? "Sending code" : "Send another code"}
                </Button>
              </div>
            )}

            {step === "ineligible" && (
              <div className="mt-6 space-y-3">
                <div className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
                  This email is not currently authorized for `.ops` dropship access. If you just subscribed, wait a few seconds and check again.
                </div>
                <Button asChild className="h-11 w-full gap-2 bg-[#C060E0] text-white hover:bg-[#a94bc9]">
                  <a href={OPS_MEMBERSHIP_URL} target="_blank" rel="noreferrer">
                    Sign up for .ops
                    <ExternalLink className="h-4 w-4" />
                  </a>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!normalizedEmail || pendingAction === "lookup"}
                  data-testid="auth-recheck-access"
                  onClick={() => run("lookup", async () => {
                    const status = await lookupAuthEmail(normalizedEmail);
                    setEmailStatus(status);
                    if (!status.eligible) return;
                    if (status.status === "eligible_returning") {
                      setStep("returning");
                      return;
                    }
                    await sendVerificationCode();
                  })}
                  className="h-11 w-full gap-2"
                >
                  {pendingAction === "lookup" ? "Checking access" : "Just subscribed? Check again"}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}

function EmailField({
  email,
  onEmailChange,
}: {
  email: string;
  onEmailChange: (email: string) => void;
}) {
  return (
    <div className="space-y-3">
      <Label htmlFor="dropship-email">Card Shellz email</Label>
      <div className="relative">
        <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
        <Input
          id="dropship-email"
          type="email"
          value={email}
          onChange={(event) => onEmailChange(event.target.value)}
          autoComplete="email webauthn"
          className="h-11 pl-10"
        />
      </div>
    </div>
  );
}

function headingForStep(step: AuthStep, status: DropshipAuthEmailStatus | null): string {
  if (step === "returning") return "Welcome back";
  if (step === "code") return status?.status === "eligible_new" ? "Verify your email" : "Check your email";
  if (step === "password") return "Enter password";
  if (step === "reset-password") return "Reset password";
  if (step === "ineligible") return ".ops access required";
  return "Sign in";
}

function descriptionForStep(step: AuthStep, email: string): string {
  if (step === "returning") return email;
  if (step === "code") return `Enter the 6-digit code sent to ${email}.`;
  if (step === "password") return email;
  if (step === "reset-password") return `Enter the code sent to ${email}, then choose a new password.`;
  if (step === "ineligible") return "Use an eligible account email or upgrade to continue.";
  return "Use the email on your Card Shellz customer account.";
}

function emailValue(email: string): string {
  return email.trim().toLowerCase();
}
