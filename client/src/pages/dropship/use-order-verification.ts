import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isDropshipSensitiveProofActive, useDropshipAuth } from "@/lib/dropship-auth";
import { DropshipApiError } from "@/lib/dropship-ops-surface";
import { vendorErrorMessage } from "@/lib/dropship-vendor-labels";

type Operation = "accept" | "reject";
export type PendingOrderAction = Operation | `${Operation}-${"send-code" | "verify-code" | "passkey-proof"}` | null;

interface Challenge {
  operation: Operation;
  intakeId: number;
  expiresAt: number;
}

const action = "high_risk_order_acceptance";
const verificationCodePattern = /^\d{6}$/;

export function useOrderVerification(readTime: () => number = Date.now) {
  const { principal, sensitiveProofs, startEmailStepUp, verifyEmailStepUp, verifyPasskeyStepUp } = useDropshipAuth();
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [verificationCode, setVerificationCode] = useState("");
  const [expired, setExpired] = useState(false);
  const [pendingOrderAction, setPendingOrderAction] = useState<PendingOrderAction>(null);
  const [actingIntakeId, setActingIntakeId] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const busy = useRef(false);
  const mounted = useRef(false);
  const refusedProof = useRef<string | null>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!challenge) return;
    const expire = () => {
      if (readTime() >= challenge.expiresAt) {
        setExpired(true);
        setVerificationCode("");
      }
    };
    const timer = window.setTimeout(expire, Math.max(0, challenge.expiresAt - readTime()));
    document.addEventListener("visibilitychange", expire);
    window.addEventListener("focus", expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
      window.removeEventListener("focus", expire);
    };
  }, [challenge, readTime]);

  function clearChallenge() {
    setChallenge(null);
    setVerificationCode("");
    setExpired(false);
    setError("");
    setMessage("");
  }

  // Keep one synchronous lock from the initial click through proof and write.
  // A proof is session-wide, but the pending user gesture belongs to one order.
  async function runOrderAction(operation: Operation, intakeId: number, submit?: () => Promise<void>) {
    if (busy.current || !mounted.current || !principal) return;
    if (challenge && (challenge.intakeId !== intakeId || challenge.operation !== operation)) return;
    if (!Number.isSafeInteger(intakeId) || intakeId <= 0) {
      setError("Reload your orders and try again.");
      return;
    }
    busy.current = true;
    setActingIntakeId(intakeId);
    setError("");
    setMessage("");
    let proof = sensitiveProofs[action];
    try {
      const active = proof?.expiresAt !== refusedProof.current &&
        isDropshipSensitiveProofActive({ principal, action, proof, now: readTime() });
      if (!active && principal.hasPasskey) {
        setPendingOrderAction(`${operation}-passkey-proof`);
        proof = await verifyPasskeyStepUp(action);
      } else if (!active && (!challenge || !submit)) {
        setPendingOrderAction(`${operation}-send-code`);
        setVerificationCode("");
        const expiresAt = await startEmailStepUp(action);
        if (expiresAt === null) {
          setError("We couldn't start verification. Reload the page and try again.");
          return;
        }
        setChallenge({ operation, intakeId, expiresAt });
        setExpired(expiresAt <= readTime());
        return;
      } else if (!active && challenge) {
        if (challenge.expiresAt <= readTime()) {
          setExpired(true);
          setVerificationCode("");
          return;
        }
        if (!verificationCodePattern.test(verificationCode)) {
          setError("Enter the six-digit verification code.");
          return;
        }
        setPendingOrderAction(`${operation}-verify-code`);
        proof = await verifyEmailStepUp({ action, verificationCode });
      }
      if (!mounted.current) return;
      clearChallenge();
      if (!isDropshipSensitiveProofActive({ principal, action, proof, now: readTime() })) {
        setError("Verification expired. Try again.");
        return;
      }
      if (!submit) return;
      setPendingOrderAction(operation);
      await submit();
    } catch (caught) {
      if (caught instanceof DropshipApiError &&
        (caught.code === "DROPSHIP_STEP_UP_REQUIRED" || caught.code === "DROPSHIP_STEP_UP_METHOD_REQUIRED")) {
        refusedProof.current = proof?.expiresAt ?? null;
      }
      setVerificationCode("");
      setError(vendorErrorMessage(caught));
    } finally {
      busy.current = false;
      setPendingOrderAction(null);
      setActingIntakeId(null);
    }
  }

  return {
    challenge, verificationCode, setVerificationCode, expired, pendingOrderAction, actingIntakeId,
    codeReady: !expired && verificationCodePattern.test(verificationCode),
    message, setMessage, error, clearChallenge, runOrderAction,
  };
}
