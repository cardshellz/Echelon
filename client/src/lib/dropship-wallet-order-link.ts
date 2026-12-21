import { parseIntakeId } from "../../../shared/dropship/wallet-order-link";

export function orderIntakeIdFromSearch(search: string): number | null {
  const ids = new URLSearchParams(search).getAll("intakeId");
  return ids.length === 1 ? parseIntakeId(ids[0]) : null;
}
