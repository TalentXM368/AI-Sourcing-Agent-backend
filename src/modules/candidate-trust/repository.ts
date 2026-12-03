import { createHash, randomUUID } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import type { WorkHistoryEntry } from '../../types.js';
import { MAX_CONTENT_LINE_SPREAD, TRUST_RULE_VERSION } from './constants.js';
import { IdentityIndex, identityKeys } from './engine/identity-index.js';
import { contentLineHashes, extractClaimedYears, stackoverflowUserId } from './utils/normalize.js';
import { findTemplatePhrases } from './utils/placeholders.js';
import type { CandidateTrustResult, JobRef, ResumeSnapshot, TrustCandidate, TrustSection } from './types.js';

export type TrustTrigger = 'saved' | 'upload' | 'manual' | 'nightly';

interface CandidateRow {
  id: string;
  organization_id: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  linkedin_url: string | null;
  github_url: string | null;
  portfolio_url: string | null;
  skills: unknown;
  location: string | null;
  work_history: unknown;
  data_quality_score: number | null;
  experience_years: number | null;
  text_hash: string | null;
  raw_text: string | null;
  parse_status: string;
  updated_at: Date;
}

function asWorkHistory(v: unknown): WorkHistoryEntry[] {
  return Array.isArray(v) ? (v.filter(x => x && typeof x === 'object') as WorkHistoryEntry[]) : [];
}

export function toTrustCandidate(row: Omit<CandidateRow, 'parse_status' | 'updated_at' | 'experience_years'> & { experience_years?: number | null }): TrustCandidate {
  const workHistory = asWorkHistory(row.work_history);
  const lines: string[] = [];
  for (const w of workHistory) {
    if (w.description) lines.push(...w.description.split(/(?<=[.!?])\s+/));
    if (Array.isArray(w.achievements)) lines.push(...w.achievements.filter(a => typeof a === 'string'));
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    linkedinUrl: row.linkedin_url,
    // The parser sometimes misses the GitHub link; fall back to the first one in the text.
    githubUrl: row.github_url ?? row.raw_text?.match(/https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9-]{1,39}(?![A-Za-z0-9-])/)?.[0] ?? null,
    location: row.location,
    workHistory,
    dataQualityScore: row.data_quality_score,
    textHash: row.text_hash,
    claimedYears: extractClaimedYears(row.raw_text),
    contentHashes: contentLineHashes(lines),
    templatePhrases: findTemplatePhrases([row.raw_text ?? '', ...lines].join('\n')),
    skills: (Array.isArray(row.skills) ? row.skills : [])
      .map((s: any) => (typeof s === 'string' ? s : s?.name))
      .filter((s: unknown): s is string => typeof s === 'string')
      .map(s => s.toLowerCase().trim()),
    stackoverflowId: stackoverflowUserId(row.portfolio_url, row.linkedin_url, row.github_url, row.raw_text),
  };
}

/** Columns for checks. `textLimit` caps how much resume text is loaded (more for the candidates being checked). */
function candidateColumns(textLimit: number): string {
  return `
  id, organization_id, name, email, phone, linkedin_url, github_url, portfolio_url, skills, location, work_history, data_quality_score,
  experience_years, parse_status, updated_at,
  CASE WHEN length(coalesce(raw_text, '')) >= 200 THEN md5(raw_text) END AS text_hash,
  left(raw_text, ${Math.floor(textLimit)}) AS raw_text`;
}
const CANDIDATE_COLUMNS = candidateColumns(6000);

/** All comparison keys of one candidate, as (kind, value) rows for candidate_fingerprints. */
export function fingerprintRows(c: TrustCandidate): Array<{ kind: string; value: string }> {
  const rows = Object.entries(identityKeys(c)).map(([kind, value]) => ({ kind, value: value as string }));
  for (const h of c.contentHashes) rows.push({ kind: 'line', value: h });
  return rows;
}

export async function loadCandidates(pool: Pool, ids: string[], textLimit = 6000): Promise<CandidateRow[]> {
  if (!ids.length) return [];
  const { rows } = await pool.query<CandidateRow>(`SELECT ${candidateColumns(textLimit)} FROM candidates WHERE id = ANY($1::uuid[])`, [ids]);
  return rows;
}

// ─── Job descriptions to compare against ─────────────────────

interface JobRow {
  candidate_id: string; id: string; role: string; company: string | null; required_skills: string[] | null;
  experience_min: number | null; description: string | null; raw_text: string | null;
}

function toJobRef(r: JobRow, source: JobRef['source']): JobRef {
  return {
    id: r.id, role: r.role, company: r.company, requiredSkills: r.required_skills ?? [], experienceMin: r.experience_min,
    text: [r.description, r.raw_text].filter(Boolean).join('\n').slice(0, 20000) || (r.required_skills ?? []).join('\n'),
    source,
  };
}

const JOB_COLUMNS = `j.id, j.role, j.company, j.required_skills, j.experience_min, j.description, j.raw_text`;
const MAX_JOBS_PER_CANDIDATE = 3;

/**
 * The JDs each candidate should be compared with, in priority order: the job picked
 * on upload, the job of any project they were saved to, then the jobs the matcher
 * ranked them highest for.
 */
export async function loadJobsFor(pool: Pool, candidateIds: string[]): Promise<Map<string, JobRef[]>> {
  const out = new Map<string, JobRef[]>();
  if (!candidateIds.length) return out;
  const [picked, project, matched] = await Promise.all([
    pool.query<JobRow>(`SELECT tc.candidate_id, ${JOB_COLUMNS} FROM trust_candidates tc JOIN jobs j ON j.id = tc.job_id
                        WHERE tc.candidate_id = ANY($1::uuid[])`, [candidateIds]),
    pool.query<JobRow>(`SELECT DISTINCT ON (pc.candidate_id, j.id) pc.candidate_id, ${JOB_COLUMNS}
                        FROM project_candidates pc JOIN projects p ON p.id = pc.project_id JOIN jobs j ON j.id = p.job_id
                        WHERE pc.candidate_id = ANY($1::uuid[])`, [candidateIds]),
    pool.query<JobRow>(`SELECT * FROM (
                          SELECT rc.candidate_id, ${JOB_COLUMNS},
                                 row_number() OVER (PARTITION BY rc.candidate_id ORDER BY rc.total_score DESC) AS rn
                          FROM ranked_candidates rc JOIN jobs j ON j.id = rc.job_id
                          WHERE rc.candidate_id = ANY($1::uuid[])) x WHERE rn <= 2`, [candidateIds]),
  ]);
  const add = (rows: JobRow[], source: JobRef['source']) => {
    for (const r of rows) {
      const list = out.get(r.candidate_id) ?? [];
      if (list.length < MAX_JOBS_PER_CANDIDATE && !list.some(j => j.id === r.id)) list.push(toJobRef(r, source));
      out.set(r.candidate_id, list);
    }
  };
  add(picked.rows, 'picked');
  add(project.rows, 'project');
  add(matched.rows, 'matched');
  return out;
}

// ─── Resume versions ─────────────────────────────────────────

function snapshotOf(row: CandidateRow): { hash: string; snapshot: Record<string, unknown> } {
  const c = toTrustCandidate(row);
  const snapshot = {
    name: row.name, email: row.email, experienceYears: row.experience_years ?? null, claimedYears: c.claimedYears,
    workHistory: c.workHistory, skills: c.skills,
  };
  const hash = row.text_hash ?? createHash('md5').update(JSON.stringify([snapshot.workHistory, snapshot.skills])).digest('hex');
  return { hash, snapshot };
}

/** Stores the current resume of these candidates as a version (no-op if that content is already stored). */
export async function recordResumeVersions(pool: Pool, rows: CandidateRow[], source: string): Promise<void> {
  const parsed = rows.filter(r => r.parse_status === 'completed' && (asWorkHistory(r.work_history).length || r.text_hash));
  if (!parsed.length) return;
  const ids: string[] = []; const hashes: string[] = []; const snaps: string[] = [];
  for (const r of parsed) {
    const { hash, snapshot } = snapshotOf(r);
    ids.push(r.id); hashes.push(hash); snaps.push(JSON.stringify(snapshot));
  }
  await pool.query(
    `INSERT INTO candidate_resume_versions (candidate_id, content_hash, source, snapshot)
     SELECT id, hash, $4, snap::jsonb FROM unnest($1::uuid[], $2::text[], $3::text[]) AS x(id, hash, snap)
     ON CONFLICT (candidate_id, content_hash) DO NOTHING`,
    [ids, hashes, snaps, source],
  );
}

/** Earlier stored versions of each candidate's resume (newest first, excluding the current one). */
export async function loadPreviousVersions(pool: Pool, rows: CandidateRow[]): Promise<Map<string, ResumeSnapshot[]>> {
  const out = new Map<string, ResumeSnapshot[]>();
  if (!rows.length) return out;
  const current = new Map(rows.map(r => [r.id, snapshotOf(r).hash]));
  const { rows: versions } = await pool.query<{ candidate_id: string; content_hash: string; snapshot: any; recorded_at: Date; source: string }>(
    `SELECT candidate_id, content_hash, snapshot, recorded_at, source FROM candidate_resume_versions
     WHERE candidate_id = ANY($1::uuid[]) ORDER BY recorded_at DESC`,
    [rows.map(r => r.id)],
  );
  for (const v of versions) {
    if (current.get(v.candidate_id) === v.content_hash) continue;
    const list = out.get(v.candidate_id) ?? [];
    if (list.length >= 3) continue;
    list.push({
      kind: 'version', recordedAt: new Date(v.recorded_at).toISOString(),
      label: `the version uploaded ${new Date(v.recorded_at).toISOString().slice(0, 10)}`,
      experienceYears: v.snapshot.experienceYears ?? null, claimedYears: v.snapshot.claimedYears ?? null,
      workHistory: Array.isArray(v.snapshot.workHistory) ? v.snapshot.workHistory : [], skills: Array.isArray(v.snapshot.skills) ? v.snapshot.skills : [],
    });
    out.set(v.candidate_id, list);
  }
  return out;
}

/** Replaces the stored fingerprints of these (parsed) candidates. */
export async function writeFingerprints(pool: Pool, rows: CandidateRow[]): Promise<void> {
  const parsed = rows.filter(r => r.parse_status === 'completed');
  if (!parsed.length) return;
  const ids: string[] = [];
  const orgs: Array<string | null> = [];
  const kinds: string[] = [];
  const values: string[] = [];
  for (const r of parsed) {
    for (const f of fingerprintRows(toTrustCandidate(r))) {
      ids.push(r.id); orgs.push(r.organization_id); kinds.push(f.kind); values.push(f.value);
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM candidate_fingerprints WHERE candidate_id = ANY($1::uuid[])`, [parsed.map(r => r.id)]);
    if (ids.length) {
      await client.query(
        `INSERT INTO candidate_fingerprints (candidate_id, organization_id, kind, value)
         SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[])
         ON CONFLICT DO NOTHING`,
        [ids, orgs, kinds, values],
      );
    }
    await client.query(
      `INSERT INTO candidate_fingerprint_state (candidate_id, source_updated_at, fingerprinted_at)
       SELECT * , NOW() FROM unnest($1::uuid[], $2::timestamptz[])
       ON CONFLICT (candidate_id) DO UPDATE SET source_updated_at = EXCLUDED.source_updated_at, fingerprinted_at = NOW()`,
      [parsed.map(r => r.id), parsed.map(r => r.updated_at)],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fingerprints parsed candidates that are new or changed since they were last
 * fingerprinted. Returns how many were refreshed. `limit` caps the work per call.
 */
export async function refreshStaleFingerprints(
  pool: Pool, opts: { limit?: number; pageSize?: number; onlyNew?: boolean; onProgress?: (n: number) => void } = {},
): Promise<number> {
  const limit = opts.limit ?? Infinity;
  const pageSize = opts.pageSize ?? 500;
  let done = 0;
  let lastId = '00000000-0000-0000-0000-000000000000';
  while (done < limit) {
    const { rows: stale } = await pool.query<{ id: string }>(
      `SELECT c.id FROM candidates c
       LEFT JOIN candidate_fingerprint_state s ON s.candidate_id = c.id
       WHERE c.parse_status = 'completed' AND c.id > $1
         AND (s.candidate_id IS NULL OR (NOT $3 AND s.source_updated_at < c.updated_at))
       ORDER BY c.id LIMIT $2`,
      [lastId, Math.min(pageSize, limit - done), opts.onlyNew === true],
    );
    if (!stale.length) break;
    await writeFingerprints(pool, await loadCandidates(pool, stale.map(r => r.id)));
    done += stale.length;
    lastId = stale[stale.length - 1].id;
    opts.onProgress?.(done);
  }
  return done;
}

/** Caps how many comparison candidates one check may pull in (a vendor email can match hundreds). */
const MAX_RELATED = 3000;

/**
 * Builds an index holding the targets plus every candidate that shares any
 * fingerprint with them, using the fingerprint table instead of loading the
 * whole database.
 */
export async function buildLocalIndex(pool: Pool, targets: TrustCandidate[]): Promise<IdentityIndex> {
  const index = new IdentityIndex();
  targets.forEach(t => index.add(t));
  const targetIds = targets.map(t => t.id);

  // Database-wide counts for each target content line (to skip boilerplate).
  const lineHashes = [...new Set(targets.flatMap(t => t.contentHashes))];
  const usefulLines = new Set<string>();
  if (lineHashes.length) {
    const { rows } = await pool.query<{ value: string; organization_id: string | null; n: number }>(
      `SELECT value, organization_id, count(*)::int AS n FROM candidate_fingerprints
       WHERE kind = 'line' AND value = ANY($1::text[]) GROUP BY value, organization_id`,
      [lineHashes],
    );
    for (const r of rows) {
      index.setLineSpread(r.organization_id, r.value, r.n);
      if (r.n >= 2 && r.n <= MAX_CONTENT_LINE_SPREAD) usefulLines.add(`${r.organization_id ?? '-'}|${r.value}`);
    }
  }

  // Every (org, kind, value) key of the targets worth looking up.
  const orgs: Array<string | null> = [];
  const kinds: string[] = [];
  const values: string[] = [];
  for (const t of targets) {
    for (const f of fingerprintRows(t)) {
      if (f.kind === 'line' && !usefulLines.has(`${t.organizationId ?? '-'}|${f.value}`)) continue;
      orgs.push(t.organizationId); kinds.push(f.kind); values.push(f.value);
    }
  }
  if (!kinds.length) return index;

  const { rows: related } = await pool.query<{ candidate_id: string }>(
    `SELECT DISTINCT f.candidate_id
     FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(org, kind, value)
     JOIN candidate_fingerprints f
       ON f.kind = k.kind AND f.value = k.value AND f.organization_id IS NOT DISTINCT FROM k.org
     WHERE NOT (f.candidate_id = ANY($4::uuid[]))
     LIMIT $5`,
    [orgs, kinds, values, targetIds, MAX_RELATED],
  );
  const rows = await loadCandidates(pool, related.map(r => r.candidate_id));
  for (const r of rows) if (r.parse_status === 'completed') index.add(toTrustCandidate(r));
  return index;
}

/** Full in-memory index of every parsed candidate (audit/analysis only). */
export async function buildFullIndex(pool: Pool, opts: { pageSize?: number; onProgress?: (n: number) => void } = {}): Promise<IdentityIndex> {
  const index = new IdentityIndex();
  const pageSize = opts.pageSize ?? 500;
  let lastId = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const { rows } = await pool.query<CandidateRow>(
      `SELECT ${CANDIDATE_COLUMNS} FROM candidates WHERE parse_status = 'completed' AND id > $1 ORDER BY id LIMIT $2`,
      [lastId, pageSize],
    );
    if (!rows.length) break;
    for (const row of rows) index.add(toTrustCandidate(row));
    lastId = rows[rows.length - 1].id;
    opts.onProgress?.(index.size);
  }
  return index;
}

/** Adds candidates to the Trust Check queue (keeps the first trigger if already there). */
export async function enrollCandidates(
  pool: Pool, candidateIds: string[], trigger: Exclude<TrustTrigger, 'nightly'>, requestedBy: string | null,
  jobId: string | null = null,
): Promise<void> {
  if (!candidateIds.length) return;
  // A job picked on this check replaces any earlier pick; otherwise the earlier pick is kept.
  await pool.query(
    `INSERT INTO trust_candidates (candidate_id, organization_id, first_trigger, requested_by, job_id)
     SELECT c.id, c.organization_id, $2, $3, $4 FROM candidates c WHERE c.id = ANY($1::uuid[])
     ON CONFLICT (candidate_id) DO UPDATE SET job_id = COALESCE(EXCLUDED.job_id, trust_candidates.job_id)`,
    [candidateIds, trigger, requestedBy, jobId],
  );
}

export async function startRun(pool: Pool, trigger: TrustTrigger, sections: TrustSection[], startedBy?: string | null): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO trust_runs (id, trigger, sections, rule_version, started_by) VALUES ($1, $2, $3, $4, $5)`,
    [id, trigger, sections, TRUST_RULE_VERSION, startedBy ?? null],
  );
  return id;
}

export async function finishRun(
  pool: Pool, runId: string,
  result: { status: 'completed' | 'failed'; candidatesChecked: number; signalsFound: number; summary: unknown; error?: string },
): Promise<void> {
  await pool.query(
    `UPDATE trust_runs SET status = $2, candidates_checked = $3, signals_found = $4, summary = $5,
       error_message = $6, completed_at = NOW() WHERE id = $1`,
    [runId, result.status, result.candidatesChecked, result.signalsFound, JSON.stringify(result.summary), result.error ?? null],
  );
}

/**
 * Saves results. Each finding is upserted by (candidate, fingerprint), so a
 * recruiter's review survives re-runs. Open findings for the checked sections
 * that this run no longer produces are marked 'resolved' (never deleted).
 */
export async function saveResults(
  pool: Pool, runId: string, results: CandidateTrustResult[], orgOf: (id: string) => string | null, comparedAgainst?: number,
  jobsOf: (id: string) => Array<{ id: string; role: string; company: string | null; source: string }> = () => [],
): Promise<void> {
  if (!results.length) return;
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    // All findings in one statement (each was a separate round trip before).
    const sig = results.flatMap(r => r.signals.map(s => ({ r, s })));
    if (sig.length) {
      await client.query(
        `INSERT INTO trust_signals (
           id, run_id, candidate_id, organization_id, section, signal_type, severity, engine, rule_version,
           fingerprint, title, explanation, evidence, related_candidate_ids, status, last_seen_at)
         SELECT x.id, $1, x.candidate_id, x.org, x.section, x.signal_type, x.severity, 'rule', $2,
                x.fingerprint, x.title, x.explanation, x.evidence::jsonb,
                ARRAY(SELECT jsonb_array_elements_text(x.related::jsonb))::uuid[], 'open', NOW()
         FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[])
           AS x(id, candidate_id, org, section, signal_type, severity, fingerprint, title, explanation, evidence, related)
         ON CONFLICT (candidate_id, fingerprint) DO UPDATE SET
           run_id = EXCLUDED.run_id, severity = EXCLUDED.severity, rule_version = EXCLUDED.rule_version,
           title = EXCLUDED.title, explanation = EXCLUDED.explanation, evidence = EXCLUDED.evidence,
           related_candidate_ids = EXCLUDED.related_candidate_ids, status = 'open',
           last_seen_at = NOW(), updated_at = NOW()`,
        [runId, TRUST_RULE_VERSION,
          sig.map(() => randomUUID()), sig.map(x => x.r.candidateId), sig.map(x => orgOf(x.r.candidateId)),
          sig.map(x => x.s.section), sig.map(x => x.s.signalType), sig.map(x => x.s.severity), sig.map(x => x.s.fingerprint),
          sig.map(x => x.s.title), sig.map(x => x.s.explanation), sig.map(x => JSON.stringify(x.s.evidence)),
          sig.map(x => JSON.stringify(x.s.relatedCandidateIds))],
      );
    }
    // Open findings of the checked sections that this run no longer produces → resolved.
    await client.query(
      `UPDATE trust_signals ts SET status = 'resolved', updated_at = NOW()
       FROM unnest($1::uuid[], $2::text[], $3::text[]) AS x(candidate_id, sections, fingerprints)
       WHERE ts.candidate_id = x.candidate_id AND ts.status = 'open' AND ts.engine = 'rule'
         AND ts.section = ANY(x.sections::text[]) AND NOT (ts.fingerprint = ANY(x.fingerprints::text[]))`,
      [results.map(r => r.candidateId), results.map(r => `{${r.sections.join(',')}}`),
        results.map(r => `{${r.signals.map(s => `"${s.fingerprint.replace(/["\\]/g, '\\$&')}"`).join(',')}}`)],
    );
    await client.query(
      `UPDATE trust_candidates tc SET checklist = x.checklist::jsonb, compared_against = $6, verdict = x.verdict, remark = x.remark,
         jobs_compared = x.jobs::jsonb
       FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[]) AS x(candidate_id, checklist, verdict, remark, jobs)
       WHERE tc.candidate_id = x.candidate_id`,
      [results.map(r => r.candidateId), results.map(r => JSON.stringify(r.checklist)), results.map(r => r.verdict),
        results.map(r => r.remark), results.map(r => JSON.stringify(jobsOf(r.candidateId))), comparedAgainst ?? null],
    );
    // Refresh the queue's per-candidate counts (dismissed / false-positive signals don't count).
    await client.query(
      `UPDATE trust_candidates tc SET
         status = 'checked', last_run_id = $2, last_checked_at = NOW(), updated_at = NOW(),
         open_high = coalesce(s.high, 0), open_medium = coalesce(s.medium, 0),
         open_low = coalesce(s.low, 0), open_info = coalesce(s.info, 0)
       FROM (SELECT x.id,
               count(*) FILTER (WHERE ts.severity = 'high') AS high,
               count(*) FILTER (WHERE ts.severity = 'medium') AS medium,
               count(*) FILTER (WHERE ts.severity = 'low') AS low,
               count(*) FILTER (WHERE ts.severity = 'info') AS info
             FROM unnest($1::uuid[]) AS x(id)
             LEFT JOIN trust_signals ts ON ts.candidate_id = x.id AND ts.status = 'open'
               AND ts.review_status NOT IN ('dismissed', 'false_positive')
             GROUP BY x.id) s
       WHERE tc.candidate_id = s.id`,
      [results.map(r => r.candidateId), runId],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function markCandidates(pool: Pool, candidateIds: string[], status: 'not_parsed' | 'failed'): Promise<void> {
  if (!candidateIds.length) return;
  await pool.query(
    `UPDATE trust_candidates SET status = $2, updated_at = NOW() WHERE candidate_id = ANY($1::uuid[])`,
    [candidateIds, status],
  );
}
