export type IdentityMapping = {
  betterAuthUserId: string;
  fusionId: string;
  wixMemberId: string;
  status: "ACTIVE" | "REVOKED";
};

export async function getActiveIdentityMapping(db: D1Database, betterAuthUserId: string): Promise<IdentityMapping | undefined> {
  const row = await db.prepare(
    `SELECT better_auth_user_id AS betterAuthUserId,
            fusion_id AS fusionId,
            wix_member_id AS wixMemberId,
            status
       FROM better_auth_identity_mapping
      WHERE better_auth_user_id = ?1
        AND status = 'ACTIVE'
      LIMIT 1`,
  ).bind(betterAuthUserId).first<IdentityMapping>();
  return row ?? undefined;
}

export async function getActiveIdentityMappingByWixMemberId(db: D1Database, wixMemberId: string): Promise<{ betterAuthUserId: string; wixMemberId: string } | undefined> {
  const memberId = String(wixMemberId ?? "").trim();
  if (!memberId) return undefined;
  const result = await db.prepare(
    `SELECT m.better_auth_user_id AS betterAuthUserId,
            m.wix_member_id AS wixMemberId
       FROM better_auth_identity_mapping m
       JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
       JOIN user u ON u.id = m.better_auth_user_id
      WHERE m.wix_member_id = ?1
        AND m.status = 'ACTIVE'
        AND s.status = 'ACTIVE'
      LIMIT 2`,
  ).bind(memberId).all<{ betterAuthUserId: string; wixMemberId: string }>();
  const rows = result.results ?? [];
  if (rows.length !== 1 || rows[0].wixMemberId !== memberId || !rows[0].betterAuthUserId) return undefined;
  return rows[0];
}
