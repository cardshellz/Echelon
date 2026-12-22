import type { Pool, PoolClient } from "pg";
import { DropshipError } from "../domain/errors";
import { shopifyDomain } from "./dropship-shopify-admin";

// OAuth acquisition and refresh both replace a shop's current grant. Use the
// domain before a store row exists and keep the lock through the vault commit.
export async function withShopifyGrantTransaction<T>(
  pool: Pick<Pool, "connect">,
  domain: string | null,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!shopifyDomain.safeParse(domain).success) {
    throw new DropshipError("DROPSHIP_INVALID_SHOP_DOMAIN", "Invalid Shopify store domain.", { retryable: false });
  }
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('dropship_shopify_oauth'), hashtext($1))", [domain]);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    if ((error as { code?: string } | null)?.code === "55P03") {
      throw new DropshipError("DROPSHIP_SHOPIFY_GRANT_BUSY", "Shopify authorization is already in progress.", { retryable: true });
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
