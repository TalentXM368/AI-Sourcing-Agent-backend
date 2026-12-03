import type { Pool } from 'pg';
import { evaluateCandidate } from './engine/run-checks.js';
import {
  buildLocalIndex, enrollCandidates, finishRun, loadCandidates, loadJobsFor, loadPreviousVersions, markCandidates,
  recordResumeVersions, refreshStaleFingerprints, saveResults, startRun, toTrustCandidate, writeFingerprints, type TrustTrigger,
} from './repository.js';
import type { ResumeSnapshot, TrustCandidate, TrustSection } from './types.js';
import { identityKeys, type IdentityIndex } from './engine/identity-index.js';
import { sameIdentity } from './checks/fake/identity-collisions.js';
import { jdTypos } from './checks/resume/jd-checks.js';
import { loadVocabulary } from './online/vocabulary.js';
import { cachedLookup, fetchGithubProfile, fetchStackOverflowProfile } from './online/profiles.js';
import { githubUser } from './utils/normalize.js';
import { loadWorkAuth } from './workauth/repository.js';

export interface TrustCheckSummary {
  runId: string;
  checked: number;
  notParsed: string[];
  signals: number;
  bySeverity: Record<'high' | 'medium' | 'low' | 'info', number>;
}

/** Max candidates per check call; larger sets are split by the caller. */
export const MAX_CHECK_BATCH = 200;

/**
 * Checks the given candidates (and only those). Other candidates are used as
 * comparison data but get no signals. Candidates still being parsed are queued
 * as 'not_parsed' and checked once parsing finishes or on the nightly re-check.
 */
export async function runTrustCheck(
  pool: Pool,
  candidateIds: string[],
  opts: { trigger: TrustTrigger; requestedBy?: string | null; sections?: TrustSection[]; enroll?: boolean; online?: boolean; jobId?: string | null } = { trigger: 'manual' },
): Promise<TrustCheckSummary> {
  const ids = [...new Set(candidateIds)].slice(0, MAX_CHECK_BATCH);
  const sections = opts.sections ?? ['fake', 'resume', 'workauth'];
  // New resumes get their comparison keys in the background, so the check doesn't wait.
  if (opts.trigger !== 'nightly') catchUpFingerprints(pool);

  // Independent steps run together (each is a database round trip).
  const [, rows, fresh, poolSize] = await Promise.all([
    opts.enroll !== false && opts.trigger !== 'nightly'
      ? enrollCandidates(pool, ids, opts.trigger as Exclude<TrustTrigger, 'nightly'>, opts.requestedBy ?? null, opts.jobId ?? null)
      : Promise.resolve(),
    // More resume text for the candidates being checked (for comparing with job descriptions).
    loadCandidates(pool, ids, 12000),
    freshFingerprintIds(pool, ids),
    fingerprintedCount(pool),
  ]);
  const parsed = rows.filter(r => r.parse_status === 'completed');
  const notParsed = ids.filter(id => !parsed.some(r => r.id === id));
  const targets = parsed.map(r => ({ ...toTrustCandidate(r), text: r.raw_text ?? '' }));
  const stale = parsed.filter(r => !fresh.has(r.id));

  const [runId, , , jobsById, versionsById, workAuthById] = await Promise.all([
    startRun(pool, opts.trigger, sections, opts.requestedBy),
    markCandidates(pool, notParsed, 'not_parsed'),
    writeFingerprints(pool, stale),
    loadJobsFor(pool, parsed.map(r => r.id)),
    loadPreviousVersions(pool, parsed),
    sections.includes('workauth')
      ? loadWorkAuth(pool, parsed.map(r => r.id)).catch(err => {
        // Tables not migrated yet: run the other sections as before.
        if (!/relation "trust_(work_auth|documents)"/.test(String(err))) throw err;
        return new Map();
      })
      : Promise.resolve(new Map()),
    // Keep this resume as a version, so a later re-upload can be compared with it.
    recordResumeVersions(pool, parsed, opts.trigger).catch(err => console.error('[trust] version save failed:', String(err))),
  ]);
  // The word list is only needed to spot JD typos, so it's loaded only when a JD is linked (cached for an hour).
  const vocab = [...jobsById.values()].some(list => list.length) ? await loadVocabulary(pool) : null;
  // Each JD's typos are worked out once (against the resume word list) and shared.
  const typosByJob = new Map<string, string[]>();
  for (const list of jobsById.values()) {
    for (const j of list) {
      if (!typosByJob.has(j.id)) typosByJob.set(j.id, jdTypos(j.text, vocab));
      j.typos = typosByJob.get(j.id);
    }
  }
  for (const t of targets) {
    t.jobs = jobsById.get(t.id) ?? [];
    t.previousVersions = versionsById.get(t.id) ?? [];
    t.workAuth = workAuthById.get(t.id) ?? null;
  }
  const bySeverity = { high: 0, medium: 0, low: 0, info: 0 };
  let signals = 0;
  try {
    const [index] = await Promise.all([
      buildLocalIndex(pool, targets),
      opts.online !== false && process.env.TRUST_ONLINE_CHECKS !== 'false' ? attachOnlineProfiles(pool, targets) : Promise.resolve(),
    ]);
    const comparedAgainst = Math.max(poolSize, index.size);
    // Other records of the same person count as earlier versions too.
    for (const t of targets) t.previousVersions = [...(t.previousVersions ?? []), ...sameperson(t, index)];
    const results = targets.map(t => evaluateCandidate(t, index, sections, new Date(), comparedAgainst));
    for (const r of results) for (const s of r.signals) { signals++; bySeverity[s.severity]++; }
    const jobsOf = (id: string) => (jobsById.get(id) ?? []).map(j => ({ id: j.id, role: j.role, company: j.company, source: j.source }));
    await saveResults(pool, runId, results, id => index.get(id)?.organizationId ?? null, comparedAgainst, jobsOf);
    await finishRun(pool, runId, { status: 'completed', candidatesChecked: results.length, signalsFound: signals, summary: { bySeverity, notParsed: notParsed.length } });
  } catch (err) {
    await finishRun(pool, runId, { status: 'failed', candidatesChecked: 0, signalsFound: 0, summary: {}, error: String(err) });
    await markCandidates(pool, parsed.map(r => r.id), 'failed');
    throw err;
  }
  return { runId, checked: parsed.length, notParsed, signals, bySeverity };
}

/** Other records in the index that are the same person (shared contact details + same name). */
function sameperson(t: TrustCandidate, index: IdentityIndex): ResumeSnapshot[] {
  const keys = identityKeys(t);
  const seen = new Set<string>();
  const out: ResumeSnapshot[] = [];
  for (const kind of ['email', 'phone', 'linkedin'] as const) {
    const value = keys[kind];
    if (!value) continue;
    for (const o of index.lookup(t.organizationId, kind, value, t.id)) {
      if (seen.has(o.id) || !sameIdentity(t, o) || !o.workHistory.length) continue;
      seen.add(o.id);
      out.push({
        kind: 'record', recordedAt: new Date().toISOString(), label: `another record of the same person ("${o.name}")`,
        experienceYears: null, claimedYears: o.claimedYears, workHistory: o.workHistory, skills: o.skills,
      });
    }
  }
  return out.slice(0, 3);
}

let catchUp: { running: boolean; at: number } = { running: false, at: 0 };
const CATCH_UP_EVERY_MS = 2 * 60 * 1000;

/**
 * Gives recently imported resumes their comparison keys, without making the check wait.
 * Runs at most once every 2 minutes; the nightly job refreshes everything.
 */
function catchUpFingerprints(pool: Pool): void {
  if (catchUp.running || Date.now() - catchUp.at < CATCH_UP_EVERY_MS || process.env.TRUST_FINGERPRINT_CATCHUP === 'off') return;
  catchUp = { running: true, at: Date.now() };
  refreshStaleFingerprints(pool, { limit: 300, onlyNew: true })
    .catch(err => console.error('[trust] fingerprint catch-up failed:', String(err).slice(0, 200)))
    .finally(() => { catchUp.running = false; });
}

/** Ids whose stored fingerprints are already up to date (no need to rewrite them). */
async function freshFingerprintIds(pool: Pool, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { rows } = await pool.query<{ id: string }>(
    `SELECT c.id FROM candidates c JOIN candidate_fingerprint_state s ON s.candidate_id = c.id
     WHERE c.id = ANY($1::uuid[]) AND s.source_updated_at >= c.updated_at`,
    [ids],
  );
  return new Set(rows.map(r => r.id));
}

/** How many candidates are in the comparison pool (cached for 10 minutes; it's only for display). */
let poolSizeCache: { n: number; at: number } | null = null;
async function fingerprintedCount(pool: Pool): Promise<number> {
  if (poolSizeCache && Date.now() - poolSizeCache.at < 10 * 60 * 1000) return poolSizeCache.n;
  const { rows: [{ n }] } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM candidate_fingerprint_state`);
  poolSizeCache = { n, at: Date.now() };
  return n;
}

const ONLINE_CONCURRENCY = 4;

/**
 * Looks up the GitHub / Stack Overflow profiles linked on these candidates'
 * resumes (cached), and attaches them for the online checks. Failures are kept
 * as 'error' results so the checklist can say the profile couldn't be reached.
 */
async function attachOnlineProfiles(pool: Pool, targets: TrustCandidate[]): Promise<void> {
  const jobs: Array<() => Promise<void>> = [];
  for (const c of targets) {
    const user = githubUser(c.githubUrl);
    if (user) {
      jobs.push(async () => {
        const github = await cachedLookup(pool, 'github', user, () => fetchGithubProfile(user, c.organizationId));
        c.online = { ...c.online, github };
      });
    }
    if (c.stackoverflowId) {
      const id = c.stackoverflowId;
      jobs.push(async () => {
        const stackoverflow = await cachedLookup(pool, 'stackoverflow', id, () => fetchStackOverflowProfile(id));
        c.online = { ...c.online, stackoverflow };
      });
    }
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(ONLINE_CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) await jobs[next++]();
  }));
}

/**
 * For other features (saving to a project, uploads): check these candidates
 * without ever failing the caller. Returns null when the check could not run.
 */
export async function trustCheckSafely(
  pool: Pool, candidateIds: string[], trigger: 'saved' | 'upload', requestedBy?: string | null,
): Promise<TrustCheckSummary | null> {
  if (!candidateIds.length || process.env.TRUST_CHECK_ENABLED === 'false') return null;
  try {
    let last: TrustCheckSummary | null = null;
    for (let i = 0; i < candidateIds.length; i += MAX_CHECK_BATCH) {
      last = await runTrustCheck(pool, candidateIds.slice(i, i + MAX_CHECK_BATCH), { trigger, requestedBy });
    }
    return last;
  } catch (err) {
    console.error(`[trust] ${trigger} check failed (the ${trigger === 'saved' ? 'save' : 'upload'} itself succeeded):`, String(err).slice(0, 300));
    return null;
  }
}

/** Re-checks every candidate in the Trust Check queue (nightly), in batches. */
export async function recheckTrackedCandidates(pool: Pool, onProgress?: (done: number, total: number) => void): Promise<{ checked: number; signals: number }> {
  const { rows } = await pool.query<{ candidate_id: string }>(`SELECT candidate_id FROM trust_candidates ORDER BY created_at`);
  let checked = 0;
  let signals = 0;
  for (let i = 0; i < rows.length; i += MAX_CHECK_BATCH) {
    const batch = rows.slice(i, i + MAX_CHECK_BATCH).map(r => r.candidate_id);
    const s = await runTrustCheck(pool, batch, { trigger: 'nightly', enroll: false });
    checked += s.checked;
    signals += s.signals;
    onProgress?.(Math.min(i + MAX_CHECK_BATCH, rows.length), rows.length);
  }
  return { checked, signals };
}
