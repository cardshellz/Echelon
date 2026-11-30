import type { Pool } from "pg";
import { pool as defaultPool } from "../../../db";
import type {
  DropshipEntitlementPort,
  DropshipEntitlementSnapshot,
  DropshipIdentityPort,
  DropshipMemberIdentity,
} from "../application";
import type { DropshipClock } from "../application/dropship-ports";
import { normalizeCardShellzEmail } from "../domain/auth";
import { PgShellzClubMembershipReader } from "./shellz-club-membership.reader";

export class ShellzClubEntitlementAdapter implements DropshipIdentityPort, DropshipEntitlementPort {
  private readonly reader: PgShellzClubMembershipReader;

  constructor(
    private readonly dbPool: Pool = defaultPool,
    clock?: DropshipClock,
  ) {
    this.reader = new PgShellzClubMembershipReader(dbPool, clock);
  }

  async resolveMemberByCardShellzEmail(email: string): Promise<DropshipMemberIdentity | null> {
    return this.reader.resolveMemberByCardShellzEmail(email);
  }

  async getEntitlementByMemberId(memberId: string): Promise<DropshipEntitlementSnapshot | null> {
    return this.reader.getEntitlementByMemberId(memberId);
  }

  async upsertAuthIdentity(input: {
    memberId: string;
    cardShellzEmail: string;
    verifiedAt: Date;
  }): Promise<number> {
    const normalizedEmail = normalizeCardShellzEmail(input.cardShellzEmail);
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<{ id: number }>(
        `INSERT INTO dropship.dropship_auth_identities
          (member_id, primary_email, last_card_shellz_proof_at, created_at, updated_at)
         VALUES ($1, $2, $3, $3, $3)
         ON CONFLICT (member_id) DO UPDATE
           SET primary_email = EXCLUDED.primary_email,
               last_card_shellz_proof_at = EXCLUDED.last_card_shellz_proof_at,
               updated_at = EXCLUDED.updated_at
         RETURNING id`,
        [input.memberId, normalizedEmail, input.verifiedAt],
      );
      return result.rows[0].id;
    } finally {
      client.release();
    }
  }
}
