import { format, parseISO } from "date-fns";
import { MoneyInputError, readIntegerCents, sumCents } from "@shared/money-read";

/** A missing purchase amount cannot be counted as zero when aggregating drafts
 * or open orders. Keep the display usable if a legacy integer is unreadable. */
export function purchaseTotalCents(values: readonly unknown[]): number | null {
  try {
    return sumCents(values.map(value => readIntegerCents(value, "purchase amount", true)), "purchase total", true);
  } catch (error) {
    if (error instanceof MoneyInputError) return null;
    throw error;
  }
}

export function formatPurchaseCents(value: unknown): string {
  return formatWorkspaceMoney(purchaseTotalCents([value]), "USD");
}

/** Keep null distinct from a recorded zero and preserve signed credit amounts. */
export function formatWorkspaceMoney(cents: number | null, currency: string | null): string {
  if (cents === null) return "Not recorded";
  if (!Number.isSafeInteger(cents)) throw new RangeError("Workspace money must be safe integer cents.");
  const amount = BigInt(cents);
  const absolute = amount < BigInt(0) ? -amount : amount;
  const dollars = (absolute / BigInt(100)).toLocaleString("en-US");
  const fraction = (absolute % BigInt(100)).toString().padStart(2, "0");
  const numeric = `${amount < BigInt(0) ? "-" : ""}${dollars}.${fraction}`;
  if (currency === "USD") return `${amount < BigInt(0) ? "-" : ""}$${dollars}.${fraction}`;
  return `${numeric} ${currency?.trim() || "(currency not recorded)"}`;
}

export function formatWorkspaceDate(value: string | null): string {
  if (value === null) return "Not recorded";
  const date = parseISO(value);
  return Number.isFinite(date.getTime()) ? format(date, "MMM d, yyyy") : "Date unavailable";
}

export function formatWorkspaceStatus(value: string | null): string {
  if (!value) return "Not recorded";
  return value.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
}

/** Mills are integer 1/10000-dollar amounts; never round a lot unit to cents. */
export function formatWorkspaceMills(mills: number | null, currency: string | null, digits: 4 | 5 = 4): string {
  if (mills === null) return "Not recorded";
  if (!Number.isSafeInteger(mills)) throw new RangeError("Workspace money must be safe integer mills.");
  const amount = BigInt(mills);
  const absolute = amount < BigInt(0) ? -amount : amount;
  const whole = (absolute / BigInt(10000)).toLocaleString("en-US");
  const fraction = (absolute % BigInt(10000)).toString().padStart(4, "0").padEnd(digits, "0");
  const sign = amount < BigInt(0) ? "-" : "";
  return currency === "USD" ? `${sign}$${whole}.${fraction}` : `${sign}${whole}.${fraction} ${currency?.trim() || "(currency not recorded)"}`;
}
