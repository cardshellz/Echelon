import { formatHoldDeadline } from "@/lib/dropship-payment-holds";

export function PaymentHoldDeadline({ date }: { date: string | null | undefined }) {
  const deadline = formatHoldDeadline(date);
  if (!deadline || !date) return null;
  return <time dateTime={date} className="block text-xs">Deadline {deadline}</time>;
}
