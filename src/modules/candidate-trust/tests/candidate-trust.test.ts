import { describe, expect, it } from 'vitest';
import { IdentityIndex } from '../engine/identity-index.js';
import { evaluateCandidate } from '../engine/run-checks.js';
import { experienceClaimCheck, timelineChecks } from '../checks/resume/timeline.js';
import { locationPhoneCheck, profileLinkChecks } from '../checks/fake/profile-checks.js';
import { compareNames, extractClaimedYears, githubUser, linkedinSlug, normalizeEmail, normalizePhone } from '../utils/normalize.js';
import { parseResumeDate } from '../utils/dates.js';
import type { TrustCandidate } from '../types.js';
import type { WorkHistoryEntry } from '../../../types.js';

const NOW = new Date(2026, 10, 25);

function cand(id: string, over: Partial<TrustCandidate> = {}): TrustCandidate {
  return {
    id, organizationId: 'org1', name: 'Priya Sharma', email: null, phone: null, linkedinUrl: null, githubUrl: null,
    location: null, workHistory: [], dataQualityScore: 90, textHash: null, claimedYears: null, contentHashes: [], templatePhrases: [], skills: [], stackoverflowId: null,
    ...over,
  };
}

function job(title: string, company: string, from: string, to: string): WorkHistoryEntry {
  return { title, company, from, to };
}
const job2 = job;

function indexOf(...cs: TrustCandidate[]): IdentityIndex {
  const idx = new IdentityIndex();
  cs.forEach(c => idx.add(c));
  return idx;
}

describe('normalizers', () => {
  it('rejects junk emails and keeps real ones', () => {
    expect(normalizeEmail('2002@gmail.com')).toBeNull();
    expect(normalizeEmail('ab@x.com')).toBeNull();
    expect(normalizeEmail('noreply@company.com')).toBeNull();
    expect(normalizeEmail(' Priya.S@Gmail.com ')).toBe('priya.s@gmail.com');
  });

  it('keys phones on the last 10 digits and keeps explicit country codes', () => {
    expect(normalizePhone('+91-98731 11738')).toEqual({ key: '9873111738', countryCode: '91' });
    expect(normalizePhone('(774) 525-7008')).toEqual({ key: '7745257008', countryCode: null });
    expect(normalizePhone('0000000000')).toBeNull();
    expect(normalizePhone('12345')).toBeNull();
  });

  it('extracts LinkedIn slugs and GitHub users', () => {
    expect(linkedinSlug('https://www.linkedin.com/in/Priya-Sharma-12/')).toBe('priya-sharma-12');
    expect(linkedinSlug('https://linkedin.com/company/acme')).toBeNull();
    expect(githubUser('github.com/priyas/repo')).toBe('priyas');
    expect(githubUser('https://github.com/orgs/acme')).toBeNull();
  });

  it('compares names', () => {
    expect(compareNames('Priya Sharma', 'Sharma Priya')).toBe('same');
    expect(compareNames('Priya Sharma', 'P Sharma')).toBe('same');
    expect(compareNames('Priya Sharma', 'Rahul Verma')).toBe('different');
    expect(compareNames('Priya Sharma', 'PROFESSIONAL SUMMARY')).toBe('unknown');
  });

  it('parses resume dates', () => {
    expect(parseResumeDate('Jun 2024')).toMatchObject({ month: 2024 * 12 + 5, precision: 'month' });
    expect(parseResumeDate('06/2020')).toMatchObject({ month: 2020 * 12 + 5 });
    expect(parseResumeDate('2019')).toMatchObject({ precision: 'year' });
    expect(parseResumeDate('Present', NOW)).toMatchObject({ isPresent: true });
    expect(parseResumeDate('soon')).toBeNull();
  });

  it('finds the largest experience claim', () => {
    expect(extractClaimedYears('Over 8+ years of IT experience. 3 years experience in AWS.')).toBe(8);
    expect(extractClaimedYears('Worked 2019-2023')).toBeNull();
  });
});

describe('fake candidate checks', () => {
  it('flags the same phone under a different name as high', () => {
    const a = cand('a', { name: 'Priya Sharma', phone: '+1 774 525 7008' });
    const b = cand('b', { name: 'Rahul Verma', phone: '(774) 525-7008' });
    const r = evaluateCandidate(a, indexOf(a, b), ['fake'], NOW);
    const s = r.signals.find(x => x.signalType === 'shared_phone');
    expect(s?.severity).toBe('high');
    expect(s?.relatedCandidateIds).toEqual(['b']);
  });

  it('treats the same person twice as a duplicate record, not fraud', () => {
    const a = cand('a', { name: 'Priya Sharma', email: 'priya.s@gmail.com' });
    const b = cand('b', { name: 'Sharma Priya', email: 'priya.s@gmail.com' });
    const r = evaluateCandidate(a, indexOf(a, b), ['fake'], NOW);
    expect(r.signals.map(s => s.signalType)).toEqual(['duplicate_record']);
    expect(r.signals[0].severity).toBe('info');
  });

  it('labels a contact shared by many people as a vendor contact', () => {
    const names = ['Priya Sharma', 'Rahul Verma', 'Anita Desai', 'Karan Mehta'];
    const cs = names.map((n, i) => cand(`c${i}`, { name: n, email: 'bench.sales@vendor.com' }));
    const r = evaluateCandidate(cs[0], indexOf(...cs), ['fake'], NOW);
    expect(r.signals.find(s => s.signalType === 'shared_vendor_contact')?.severity).toBe('medium');
    expect(r.signals.some(s => s.signalType === 'shared_email')).toBe(false);
  });

  it('only compares candidates within the same organization', () => {
    const a = cand('a', { name: 'Priya Sharma', phone: '7745257008' });
    const b = cand('b', { name: 'Rahul Verma', phone: '7745257008', organizationId: 'org2' });
    expect(evaluateCandidate(a, indexOf(a, b), ['fake'], NOW).signals).toEqual([]);
  });

  it('flags the same work history under a different identity', () => {
    const work = [job('Engineer', 'Infosys', 'Jan 2018', 'Dec 2020'), job('Senior Engineer', 'TCS', 'Jan 2021', 'Present')];
    const a = cand('a', { name: 'Priya Sharma', email: 'priya.s@gmail.com', workHistory: work });
    const b = cand('b', { name: 'Rahul Verma', email: 'rahul.v@gmail.com', workHistory: work });
    const r = evaluateCandidate(a, indexOf(a, b), ['fake'], NOW);
    expect(r.signals.find(s => s.signalType === 'duplicate_work_history')?.severity).toBe('high');
  });

  it('flags copied resume lines but ignores boilerplate shared by many resumes', () => {
    const copied = ['h1', 'h2', 'h3', 'h4', 'h5'];
    const a = cand('a', { name: 'Priya Sharma', contentHashes: [...copied, 'boiler'] });
    const b = cand('b', { name: 'Rahul Verma', contentHashes: copied });
    const crowd = Array.from({ length: 20 }, (_, i) => cand(`x${i}`, { name: `Person Number${i}`, contentHashes: ['boiler'] }));
    const r = evaluateCandidate(a, indexOf(a, b, ...crowd), ['fake'], NOW);
    const s = r.signals.find(x => x.signalType === 'copied_resume_content');
    expect(s?.severity).toBe('medium');
    expect(s?.relatedCandidateIds).toEqual(['b']);
  });

  it('flags non-profile links and phone/location mismatches', () => {
    expect(profileLinkChecks(cand('a', { linkedinUrl: 'https://linkedin.com/company/acme' }))[0]?.signalType).toBe('invalid_profile_link');
    expect(locationPhoneCheck(cand('a', { phone: '+91 98731 11738', location: 'Austin, Texas' }))[0]?.severity).toBe('info');
    expect(locationPhoneCheck(cand('a', { phone: '+91 98731 11738', location: 'Pune, India' }))).toEqual([]);
    expect(locationPhoneCheck(cand('a', { phone: '9873111738', location: 'Austin, Texas' }))).toEqual([]);
  });

  it('ignores locations that are really a name, an email or a university', () => {
    const phone = '+91 98731 11738';
    expect(locationPhoneCheck(cand('a', { name: 'Karan Anand Shukla', phone, location: 'KARAN ANAND SHUKLA' }))).toEqual([]);
    expect(locationPhoneCheck(cand('a', { phone: '+1 774 525 7008', location: 'battukrishna.reddy 9964@gmail.com' }))).toEqual([]);
    expect(locationPhoneCheck(cand('a', { phone: '+1 774 525 7008', location: 'Technical University Lucknow, India' }))).toEqual([]);
  });

  it('treats a name with credentials as the same person', () => {
    expect(compareNames('Mark Sivilich MBA --', 'Mark Sivilich')).toBe('same');
    const a = cand('a', { name: 'Mark Sivilich MBA --', email: 'msivilich@msn.com', phone: '302-588-8365' });
    const b = cand('b', { name: 'Mark Sivilich', email: 'msivilich@msn.com', phone: '302-588-8365' });
    expect(evaluateCandidate(a, indexOf(a, b), ['fake'], NOW).signals.map(s => s.signalType)).toEqual(['duplicate_record']);
  });

  it('treats unreadable names that share two contact details as the same person', () => {
    const a = cand('a', { name: 'RESUME', email: 'priya.s@gmail.com', phone: '7745257008' });
    const b = cand('b', { name: 'CURRICULUM VITAE', email: 'priya.s@gmail.com', phone: '7745257008' });
    expect(evaluateCandidate(a, indexOf(a, b), ['fake'], NOW).signals.map(s => s.signalType)).toEqual(['duplicate_record']);
  });
});

describe('resume checks', () => {
  it('flags overlapping full-time jobs at different employers', () => {
    const c = cand('a', { workHistory: [job('Engineer', 'Infosys', 'Jan 2018', 'Dec 2021'), job('Engineer', 'Wipro', 'Jan 2020', 'Dec 2022')] });
    const s = timelineChecks(c, NOW).find(x => x.signalType === 'overlapping_roles');
    expect(s?.severity).toBe('low');
    expect(s?.evidence.longestMonths).toBe(23);
  });

  it('ignores overlaps for promotions, side roles and short notice periods', () => {
    const c = cand('a', {
      workHistory: [
        job('Engineer', 'Infosys Ltd', 'Jan 2018', 'Jun 2020'),
        job('Senior Engineer', 'Infosys', 'Jan 2020', 'Dec 2022'),
        job('Freelance Consultant', 'Self', 'Jan 2019', 'Dec 2022'),
        job('Lead', 'TCS', 'Oct 2022', 'Present'),
      ],
    });
    expect(timelineChecks(c, NOW).some(s => s.signalType === 'overlapping_roles')).toBe(false);
  });

  it('ignores the same job listed twice and education programs', () => {
    const c = cand('a', {
      workHistory: [
        job('Supply Planning Lead', 'Capgemini Technology Services Ltd', 'Sep 2022', 'Present'),
        job('Career Timeline', 'Capgemini Technology Services Ltd as Team Lead', 'Sep 2022', 'Present'),
        job('Executive Management Development Program', 'University of California Santa Cruz', 'Jan 2024', 'Aug 2024'),
        job('Analyst', 'Ford Motors', 'May 2019', 'Sep 2022'),
      ],
    });
    expect(timelineChecks(c, NOW).some(s => s.signalType === 'overlapping_roles')).toBe(false);
  });

  it('flags two current jobs at different companies (dual employment)', () => {
    const c = cand('a', {
      workHistory: [job('Senior Salesforce QA Lead', 'Areya Technologies', '05/2021', 'Present'), job('Senior Salesforce QA', 'Solutionzhere Software Consulting', '12/2022', 'Present')],
    });
    expect(timelineChecks(c, NOW).find(s => s.signalType === 'overlapping_roles')?.severity).toBe('low');
  });

  it('marks 3 simultaneous employers as medium', () => {
    const c = cand('a', {
      workHistory: [job('Dev', 'A Corp', 'Jan 2020', 'Dec 2022'), job('Dev', 'B Corp', 'Jan 2020', 'Dec 2022'), job('Dev', 'C Corp', 'Jan 2020', 'Dec 2022')],
    });
    expect(timelineChecks(c, NOW).find(s => s.signalType === 'overlapping_roles')?.severity).toBe('medium');
  });

  it('does not treat year-only ranges that touch as overlaps', () => {
    const c = cand('a', { workHistory: [job('Dev', 'A Corp', '2018', '2020'), job('Dev', 'B Corp', '2020', '2022')] });
    expect(timelineChecks(c, NOW).some(s => s.signalType === 'overlapping_roles')).toBe(false);
  });

  it('reports gaps as info', () => {
    const c = cand('a', { workHistory: [job('Dev', 'A Corp', 'Jan 2015', 'Dec 2016'), job('Dev', 'B Corp', 'Jan 2019', 'Present')] });
    const s = timelineChecks(c, NOW).find(x => x.signalType === 'employment_gap');
    expect(s?.severity).toBe('info');
    expect(s?.evidence).toEqual({ gaps: [{ afterRole: 0, beforeRole: 1, months: 25 }] });
  });

  it('skips timeline checks on low-quality parses', () => {
    const c = cand('a', { dataQualityScore: 60, workHistory: [job('Dev', 'A', 'Jan 2018', 'Dec 2021'), job('Dev', 'B', 'Jan 2019', 'Dec 2022')] });
    expect(timelineChecks(c, NOW)).toEqual([]);
  });

  it('flags a claimed total much longer than the dated roles, only when all roles are dated', () => {
    const work = [job('Dev', 'A Corp', 'Jan 2021', 'Dec 2022'), job('Dev', 'B Corp', 'Jan 2023', 'Present')];
    expect(experienceClaimCheck(cand('a', { claimedYears: 12, workHistory: work }), NOW)[0]?.signalType).toBe('experience_claim_mismatch');
    expect(experienceClaimCheck(cand('a', { claimedYears: 6, workHistory: work }), NOW)).toEqual([]);
    const withUndated = [...work, job('Dev', 'C Corp', '', '')];
    expect(experienceClaimCheck(cand('a', { claimedYears: 12, workHistory: withUndated }), NOW)).toEqual([]);
  });

  it('reports impossible dates', () => {
    const c = cand('a', { workHistory: [job('Dev', 'A Corp', 'Jan 2022', 'Dec 2020'), job('Dev', 'B Corp', 'Jan 2023', 'Present')] });
    expect(timelineChecks(c, NOW).find(s => s.signalType === 'invalid_role_dates')?.severity).toBe('info');
  });
});

describe('checklist', () => {
  it('lists passed, flagged and could-not-run checks in plain language', () => {
    const a = cand('a', {
      name: 'Priya Sharma', email: 'priya.s@gmail.com', phone: '+1 774 525 7008',
      workHistory: [job('Engineer', 'Infosys', 'Jan 2018', 'Dec 2021'), job('Engineer', 'Wipro', 'Jan 2020', 'Dec 2022')],
    });
    const b = cand('b', { name: 'Rahul Verma', phone: '(774) 525-7008' });
    const r = evaluateCandidate(a, indexOf(a, b), ['fake', 'resume'], NOW, 11032);
    const byId = Object.fromEntries(r.checklist.map(i => [i.id, i]));
    expect(byId.name.status).toBe('passed');
    expect(byId.email).toMatchObject({ status: 'passed', detail: 'Not used by any of 11,031 other candidates' });
    expect(byId.phone).toMatchObject({ status: 'flagged', severity: 'high' });
    expect(byId.linkedin).toMatchObject({ status: 'skipped', detail: 'No LinkedIn link on the resume' });
    expect(byId.overlaps).toMatchObject({ status: 'flagged', severity: 'low' });
    expect(byId.gaps.status).toBe('passed');
    expect(byId.experience).toMatchObject({ status: 'skipped' });
  });

  it('explains why resume checks could not run on an unclear resume', () => {
    const c = cand('a', { dataQualityScore: 50, workHistory: [job('Dev', 'A', 'Jan 2018', 'Dec 2021')] });
    const r = evaluateCandidate(c, indexOf(c), ['resume'], NOW);
    expect(r.checklist.every(i => i.status === 'skipped')).toBe(true);
    expect(r.checklist.find(i => i.id === 'overlaps')?.detail).toMatch(/not read clearly/);
  });
});

describe('placeholder / template details', () => {
  it('flags a filled-in resume template as high', () => {
    const c = cand('a', {
      name: 'Maple Dr.', email: 'email@email.com', phone: '617-555-1234', location: 'Anywhere, MA',
      templatePhrases: ['Describe the tasks…'],
    });
    const r = evaluateCandidate(c, indexOf(c), ['fake'], NOW);
    expect(r.signals.find(s => s.signalType === 'placeholder_details')?.severity).toBe('high');
    const byId = Object.fromEntries(r.checklist.map(i => [i.id, i]));
    expect(byId.name).toMatchObject({ status: 'flagged', severity: 'high' });
    expect(byId.email).toMatchObject({ status: 'flagged', severity: 'high' });
    expect(byId.phone.detail).toMatch(/555/);
    expect(byId.template.status).toBe('flagged');
  });

  it('marks a single sample detail as medium', () => {
    const c = cand('a', { email: 'priya@example.com' });
    expect(evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.find(s => s.signalType === 'placeholder_details')?.severity).toBe('medium');
  });

  it('does not flag common innocent cases', async () => {
    const { placeholderEmail } = await import('../utils/placeholders.js');
    expect(placeholderEmail('kalpeshwani@email.com')).toBeNull(); // email.com is a real provider
    for (const c of [
      cand('a', { name: 'Priyanka Sharma', phone: '8285555242' }),          // Indian mobile containing 555
      cand('b', { name: 'Delhi High Court' }),                              // heading read as the name
      cand('c', { name: 'Safronia Fife', location: 'Anywhere, USA' }),      // "open to relocate"
    ]) {
      expect(evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.some(s => s.signalType === 'placeholder_details')).toBe(false);
    }
  });

  it('leaves real details alone', () => {
    const c = cand('a', { name: 'Priya Sharma', email: 'priya.s@gmail.com', phone: '+91 98731 11738', location: 'Pune, India' });
    const r = evaluateCandidate(c, indexOf(c), ['fake'], NOW);
    expect(r.signals.some(s => s.signalType === 'placeholder_details')).toBe(false);
    expect(r.checklist.find(i => i.id === 'template')?.status).toBe('passed');
  });

  it('detects common template phrases', async () => {
    const { findTemplatePhrases, fictionalPhone } = await import('../utils/placeholders.js');
    expect(findTemplatePhrases('Describe the tasks and responsibilities of the job; be specific and use numbers')).toHaveLength(2);
    expect(findTemplatePhrases('Led a team of 5 engineers delivering payments APIs')).toEqual([]);
    expect(fictionalPhone('(212) 555-0147')?.strong).toBe(true);
    expect(fictionalPhone('+1 617 555 1234')?.strong).toBe(true);
    expect(fictionalPhone('8285555242')?.strong).toBe(false);
    expect(fictionalPhone('+91 98555 12345')).toBeNull();
  });
});

describe('online profiles (GitHub / Stack Overflow)', () => {
  const gh = (over: Record<string, unknown> = {}) => ({
    status: 'ok' as const, fetchedAt: NOW.toISOString(),
    data: { login: 'priyas', name: 'Priya Sharma', type: 'User', createdAt: '2016-03-01T00:00:00Z', publicRepos: 20, followers: 5,
      ownRepos: 14, forkedRepos: 6, languages: ['Python', 'TypeScript'], lastPushAt: '2026-10-01T00:00:00Z', ...over },
  });

  it('passes a real, matching, active GitHub account and describes it', () => {
    const c = cand('a', { githubUrl: 'https://github.com/priyas', skills: ['python', 'react'], online: { github: gh() } });
    const r = evaluateCandidate(c, indexOf(c), ['fake'], NOW);
    expect(r.signals.some(s => s.signalType === 'github_profile')).toBe(false);
    const item = r.checklist.find(i => i.id === 'github')!;
    expect(item.status).toBe('passed');
    expect(item.detail).toMatch(/account since 2016 · 14 own repos/);
  });

  it('flags a GitHub link to an account that does not exist', () => {
    const c = cand('a', { githubUrl: 'https://github.com/nobody-xyz', online: { github: { status: 'not_found', fetchedAt: NOW.toISOString() } } });
    const s = evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.find(x => x.signalType === 'github_profile');
    expect(s).toMatchObject({ severity: 'medium', title: 'GitHub account does not exist' });
  });

  it('flags a brand-new GitHub account under someone else\'s name as high', () => {
    const c = cand('a', { githubUrl: 'https://github.com/rv', online: { github: gh({ name: 'Rahul Verma', createdAt: '2026-11-01T00:00:00Z' }) } });
    expect(evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.find(x => x.signalType === 'github_profile')?.severity).toBe('high');
  });

  it('notes when repo languages match none of the claimed skills', () => {
    const c = cand('a', { githubUrl: 'https://github.com/priyas', skills: ['java', 'spring boot', 'kotlin'], online: { github: gh({ languages: ['Python', 'Jupyter Notebook'] }) } });
    expect(evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.find(x => x.signalType === 'github_profile')?.severity).toBe('low');
  });

  it('never penalises a missing GitHub or Stack Overflow profile', () => {
    const c = cand('a');
    const r = evaluateCandidate(c, indexOf(c), ['fake'], NOW);
    expect(r.checklist.find(i => i.id === 'github')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/not required/) });
    expect(r.checklist.find(i => i.id === 'stackoverflow')?.status).toBe('skipped');
  });

  it('says when GitHub could not be reached instead of guessing', () => {
    const c = cand('a', { githubUrl: 'https://github.com/priyas', online: { github: { status: 'error', message: 'GitHub rate limit reached' } } });
    expect(evaluateCandidate(c, indexOf(c), ['fake'], NOW).checklist.find(i => i.id === 'github')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/rate limit/) });
  });

  it('reads a Stack Overflow profile and only lightly flags a different display name', () => {
    const so = { status: 'ok' as const, fetchedAt: NOW.toISOString(), data: { userId: '123', displayName: 'Rahul Verma', createdAt: '2015-01-01T00:00:00Z', reputation: 4210, lastAccessAt: null, topTags: ['python'] } };
    const c = cand('a', { stackoverflowId: '123', online: { stackoverflow: so } });
    expect(evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.find(x => x.signalType === 'stackoverflow_profile')?.severity).toBe('low');
  });

  it('finds a Stack Overflow link in the resume text', async () => {
    const { stackoverflowUserId } = await import('../utils/normalize.js');
    expect(stackoverflowUserId(null, 'Profiles: https://stackoverflow.com/users/22656/jon-skeet')).toBe('22656');
  });
});

describe('resume vs. job description', () => {
  const JD_TEXT = [
    'Design and build scalable data pipelines on Databricks using PySpark and Delta Lake.',
    'Collaborate with data scientists to productionise machine learning models across the enterprise.',
    'Implement data quality frameworks and monitoring for critical financial reporting datasets.',
    'Own the migration of legacy ETL workloads from Informatica to the modern lakehouse platform.',
    'Strong knowledge of USCSI processes and Immigrtion casework is a plus; US Immigration exposure preferred.',
  ].join('\n');
  const job = (over: Record<string, unknown> = {}) => ({
    id: 'job1', role: 'Senior Data Engineer', company: 'Dentsply', requiredSkills: ['PySpark', 'Databricks', 'Delta Lake', 'Airflow', 'SQL'],
    experienceMin: 7, text: JD_TEXT, source: 'project' as const, ...over,
  });

  it('flags resume bullets pasted from the JD and shows them side by side', () => {
    const text = 'Senior engineer.\n' + JD_TEXT.split('\n').slice(0, 4).join('\n') + '\nLed a team of five.';
    const c = cand('a', { text, jobs: [job()] });
    const s = evaluateCandidate(c, indexOf(c), ['resume'], NOW).signals.find(x => x.signalType === 'jd_text_copied');
    expect(s?.severity).toBe('medium');
    expect((s?.evidence.pairs as any[])[0]).toMatchObject({ jd: expect.stringContaining('Databricks'), resume: expect.stringContaining('Databricks') });
  });

  it('does not flag a resume that only uses the JD keywords (normal tailoring)', () => {
    const text = 'Built ETL pipelines in PySpark on Databricks and Delta Lake for a retail client; scheduled jobs with Airflow and tuned SQL. '.repeat(3);
    const c = cand('a', { text, skills: ['pyspark', 'databricks', 'airflow'], jobs: [job()] });
    const r = evaluateCandidate(c, indexOf(c), ['resume'], NOW);
    expect(r.signals.some(x => x.signalType.startsWith('jd_'))).toBe(false);
    expect(r.checklist.find(i => i.id === 'jd_copied')?.status).toBe('passed');
  });

  it('catches the JD typos repeated in the resume', async () => {
    const { jdTypos } = await import('../checks/resume/jd-checks.js');
    // Word list: how many resumes contain each word. "immigration" is common, the typo is not.
    const vocab = new Map<string, number>([['immigration', 400], ['uscis', 60], ['model', 3000], ['models', 2500], ['roles', 5000], ['rules', 900]]);
    const typos = jdTypos(`${JD_TEXT}\nBuild models and rules for roles.`, vocab);
    expect(typos).toContain('immigrtion');
    expect(typos).toContain('uscsi');
    expect(typos).not.toContain('model');
    expect(typos).not.toContain('rules');
    expect(jdTypos(JD_TEXT, null)).toEqual([]); // no word list → no typo guesses
    const c = cand('a', { text: 'Handled Immigrtion casework for clients and USCSI filings. '.repeat(5), jobs: [job({ typos })] });
    expect(evaluateCandidate(c, indexOf(c), ['resume'], NOW).signals.find(x => x.signalType === 'jd_typos_copied')?.severity).toBeDefined();
  });

  it('flags an experience claim stretched to the JD minimum', () => {
    const c = cand('a', {
      claimedYears: 7, jobs: [job()],
      workHistory: [job2('Engineer', 'A Corp', 'Jan 2023', 'Dec 2024'), job2('Engineer', 'B Corp', 'Jan 2025', 'Present')],
    });
    expect(evaluateCandidate(c, indexOf(c), ['resume'], NOW).signals.find(x => x.signalType === 'jd_experience_stretched')?.severity).toBe('medium');
  });

  it('says plainly when no job description is linked', () => {
    const c = cand('a');
    const r = evaluateCandidate(c, indexOf(c), ['resume'], NOW);
    expect(r.checklist.find(i => i.id === 'jd_copied')).toMatchObject({ status: 'skipped', detail: 'No job description linked to this candidate' });
  });
});

describe('earlier versions of the resume', () => {
  const prev = (work: WorkHistoryEntry[], over: Record<string, unknown> = {}) => ({
    kind: 'version' as const, recordedAt: '2026-06-01T00:00:00Z', label: 'the version uploaded 2026-06-01',
    experienceYears: null, claimedYears: 5, workHistory: work, skills: ['python'], ...over,
  });

  it('flags changed employment dates as high', () => {
    const c = cand('a', { workHistory: [job2('Engineer', 'Infosys', 'Jan 2016', 'Dec 2020')], previousVersions: [prev([job2('Engineer', 'Infosys', 'Jan 2018', 'Dec 2020')])] });
    const s = evaluateCandidate(c, indexOf(c), ['fake'], NOW).signals.find(x => x.signalType === 'resume_version_changes');
    expect(s?.severity).toBe('high');
    expect(s?.explanation).toMatch(/Dates at Infosys changed/);
  });

  it('treats added skills as normal tailoring, not a red flag', () => {
    const work = [job2('Engineer', 'Infosys', 'Jan 2018', 'Dec 2020')];
    const c = cand('a', { workHistory: work, skills: ['python', 'a', 'b', 'c', 'd', 'e'], previousVersions: [prev(work)] });
    const r = evaluateCandidate(c, indexOf(c), ['fake'], NOW);
    expect(r.signals.find(x => x.signalType === 'resume_version_changes')?.severity).toBe('info');
    expect(r.verdict).not.toBe('LIKELY FAKE');
  });
});

describe('remark', () => {
  it('writes a plain verdict, the reasons and the next step', () => {
    const c = cand('a', { name: 'Maple Dr.', email: 'email@email.com', phone: '617-555-1234', templatePhrases: ['Describe the tasks…'] });
    const r = evaluateCandidate(c, indexOf(c), ['fake', 'resume'], NOW, 11000);
    expect(r.verdict).toBe('LIKELY FAKE');
    expect(r.remark).toMatch(/^Likely fake\. /);
    expect(r.remark).toMatch(/email@email\.com/);
    expect(r.remark).toMatch(/Do not submit until/);
  });

  it('says what was checked when the candidate looks genuine', () => {
    const c = cand('a', {
      name: 'Priya Sharma', email: 'priya.s@gmail.com', phone: '+91 98731 11738', linkedinUrl: 'https://linkedin.com/in/priya-sharma-1',
      githubUrl: 'https://github.com/priyas', stackoverflowId: '1', textHash: 'abc', contentHashes: ['x'],
      workHistory: [job2('Engineer', 'Infosys', 'Jan 2018', 'Dec 2021'), job2('Senior Engineer', 'TCS', 'Jan 2022', 'Present')],
    });
    const r = evaluateCandidate(c, indexOf(c), ['fake', 'resume'], NOW, 11000);
    expect(r.verdict).toBe('LOOKS GENUINE');
    expect(r.remark).toMatch(/^Looks genuine\. Compared with 11,000 candidates/);
    expect(r.remark).toMatch(/No job description was linked/);
  });
});
