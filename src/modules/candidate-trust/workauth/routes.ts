import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { pool } from '../../../db/index.js';
import { runTrustCheck } from '../service.js';
import type { ClaimedStatus } from '../types.js';
import { CLAIMED_STATUS_LABEL, clearWorkAuth, loadWorkAuth, logAccess, saveCbpResult, saveClaimedStatus } from './repository.js';

/**
 * Work authorization (light version), mounted inside /api/trust behind login.
 * The recruiter checks the I-94 on the official CBP website and records the result here.
 */
export const workAuthRouter = Router();

const CLAIMED = Object.keys(CLAIMED_STATUS_LABEL) as [ClaimedStatus, ...ClaimedStatus[]];

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof z.ZodError) { res.status(400).json({ error: 'Validation failed', details: err.errors }); return; }
  if (/relation "trust_(work_auth|access_log)"/.test(String(err))) {
    res.status(503).json({ error: 'Work authorization checks are not set up yet (run the trust migration).' });
    return;
  }
  console.error(`[trust/workauth] ${what} failed:`, err);
  res.status(500).json({ error: `Failed to ${what}` });
}

interface Cand { id: string; organization_id: string | null }

async function candidateFor(req: Request): Promise<Cand | null> {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return null;
  const { rows } = await pool.query<Cand>(
    `SELECT id, organization_id FROM candidates WHERE id = $1
       AND (organization_id IS NOT DISTINCT FROM $2::uuid OR organization_id IS NULL)`,
    [id.data, req.auth?.organizationId ?? null],
  );
  return rows[0] ?? null;
}

/** Re-runs the checks after a change; never fails the request. */
async function recheck(candidateId: string, userId: string | null) {
  try {
    return await runTrustCheck(pool, [candidateId], { trigger: 'manual', requestedBy: userId });
  } catch (err) {
    console.error('[trust/workauth] re-check failed:', String(err).slice(0, 300));
    return null;
  }
}

async function state(candidateId: string) {
  return { workAuth: (await loadWorkAuth(pool, [candidateId])).get(candidateId) ?? null };
}

workAuthRouter.get('/candidates/:id/work-auth', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    res.json(await state(c.id));
  } catch (err) { fail(res, err, 'load work authorization'); }
});

const StatusSchema = z.object({ claimedStatus: z.enum(CLAIMED).nullable() });

workAuthRouter.put('/candidates/:id/work-auth', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const body = StatusSchema.parse(req.body ?? {});
    await saveClaimedStatus(pool, c.id, c.organization_id, body.claimedStatus, req.auth?.id ?? null);
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await state(c.id)), summary });
  } catch (err) { fail(res, err, 'save claimed status'); }
});

const CbpSchema = z.object({ result: z.enum(['match', 'mismatch', 'not_found']).nullable(), notes: z.string().trim().max(1000).nullish() });

workAuthRouter.post('/candidates/:id/work-auth/cbp', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const body = CbpSchema.parse(req.body ?? {});
    await saveCbpResult(pool, c.id, c.organization_id, body.result, body.notes || null, req.auth?.id ?? null);
    await logAccess(pool, c.id, req.auth?.id ?? null, 'cbp_result', body.result ?? 'cleared');
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await state(c.id)), summary });
  } catch (err) { fail(res, err, 'save CBP result'); }
});

workAuthRouter.delete('/candidates/:id/work-auth', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    await clearWorkAuth(pool, [c.id]);
    await logAccess(pool, c.id, req.auth?.id ?? null, 'clear_work_auth');
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await state(c.id)), summary });
  } catch (err) { fail(res, err, 'clear work authorization'); }
});
