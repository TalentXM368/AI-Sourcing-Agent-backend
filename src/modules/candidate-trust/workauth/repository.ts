import type { Pool } from 'pg';
import type { CbpResult, ClaimedStatus, WorkAuthView } from '../types.js';

/**
 * Work authorization, light version: the claimed visa status and what the recruiter
 * found on the official CBP I-94 website. No documents, passport numbers or dates of
 * birth are stored.
 */

export const CLAIMED_STATUS_LABEL: Record<ClaimedStatus, string> = {
  us_citizen: 'US Citizen', green_card: 'Green Card', gc_ead: 'GC-EAD (green card pending)', h1b: 'H-1B', h4_ead: 'H-4 EAD',
  l1: 'L-1', l2: 'L-2', f1_opt: 'F-1 OPT', f1_stem_opt: 'F-1 STEM OPT', f1_cpt: 'F-1 CPT', tn: 'TN', e3: 'E-3', j1: 'J-1',
  o1: 'O-1', other: 'Other',
};

/** US citizens and Green Card holders don't need an I-94 to work. */
export function i94NotNeeded(s: ClaimedStatus | null | undefined): boolean {
  return s === 'us_citizen' || s === 'green_card';
}

interface Row {
  candidate_id: string; claimed_status: ClaimedStatus | null; cbp_result: CbpResult | null; cbp_notes: string | null;
  cbp_verified_at: Date | null; verifier: string | null;
}

/** Work-authorization views for these candidates (only those with a claimed status or a CBP result). */
export async function loadWorkAuth(pool: Pool, ids: string[]): Promise<Map<string, WorkAuthView>> {
  const out = new Map<string, WorkAuthView>();
  if (!ids.length) return out;
  const { rows } = await pool.query<Row>(
    `SELECT w.candidate_id, w.claimed_status, w.cbp_result, w.cbp_notes, w.cbp_verified_at,
            nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS verifier
     FROM trust_work_auth w LEFT JOIN users u ON u.id = w.cbp_verified_by
     WHERE w.candidate_id = ANY($1::uuid[]) AND (w.claimed_status IS NOT NULL OR w.cbp_result IS NOT NULL)`,
    [ids],
  );
  for (const r of rows) {
    out.set(r.candidate_id, {
      claimedStatus: r.claimed_status,
      cbp: {
        result: r.cbp_result, notes: r.cbp_notes,
        verifiedAt: r.cbp_verified_at ? new Date(r.cbp_verified_at).toISOString() : null, verifiedBy: r.verifier,
      },
    });
  }
  return out;
}

export async function saveClaimedStatus(pool: Pool, candidateId: string, orgId: string | null, status: ClaimedStatus | null, userId: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO trust_work_auth (candidate_id, organization_id, claimed_status, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (candidate_id) DO UPDATE SET claimed_status = EXCLUDED.claimed_status, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [candidateId, orgId, status, userId],
  );
}

export async function saveCbpResult(
  pool: Pool, candidateId: string, orgId: string | null, result: CbpResult | null, notes: string | null, userId: string | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO trust_work_auth (candidate_id, organization_id) VALUES ($1, $2) ON CONFLICT (candidate_id) DO NOTHING`,
    [candidateId, orgId],
  );
  await pool.query(
    `UPDATE trust_work_auth SET cbp_result = $2, cbp_notes = $3, cbp_verified_by = $4,
       cbp_verified_at = CASE WHEN $2::text IS NULL THEN NULL ELSE NOW() END, updated_at = NOW() WHERE candidate_id = $1`,
    [candidateId, result, result ? notes : null, result ? userId : null],
  );
}

/** Removes the work-authorization record of these candidates. */
export async function clearWorkAuth(pool: Pool, candidateIds: string[]): Promise<void> {
  if (!candidateIds.length) return;
  await pool.query(`DELETE FROM trust_work_auth WHERE candidate_id = ANY($1::uuid[])`, [candidateIds]);
}

export async function logAccess(pool: Pool, candidateId: string, userId: string | null, action: string, detail?: string): Promise<void> {
  await pool.query(`INSERT INTO trust_access_log (candidate_id, user_id, action, detail) VALUES ($1, $2, $3, $4)`, [candidateId, userId, action, detail ?? null])
    .catch(err => console.error('[trust] access log failed:', String(err)));
}
