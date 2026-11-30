import { compareNames } from '../../utils/normalize.js';
import type { GithubProfile, StackOverflowProfile } from '../../online/profiles.js';
import type { TrustCandidate, TrustSeverity, TrustSignal } from '../../types.js';

/**
 * Checks on public profiles the candidate linked on their resume. Not having a
 * GitHub or Stack Overflow profile is never held against anyone: these only run
 * when a link is on the resume, and only flag a link that is broken, belongs to
 * someone else, or was created very recently.
 */

const DAY_MS = 24 * 3600 * 1000;
const NEW_ACCOUNT_DAYS = 60;
const RANK: Record<TrustSeverity, number> = { info: 0, low: 1, medium: 2, high: 3 };

interface Finding { reason: string; severity: TrustSeverity }

/** Programming languages a candidate can claim, mapped from common skills/frameworks. */
const SKILL_LANGUAGE: Record<string, string> = {
  python: 'python', django: 'python', flask: 'python', fastapi: 'python', pandas: 'python', numpy: 'python', pytorch: 'python', tensorflow: 'python',
  javascript: 'javascript', js: 'javascript', 'node.js': 'javascript', nodejs: 'javascript', node: 'javascript', react: 'javascript', 'react.js': 'javascript',
  reactjs: 'javascript', angular: 'javascript', vue: 'javascript', 'vue.js': 'javascript', 'next.js': 'javascript', express: 'javascript', typescript: 'javascript',
  java: 'java', spring: 'java', 'spring boot': 'java', kotlin: 'kotlin', scala: 'scala',
  'c#': 'c#', '.net': 'c#', 'asp.net': 'c#', dotnet: 'c#', 'c++': 'c++', c: 'c',
  go: 'go', golang: 'go', rust: 'rust', ruby: 'ruby', rails: 'ruby', 'ruby on rails': 'ruby',
  php: 'php', laravel: 'php', swift: 'swift', ios: 'swift', dart: 'dart', flutter: 'dart', r: 'r',
};

/** GitHub language name → the same groups as above. */
function repoLanguageGroup(lang: string): string | null {
  const l = lang.toLowerCase();
  if (l === 'jupyter notebook') return 'python';
  if (['javascript', 'typescript', 'vue', 'svelte'].includes(l)) return 'javascript';
  if (['c#', 'f#'].includes(l)) return 'c#';
  if (['objective-c', 'swift'].includes(l)) return 'swift';
  return Object.values(SKILL_LANGUAGE).includes(l) ? l : null;
}

function yearsAgo(iso: string | null, now: Date): string {
  if (!iso) return 'never';
  const days = Math.floor((now.getTime() - new Date(iso).getTime()) / DAY_MS);
  if (days < 1) return 'today';
  if (days < 60) return `${days} day${days === 1 ? '' : 's'} ago`;
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

function summarise(findings: Finding[]): TrustSeverity {
  return findings.reduce<TrustSeverity>((a, f) => (RANK[f.severity] > RANK[a] ? f.severity : a), 'info');
}

/** One-line description of a GitHub profile for the checklist. */
export function describeGithub(g: GithubProfile, now: Date = new Date()): string {
  const parts = [`@${g.login}`, `account since ${new Date(g.createdAt).getFullYear()}`,
    `${g.ownRepos} own repo${g.ownRepos === 1 ? '' : 's'}`];
  if (g.lastPushAt) parts.push(`last active ${yearsAgo(g.lastPushAt, now)}`);
  if (g.languages.length) parts.push(g.languages.slice(0, 3).join(', '));
  return parts.join(' · ');
}

export function describeStackOverflow(s: StackOverflowProfile): string {
  const parts = [s.displayName, `member since ${new Date(s.createdAt).getFullYear()}`, `${s.reputation.toLocaleString('en-US')} reputation`];
  if (s.topTags.length) parts.push(`top tags: ${s.topTags.slice(0, 3).join(', ')}`);
  return parts.join(' · ');
}

export function githubFindings(c: TrustCandidate, g: GithubProfile, now: Date = new Date()): Finding[] {
  const findings: Finding[] = [];
  if (g.type === 'Organization') {
    findings.push({ severity: 'low', reason: `@${g.login} is an organization account, not a personal profile` });
    return findings;
  }
  const ageDays = (now.getTime() - new Date(g.createdAt).getTime()) / DAY_MS;
  const newAccount = ageDays < NEW_ACCOUNT_DAYS;
  const nameMismatch = !!g.name && compareNames(c.name, g.name) === 'different';
  if (nameMismatch) findings.push({ severity: 'medium', reason: `The GitHub account belongs to "${g.name}", not ${c.name}` });
  if (newAccount) findings.push({ severity: 'low', reason: `The GitHub account was created only ${Math.max(0, Math.floor(ageDays))} days ago` });
  if (nameMismatch && newAccount) findings.push({ severity: 'high', reason: 'A brand-new account under someone else\'s name is a strong sign the profile was borrowed or made for this application' });

  if (g.ownRepos === 0) {
    findings.push({ severity: 'info', reason: g.forkedRepos ? `No projects of their own (only ${g.forkedRepos} copied/forked repos)` : 'No public projects' });
  } else if (g.lastPushAt && now.getTime() - new Date(g.lastPushAt).getTime() > 2 * 365 * DAY_MS) {
    findings.push({ severity: 'info', reason: `No public activity since ${new Date(g.lastPushAt).getFullYear()}` });
  }

  // Claimed languages vs. what their own repos are written in.
  const claimed = new Set(c.skills.map(s => SKILL_LANGUAGE[s]).filter(Boolean));
  const used = new Set(g.languages.map(repoLanguageGroup).filter((l): l is string => !!l));
  if (claimed.size >= 2 && g.ownRepos >= 3 && used.size > 0 && ![...claimed].some(l => used.has(l))) {
    findings.push({ severity: 'low', reason: `Their repos are in ${g.languages.slice(0, 3).join(', ')}, none of the languages the resume lists (${[...claimed].slice(0, 4).join(', ')})` });
  }
  return findings;
}

export function stackOverflowFindings(c: TrustCandidate, s: StackOverflowProfile, now: Date = new Date()): Finding[] {
  const findings: Finding[] = [];
  const ageDays = (now.getTime() - new Date(s.createdAt).getTime()) / DAY_MS;
  // Display names are often nicknames, so a mismatch is only a minor point here.
  if (compareNames(c.name, s.displayName) === 'different') {
    findings.push({ severity: 'low', reason: `The Stack Overflow profile is under the name "${s.displayName}"` });
  }
  if (ageDays < NEW_ACCOUNT_DAYS) findings.push({ severity: 'low', reason: `The Stack Overflow account was created only ${Math.max(0, Math.floor(ageDays))} days ago` });
  return findings;
}

export function onlineProfileChecks(c: TrustCandidate, now: Date = new Date()): TrustSignal[] {
  const signals: TrustSignal[] = [];
  const gh = c.online?.github;
  if (gh && gh.status !== 'error') {
    const findings: Finding[] = gh.status === 'not_found'
      ? [{ severity: 'medium', reason: 'The GitHub link on the resume points to an account that does not exist' }]
      : githubFindings(c, gh.data, now);
    if (findings.length) {
      const severity = summarise(findings);
      signals.push({
        section: 'fake', signalType: 'github_profile', severity,
        fingerprint: 'github_profile',
        title: gh.status === 'not_found' ? 'GitHub account does not exist' : severity === 'info' ? 'Little public GitHub activity' : 'GitHub profile does not match',
        explanation: findings.map(f => f.reason).join('. ') + '.',
        evidence: { profile: gh.status === 'ok' ? gh.data : null, findings },
        relatedCandidateIds: [],
      });
    }
  }
  const so = c.online?.stackoverflow;
  if (so && so.status !== 'error') {
    const findings: Finding[] = so.status === 'not_found'
      ? [{ severity: 'medium', reason: 'The Stack Overflow link on the resume points to a profile that does not exist' }]
      : stackOverflowFindings(c, so.data, now);
    if (findings.length) {
      signals.push({
        section: 'fake', signalType: 'stackoverflow_profile', severity: summarise(findings),
        fingerprint: 'stackoverflow_profile',
        title: so.status === 'not_found' ? 'Stack Overflow profile does not exist' : 'Stack Overflow profile does not match',
        explanation: findings.map(f => f.reason).join('. ') + '.',
        evidence: { profile: so.status === 'ok' ? so.data : null, findings },
        relatedCandidateIds: [],
      });
    }
  }
  return signals;
}
