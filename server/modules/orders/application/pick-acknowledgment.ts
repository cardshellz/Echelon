/** Give fast inline follow-ups a chance to finish, but never make the gun wait
 * on slow replenishment after its physical receipt is durable. */
const PICK_FOLLOWUP_ACK_BUDGET_MS = 1_000;

export async function waitForPickFollowup<T>(delivery: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      delivery,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), PICK_FOLLOWUP_ACK_BUDGET_MS); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
