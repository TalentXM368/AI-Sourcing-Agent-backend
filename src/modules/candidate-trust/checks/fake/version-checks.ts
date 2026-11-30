import { normalizeCompanyName, tokenSetRatio } from '../../../candidate-resolution/utils/string-similarity.js';
import { parseResumeDate } from '../../utils/dates.js';
import type { ResumeSnapshot, TrustCandidate, TrustSeverity, TrustSignal } from '../../types.js';
import type { WorkHistoryEntry } from '../../../../types.js';

/**
 * Compares the resume with earlier versions of the same person's resume (earlier
 * uploads of this record, or other records of the same person). Adding skills or
 * rewording is normal tailoring; changing employers, dates or titles is not.
 */

const RANK: Record<TrustSeverity, number> = { info: 0, low: 1, medium: 2, high: 3 };
const DATE_SHIFT_MONTHS = 3;

interface Job { company: string; companyKey: string; title: string; from: number | null; to: number | null; raw: string }

function jobs(work: WorkHistoryEntry[]): Job[] {
  return work
    .filter(w => w.company)
    .map(w => {
      const from = parseResumeDate(w.from);
      const to = parseResumeDate(w.to || (w.is_current ? 'Present' : ''));
      return {
        company: w.company, companyKey: normalizeCompanyName(w.company), title: w.title || '',
        from: from?.month ?? null, to: to?.isPresent ? null : (to?.month ?? null),
        raw: `${w.title || 'Role'} at ${w.company} (${w.from || '?'} – ${w.to || (w.is_current ? 'Present' : '?')})`,
      };
    })
    .filter(j => j.companyKey);
}

function sameCompany(a: Job, b: Job): boolean {
  return a.companyKey === b.companyKey || tokenSetRatio(a.companyKey, b.companyKey) >= 0.85;
}

function overlaps(a: Job, b: Job): boolean {
  if (a.from === null || b.from === null) return false;
  const aEnd = a.to ?? Number.MAX_SAFE_INTEGER;
  const bEnd = b.to ?? Number.MAX_SAFE_INTEGER;
  return Math.min(aEnd, bEnd) - Math.max(a.from, b.from) > 3;
}

export interface VersionFinding { severity: TrustSeverity; reason: string }

export function compareVersions(c: TrustCandidate, prev: ResumeSnapshot, now: Date = new Date()): VersionFinding[] {
  const findings: VersionFinding[] = [];
  const cur = jobs(c.workHistory);
  const old = jobs(prev.workHistory);
  if (!cur.length || !old.length) return findings;

  for (const o of old) {
    const match = cur.find(n => sameCompany(n, o));
    if (match) {
      const fromShift = match.from !== null && o.from !== null ? Math.abs(match.from - o.from) : 0;
      const toShift = match.to !== null && o.to !== null ? Math.abs(match.to - o.to) : 0;
      if (fromShift > DATE_SHIFT_MONTHS || toShift > DATE_SHIFT_MONTHS) {
        findings.push({ severity: 'high', reason: `Dates at ${o.company} changed: before "${o.raw}", now "${match.raw}"` });
      } else if (o.title && match.title && tokenSetRatio(o.title.toLowerCase(), match.title.toLowerCase()) < 0.5) {
        findings.push({ severity: 'medium', reason: `Job title at ${o.company} changed from "${o.title}" to "${match.title}" for the same period` });
      }
      continue;
    }
    // Same period now credited to a different employer.
    const replacement = cur.find(n => !old.some(x => sameCompany(x, n)) && overlaps(n, o));
    if (replacement) {
      findings.push({ severity: 'high', reason: `"${o.raw}" was replaced by "${replacement.raw}" for the same period` });
    }
  }

  // Total experience growing faster than time has passed.
  const before = prev.claimedYears ?? prev.experienceYears;
  const after = c.claimedYears;
  if (before !== null && after !== null) {
    const elapsedYears = (now.getTime() - new Date(prev.recordedAt).getTime()) / (365.25 * 24 * 3600 * 1000);
    if (after - before >= 2 && after - before > elapsedYears + 1) {
      findings.push({ severity: 'medium', reason: `Claimed experience went from ${before} to ${after} years, but only ${Math.max(0, Math.round(elapsedYears * 10) / 10)} years passed between the versions` });
    }
  }

  // New skills are normal tailoring; noted only.
  const added = c.skills.filter(s => !prev.skills.includes(s));
  if (added.length >= 5 && !findings.length) {
    findings.push({ severity: 'info', reason: `${added.length} skills were added since the earlier version (normal when tailoring to a job)` });
  }
  return findings;
}

export function versionChecks(c: TrustCandidate, now: Date = new Date()): TrustSignal[] {
  const all: Array<VersionFinding & { label: string }> = [];
  for (const prev of c.previousVersions ?? []) {
    for (const f of compareVersions(c, prev, now)) all.push({ ...f, label: prev.label });
  }
  if (!all.length) return [];
  const severity = all.reduce<TrustSeverity>((a, f) => (RANK[f.severity] > RANK[a] ? f.severity : a), 'info');
  const serious = all.filter(f => f.severity !== 'info');
  return [{
    section: 'fake', signalType: 'resume_version_changes', severity,
    fingerprint: 'resume_version_changes',
    title: severity === 'info' ? 'Resume was updated since an earlier version' : 'Facts changed from an earlier version of this resume',
    explanation: (serious.length ? serious : all).slice(0, 4).map(f => `${f.reason} (compared with ${f.label})`).join('. ') + '. '
      + (severity === 'high' ? 'Employers and dates should not change between versions of the same person\'s resume. Ask the candidate to explain, and verify with the employer.'
        : severity === 'medium' ? 'Ask the candidate to explain the change.' : ''),
    evidence: { findings: all },
    relatedCandidateIds: [],
  }];
}
