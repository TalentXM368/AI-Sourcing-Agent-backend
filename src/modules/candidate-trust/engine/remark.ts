import type { ChecklistItem, JobRef, TrustCandidate, TrustSeverity, TrustSignal, TrustVerdict } from '../types.js';

const RANK: Record<TrustSeverity, number> = { info: 0, low: 1, medium: 2, high: 3 };

/** The one-word answer to "is this candidate real?". */
export function verdictFor(signals: TrustSignal[], checklist: ChecklistItem[]): TrustVerdict {
  if (signals.some(s => s.severity === 'high')) return 'LIKELY FAKE';
  if (signals.some(s => s.severity === 'medium')) return 'SUSPICIOUS';
  // Work authorization is optional (most candidates have no I-94 details), so it doesn't count here.
  const core = checklist.filter(i => i.section !== 'workauth');
  const skipped = core.filter(i => i.status === 'skipped').length;
  if (core.length > 0 && skipped * 2 > core.length) return "CAN'T TELL";
  return 'LOOKS GENUINE';
}

function sentence(s: string): string {
  const t = s.trim().replace(/\s+/g, ' ');
  if (!t) return '';
  return (t.charAt(0).toUpperCase() + t.slice(1)).replace(/[.;:,]*$/, '.');
}

function jobName(j: JobRef): string {
  return `"${j.role}"${j.company ? ` (${j.company})` : ''}`;
}

/**
 * A short paragraph a recruiter can read in ten seconds: the verdict, the main
 * reasons in plain words, what it was compared against, and what to do next.
 */
export function buildRemark(
  c: TrustCandidate, verdict: TrustVerdict, checklist: ChecklistItem[], comparedAgainst: number,
): string {
  const flagged = checklist
    .filter(i => i.status === 'flagged' && i.severity && i.severity !== 'info')
    .sort((a, b) => RANK[b.severity!] - RANK[a.severity!]);
  const passed = checklist.filter(i => i.status === 'passed');
  const skipped = checklist.filter(i => i.status === 'skipped' && i.section !== 'workauth');
  const core = checklist.filter(i => i.section !== 'workauth');
  const jobs = c.jobs ?? [];
  const jdRan = jobs.length > 0 && checklist.some(i => i.id.startsWith('jd_') && i.status !== 'skipped');

  const parts: string[] = [];
  const headline: Record<TrustVerdict, string> = {
    'LIKELY FAKE': 'Likely fake.',
    'SUSPICIOUS': 'Suspicious — needs verification.',
    'LOOKS GENUINE': 'Looks genuine.',
    "CAN'T TELL": "Can't tell.",
  };
  parts.push(headline[verdict]);

  if (flagged.length) {
    for (const i of flagged.slice(0, 3)) parts.push(sentence(`${i.label}: ${i.detail}`));
    if (flagged.length > 3) parts.push(`${flagged.length - 3} more point${flagged.length - 3 === 1 ? '' : 's'} below.`);
  }

  const against = [
    jobs.length ? `the ${jobs.slice(0, 2).map(jobName).join(' and ')} job description${jobs.length > 1 ? 's' : ''}` : null,
    comparedAgainst > 1 ? `${comparedAgainst.toLocaleString('en-US')} candidates in your database` : null,
  ].filter(Boolean).join(' and ');

  if (verdict === 'LOOKS GENUINE') {
    const good: string[] = [];
    if (passed.some(i => i.id === 'email' || i.id === 'phone')) good.push('the contact details are not used by anyone else');
    if (passed.some(i => i.id === 'overlaps') && passed.some(i => i.id === 'role_dates')) good.push('the work history is consistent');
    if (jdRan && !flagged.some(i => i.id.startsWith('jd_'))) good.push('nothing was copied from the job description');
    if (passed.some(i => i.id === 'github' && i.detail.startsWith('Real'))) good.push('the GitHub activity matches');
    if (good.length) parts.push(sentence(`${against ? `Compared with ${against}: ` : ''}${good.join(', ')}`));
    else if (against) parts.push(sentence(`Compared with ${against}`));
  } else if (against) {
    parts.push(sentence(`Compared with ${against}`));
  }

  if (!jobs.length) parts.push('No job description was linked, so the resume was not compared with a job.');
  if (verdict === "CAN'T TELL") {
    parts.push(`${skipped.length} of ${core.length} checks couldn't run because the resume is missing details or couldn't be read.`);
  }

  if (c.workAuth && !c.workAuth.cbp.result && checklist.some(i => i.id === 'wa_cbp' && i.status === 'skipped' && !i.detail.startsWith('Not needed'))) {
    parts.push('Work authorization has not been verified on the CBP I-94 website yet.');
  }

  const next: Record<TrustVerdict, string> = {
    'LIKELY FAKE': 'Do not submit until the candidate\'s identity and employment are verified.',
    'SUSPICIOUS': 'Clarify these points with the candidate before submitting.',
    'LOOKS GENUINE': flagged.length ? 'Worth a quick question in screening; otherwise no action needed.' : 'No action needed beyond normal screening.',
    "CAN'T TELL": 'Ask for a complete resume (text-based PDF or DOCX) and re-check.',
  };
  parts.push(next[verdict]);
  return parts.join(' ');
}
