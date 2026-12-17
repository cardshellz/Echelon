import { eq } from "drizzle-orm";
import { inboundFreightCosts, type InsertInboundFreightCost } from "@shared/schema";
import type { AmendmentTransaction } from "./po-quantity-amendment.repository";

/** Both the shipment editor and a reviewed AP amendment persist through this
 * writer. The caller holds the graph and shipment locks and supplies its clock. */
export async function createShipmentCharge(tx: Pick<AmendmentTransaction, "insert">, data: InsertInboundFreightCost, at: Date) {
  const [charge] = await tx.insert(inboundFreightCosts).values({ ...data, createdAt: at, updatedAt: at }).returning();
  return charge;
}

export async function changeShipmentCharge(tx: Pick<AmendmentTransaction, "update">, id: number,
  updates: Partial<InsertInboundFreightCost>, at: Date) {
  const [charge] = await tx.update(inboundFreightCosts).set({ ...updates, updatedAt: at })
    .where(eq(inboundFreightCosts.id, id)).returning();
  return charge ?? null;
}
