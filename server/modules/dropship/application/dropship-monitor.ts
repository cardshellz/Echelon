import { z } from "zod";

const nonnegativeInteger = z.number().int().safe().nonnegative();
const monitorFacts = z.object({
  oldestDueAt: z.date().nullable(),
  oldestPollAt: z.date().nullable(),
  unpolledStores: nonnegativeInteger,
  uncertainPayments: nonnegativeInteger,
}).strict();

export const dropshipMonitorSnapshot = z.object({
  version: z.literal(1),
  observedAtMs: nonnegativeInteger,
  oldestDueOrderAgeMs: nonnegativeInteger.nullable(),
  oldestPollAgeMs: nonnegativeInteger.nullable(),
  unpolledStores: nonnegativeInteger,
  uncertainPayments: nonnegativeInteger.nullable(),
}).strict();

export type DropshipMonitorSnapshot = z.infer<typeof dropshipMonitorSnapshot>;
export type DropshipMonitorFacts = z.infer<typeof monitorFacts>;

export interface DropshipMonitorReader {
  read(observedAt: Date): Promise<DropshipMonitorFacts>;
}

export async function observeDropship(
  reader: DropshipMonitorReader,
  now: () => Date,
): Promise<DropshipMonitorSnapshot> {
  const observedAt = z.date().parse(now());
  const observedAtMs = observedAt.getTime();
  const facts = monitorFacts.parse(await reader.read(observedAt));
  // A negative age is an invalid observation. Never turn clock skew into a healthy zero.
  return dropshipMonitorSnapshot.parse({
    version: 1,
    observedAtMs,
    oldestDueOrderAgeMs: facts.oldestDueAt === null ? null : observedAtMs - facts.oldestDueAt.getTime(),
    oldestPollAgeMs: facts.oldestPollAt === null ? null : observedAtMs - facts.oldestPollAt.getTime(),
    unpolledStores: facts.unpolledStores,
    // This signal covers auto-reloads only. A pending ACH is not evidence of a lost response.
    uncertainPayments: facts.uncertainPayments,
  });
}
