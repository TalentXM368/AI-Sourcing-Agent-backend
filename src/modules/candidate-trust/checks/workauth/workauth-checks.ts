import type { ChecklistItem, TrustCandidate, TrustSignal } from '../../types.js';
import { CLAIMED_STATUS_LABEL, i94NotNeeded } from '../../workauth/repository.js';

/**
 * Work authorization (light version). The recruiter checks the I-94 on the official
 * CBP website (CBP has no API) and records Matches / Doesn't match / No record found.
 * A failed check is a strong sign: a real I-94 can always be found there.
 */
export function workAuthChecks(c: TrustCandidate): TrustSignal[] {
  const cbp = c.workAuth?.cbp;
  if (!cbp?.result || cbp.result === 'match' || i94NotNeeded(c.workAuth?.claimedStatus)) return [];
  const notFound = cbp.result === 'not_found';
  return [{
    section: 'workauth',
    signalType: 'workauth_cbp_failed',
    severity: 'high',
    fingerprint: `workauth:workauth_cbp_failed:${cbp.result}`,
    title: notFound ? 'CBP has no I-94 record for this candidate' : "The CBP I-94 record doesn't match what the candidate gave",
    explanation: notFound
      ? 'The recruiter searched the official CBP I-94 website with the passport details and no record was found. A real I-94 can always be found there; ask the candidate to retrieve it on i94.cbp.dhs.gov while you watch.'
      : "The recruiter found a record on the CBP I-94 website, but it doesn't match what the candidate said (visa class, dates or name).",
    evidence: { notes: cbp.notes, verifiedAt: cbp.verifiedAt, verifiedBy: cbp.verifiedBy },
    relatedCandidateIds: [],
  }];
}

/** Checklist line for the Work Authorization section. */
export function workAuthChecklist(c: TrustCandidate, signals: TrustSignal[]): ChecklistItem[] {
  const wa = c.workAuth;
  const label = 'I-94 checked on the CBP website';
  if (wa?.claimedStatus && i94NotNeeded(wa.claimedStatus)) {
    return [{ id: 'wa_cbp', section: 'workauth', label, status: 'skipped', detail: `Not needed: the candidate states ${CLAIMED_STATUS_LABEL[wa.claimedStatus]}` }];
  }
  const failed = signals.find(s => s.signalType === 'workauth_cbp_failed');
  if (failed) {
    return [{ id: 'wa_cbp', section: 'workauth', label, status: 'flagged', severity: failed.severity, signalTypes: ['workauth_cbp_failed'], detail: failed.title }];
  }
  if (wa?.cbp.result === 'match') {
    const when = wa.cbp.verifiedAt ? ` on ${wa.cbp.verifiedAt.slice(0, 10)}` : '';
    const who = wa.cbp.verifiedBy ? ` by ${wa.cbp.verifiedBy}` : '';
    return [{ id: 'wa_cbp', section: 'workauth', label, status: 'passed', detail: `The CBP record matches (checked${who}${when})` }];
  }
  return [{ id: 'wa_cbp', section: 'workauth', label, status: 'skipped', detail: 'Not checked on the CBP I-94 website yet' }];
}
