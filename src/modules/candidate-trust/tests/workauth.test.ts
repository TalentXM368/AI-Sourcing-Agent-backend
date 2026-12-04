import { describe, expect, it } from 'vitest';
import { workAuthChecklist, workAuthChecks } from '../checks/workauth/workauth-checks.js';
import { IdentityIndex } from '../engine/identity-index.js';
import { evaluateCandidate } from '../engine/run-checks.js';
import type { CbpResult, ClaimedStatus, TrustCandidate, WorkAuthView } from '../types.js';

const NOW = new Date(Date.UTC(2026, 11, 4));

function wa(claimedStatus: ClaimedStatus | null, result: CbpResult | null): WorkAuthView {
  return { claimedStatus, cbp: { result, notes: null, verifiedAt: result ? '2026-12-04T10:00:00Z' : null, verifiedBy: result ? 'Asha R' : null } };
}

function cand(workAuth: WorkAuthView | null): TrustCandidate {
  return {
    id: 'c1', organizationId: 'org1', name: 'Priya Sharma', email: null, phone: null, linkedinUrl: null, githubUrl: null,
    location: null, workHistory: [], dataQualityScore: 90, textHash: null, claimedYears: null, contentHashes: [], templatePhrases: [],
    skills: [], stackoverflowId: null, workAuth,
  };
}

describe('work authorization (light: CBP check recorded by the recruiter)', () => {
  it('nothing recorded → one "not checked yet" line, no findings, verdict unaffected', () => {
    const c = cand(null);
    expect(workAuthChecks(c)).toEqual([]);
    const items = workAuthChecklist(c, []);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'wa_cbp', status: 'skipped', detail: 'Not checked on the CBP I-94 website yet' });
    expect(evaluateCandidate(c, new IdentityIndex(), ['workauth'], NOW).verdict).toBe('LOOKS GENUINE');
  });

  it('CBP match → passed, with who checked and when', () => {
    const c = cand(wa('h1b', 'match'));
    expect(workAuthChecks(c)).toEqual([]);
    expect(workAuthChecklist(c, [])[0]).toMatchObject({ status: 'passed', detail: 'The CBP record matches (checked by Asha R on 2026-12-04)' });
  });

  it('No record found → high finding → LIKELY FAKE', () => {
    const c = cand(wa('h1b', 'not_found'));
    const signals = workAuthChecks(c);
    expect(signals.map(s => `${s.signalType}:${s.severity}`)).toEqual(['workauth_cbp_failed:high']);
    expect(signals[0].title).toBe('CBP has no I-94 record for this candidate');
    expect(workAuthChecklist(c, signals)[0]).toMatchObject({ status: 'flagged', severity: 'high' });
    expect(evaluateCandidate(c, new IdentityIndex(), ['workauth'], NOW).verdict).toBe('LIKELY FAKE');
  });

  it("Doesn't match → high finding", () => {
    expect(workAuthChecks(cand(wa('l1', 'mismatch')))[0].title).toMatch(/doesn't match/);
  });

  it('US citizens and Green Card holders: not needed, never flagged', () => {
    const c = cand(wa('us_citizen', 'not_found'));
    expect(workAuthChecks(c)).toEqual([]);
    expect(workAuthChecklist(c, [])[0]).toMatchObject({ status: 'skipped', detail: 'Not needed: the candidate states US Citizen' });
  });
});
