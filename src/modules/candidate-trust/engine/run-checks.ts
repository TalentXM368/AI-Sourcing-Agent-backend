import { identityCollisionChecks } from '../checks/fake/identity-collisions.js';
import { onlineProfileChecks } from '../checks/fake/online-checks.js';
import { placeholderChecks } from '../checks/fake/placeholder-checks.js';
import { profileLinkChecks } from '../checks/fake/profile-checks.js';
import { versionChecks } from '../checks/fake/version-checks.js';
import { jdChecks } from '../checks/resume/jd-checks.js';
import { experienceClaimCheck, timelineChecks } from '../checks/resume/timeline.js';
import { workAuthChecks } from '../checks/workauth/workauth-checks.js';
import type { CandidateTrustResult, TrustCandidate, TrustSection, TrustSignal } from '../types.js';
import { buildChecklist } from './checklist.js';
import type { IdentityIndex } from './identity-index.js';
import { buildRemark, verdictFor } from './remark.js';

/**
 * Runs every rule check for one candidate. `index` must contain every candidate
 * that could match (the whole org, or the related ones from the fingerprint table).
 * `comparedAgainst` is how many candidates the comparison covered (for the checklist text).
 */
export function evaluateCandidate(
  c: TrustCandidate,
  index: IdentityIndex,
  sections: TrustSection[] = ['fake', 'resume', 'workauth'],
  now: Date = new Date(),
  comparedAgainst: number = index.size,
): CandidateTrustResult {
  const signals: TrustSignal[] = [];
  if (sections.includes('fake')) {
    // locationPhoneCheck is intentionally off: region-classifier matches substrings
    // ("Indiana" → India), so it was wrong more often than right on real data.
    signals.push(
      ...placeholderChecks(c), ...identityCollisionChecks(c, index), ...profileLinkChecks(c),
      ...onlineProfileChecks(c, now), ...versionChecks(c, now),
    );
  }
  if (sections.includes('resume')) {
    signals.push(...timelineChecks(c, now), ...experienceClaimCheck(c, now), ...jdChecks(c, now));
  }
  if (sections.includes('workauth')) signals.push(...workAuthChecks(c, now));
  const checklist = buildChecklist(c, signals, sections, comparedAgainst, now);
  const verdict = verdictFor(signals, checklist);
  return { candidateId: c.id, sections, signals, checklist, verdict, remark: buildRemark(c, verdict, checklist, comparedAgainst) };
}
