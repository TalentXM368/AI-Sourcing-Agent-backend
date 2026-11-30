import { normalizeForComparison, tokenSetRatio } from '../../../candidate-resolution/utils/string-similarity.js';
import { SKILL_ALIASES } from '../../../candidate-intelligence/constants/skill-aliases.js';
import { MIN_QUALITY_FOR_EXPERIENCE_CLAIM } from '../../constants.js';
import { parseTimeline, totalMonths } from './timeline.js';
import type { JobRef, TrustCandidate, TrustSeverity, TrustSignal } from '../../types.js';

/**
 * Resume vs. the job description it was submitted for.
 *
 * Tailoring a resume to a job is normal and is never flagged on its own
 * (reordering skills, using the JD's terms). These checks only look for
 * copying the JD's own text, copying its typos, and claims bent to fit it.
 */

const SHINGLE = 6;
const MIN_SEGMENT_WORDS = 8;
/** Share of a JD sentence's 6-word phrases that must appear in the resume to count as copied. */
const COPY_RATIO = 0.6;
const COPIED_MEDIUM = 3;
const COPIED_HIGH = 8;

function words(text: string): string[] {
  return normalizeForComparison(text).split(' ').filter(Boolean);
}

function shingles(ws: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + SHINGLE <= ws.length; i++) out.push(ws.slice(i, i + SHINGLE).join(' '));
  return out;
}

/** JD sentences / bullet points long enough to be distinctive. */
export function jdSegments(text: string): string[] {
  return text
    .split(/\r?\n|(?<=[.!?;])\s+|\s[•●▪◦·]\s|\s-\s/)
    .map(s => s.replace(/^[\s•●▪◦·*\-–—\d.)]+/, '').trim())
    .filter(s => words(s).length >= MIN_SEGMENT_WORDS);
}

/** Resume lines, used to show which resume line matched a JD line. */
function resumeLines(text: string): string[] {
  return text.split(/\r?\n|(?<=[.!?;])\s+/).map(s => s.trim()).filter(s => words(s).length >= 4);
}

export interface CopiedPair { jd: string; resume: string; overlap: number }

/** JD sentences that appear (mostly word for word) in the resume. */
export function findCopiedJdText(resumeText: string, jdText: string): CopiedPair[] {
  const resumeShingles = new Set(shingles(words(resumeText)));
  if (!resumeShingles.size) return [];
  const lines = resumeLines(resumeText).map(l => ({ line: l, sh: new Set(shingles(words(l))) }));
  const pairs: CopiedPair[] = [];
  const seen = new Set<string>();
  for (const seg of jdSegments(jdText)) {
    const key = normalizeForComparison(seg);
    if (seen.has(key)) continue;
    seen.add(key);
    const sh = shingles(words(seg));
    if (!sh.length) continue;
    const hit = sh.filter(s => resumeShingles.has(s)).length / sh.length;
    if (hit < COPY_RATIO) continue;
    // The resume line sharing the most phrases with this JD sentence.
    let best = { line: '', n: -1 };
    for (const l of lines) {
      const n = sh.filter(s => l.sh.has(s)).length;
      if (n > best.n) best = { line: l.line, n };
    }
    pairs.push({ jd: seg, resume: best.line || seg, overlap: Math.round(hit * 100) / 100 });
  }
  return pairs;
}

// ─── Typos ───────────────────────────────────────────────────

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Adjacent swap ("uscsi" / "uscis").
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
    }
  }
  return dp[a.length][b.length];
}

const KNOWN_TERMS = new Set<string>(
  Object.entries(SKILL_ALIASES as Record<string, string | string[]>)
    .flatMap(([k, v]) => [k, ...(Array.isArray(v) ? v : [v])])
    .flatMap(t => normalizeForComparison(String(t)).split(' '))
    .filter(t => t.length >= 4),
);
// Common words a typo of which would be too generic to mean anything when copied.
const COMMON_MISSPELLINGS = new Set(['managment', 'enviroment', 'developement', 'responsibilites', 'experiance', 'knowlege', 'sucessful', 'occured', 'recieve', 'seperate']);

/** Rough stem, so word endings ("model"/"models", "rule"/"ruled") are never mistaken for typos. */
function stem(w: string): string {
  return w.replace(/(ations?|ings?|ers?|ed|es|s|ly|ment|ments)$/, '');
}

/** A typo must be nearly absent from resumes, while the word it misspells is common. */
const TYPO_MAX_DF = 3;
const CORRECT_MIN_DF = 20;

/**
 * Misspelled words in the JD, judged against how often words appear across all
 * resumes (`vocab`: word → number of resumes containing it). Without the word list
 * no typos are reported, since real words can't be told from typos.
 */
export function jdTypos(jdText: string, vocab: Map<string, number> | null | undefined): string[] {
  if (!vocab || !vocab.size) return [];
  const jdWords = [...new Set(words(jdText).filter(w => /^[a-z]+$/.test(w) && w.length >= 5 && w.length <= 20))];
  const typos: string[] = [];
  for (const w of jdWords) {
    if (KNOWN_TERMS.has(w) || COMMON_MISSPELLINGS.has(w) || (vocab.get(w) ?? 0) > TYPO_MAX_DF) continue;
    const candidates = [...jdWords, ...KNOWN_TERMS];
    let correct = candidates.find(o => o !== w && (vocab.get(o) ?? 0) >= CORRECT_MIN_DF && editDistance(w, o) === 1 && stem(o) !== stem(w));
    if (!correct) {
      for (const [o, n] of vocab) {
        if (n >= CORRECT_MIN_DF && o[0] === w[0] && Math.abs(o.length - w.length) <= 1 && editDistance(w, o) === 1 && stem(o) !== stem(w)) { correct = o; break; }
      }
    }
    if (correct) typos.push(w);
  }
  return typos;
}

// ─── Checks ──────────────────────────────────────────────────

function jobLabel(j: JobRef): string {
  return `"${j.role}"${j.company ? ` (${j.company})` : ''}`;
}

/** Skill names short enough to look for in a resume (JDs sometimes list whole sentences). */
function checkableSkills(j: JobRef): string[] {
  // Very short skills ("go", "r") also match everyday words, so they're left out.
  return j.requiredSkills.map(s => s.trim()).filter(s => s.length >= 3 && s.split(/\s+/).length <= 4);
}

function containsTerm(haystack: string, term: string): boolean {
  const t = normalizeForComparison(term);
  if (!t) return false;
  return (` ${haystack} `).includes(` ${t} `);
}

export function jdChecks(c: TrustCandidate, now: Date = new Date()): TrustSignal[] {
  const signals: TrustSignal[] = [];
  const jobs = c.jobs ?? [];
  if (!jobs.length) return signals;
  const resumeText = c.text ?? '';
  const resumeNorm = normalizeForComparison(resumeText);
  const workText = normalizeForComparison(c.workHistory.map(w => [w.title, w.company, w.description, ...(w.achievements ?? [])].join(' ')).join(' '));

  // 1. JD text copied into the resume (worst JD wins).
  if (resumeText.length >= 200) {
    let worst: { job: JobRef; pairs: CopiedPair[] } | null = null;
    for (const job of jobs) {
      const pairs = findCopiedJdText(resumeText, job.text);
      if (!worst || pairs.length > worst.pairs.length) worst = { job, pairs };
    }
    if (worst && worst.pairs.length >= COPIED_MEDIUM) {
      const n = worst.pairs.length;
      signals.push({
        section: 'resume', signalType: 'jd_text_copied', severity: n >= COPIED_HIGH ? 'high' : 'medium',
        fingerprint: `jd_text_copied:${worst.job.id}`,
        title: `Copies ${n} sentences from the job description`,
        explanation: `${n} sentences from the ${jobLabel(worst.job)} job description appear almost word for word in the resume, e.g. "${worst.pairs[0].jd.slice(0, 140)}". Using the JD's keywords is normal; pasting its sentences as your own experience is not. Ask the candidate to describe this work in their own words.`,
        evidence: { jobId: worst.job.id, jobRole: worst.job.role, pairs: worst.pairs.slice(0, 12) },
        relatedCandidateIds: [],
      });
    }
  }

  // 2. The JD's own typos repeated in the resume.
  for (const job of jobs) {
    const copied = (job.typos ?? []).filter(t => containsTerm(resumeNorm, t));
    if (copied.length) {
      signals.push({
        section: 'resume', signalType: 'jd_typos_copied', severity: copied.length >= 2 ? 'high' : 'medium',
        fingerprint: `jd_typos_copied:${job.id}`,
        title: 'Repeats spelling mistakes from the job description',
        explanation: `The resume contains ${copied.map(t => `"${t}"`).join(', ')}, the same misspelling${copied.length > 1 ? 's' : ''} found in the ${jobLabel(job)} job description. A candidate writing about their own experience would rarely make the recruiter's exact typo; this suggests text was copied from the JD.`,
        evidence: { jobId: job.id, jobRole: job.role, typos: copied },
        relatedCandidateIds: [],
      });
      break;
    }
  }

  // 3. JD skills claimed but never used in any job.
  if (workText.length >= 200) {
    for (const job of jobs) {
      const claimed = checkableSkills(job).filter(s => containsTerm(resumeNorm, s) || c.skills.includes(s.toLowerCase()));
      const unsupported = claimed.filter(s => !containsTerm(workText, s));
      if (claimed.length >= 4 && unsupported.length / claimed.length >= 0.75) {
        signals.push({
          section: 'resume', signalType: 'jd_skills_unsupported', severity: 'low',
          fingerprint: `jd_skills_unsupported:${job.id}`,
          title: 'Job skills listed but not used in any role',
          explanation: `${unsupported.length} of the ${claimed.length} ${jobLabel(job)} skills on the resume (${unsupported.slice(0, 5).join(', ')}) appear only in the skills list, not in any job description. They may have been added to match the JD; ask where they were used.`,
          evidence: { jobId: job.id, jobRole: job.role, claimed, unsupported },
          relatedCandidateIds: [],
        });
        break;
      }
    }
  }

  // 4. Experience claim matching the JD minimum while the jobs don't add up.
  const { dated, undated, invalid } = parseTimeline(c, now);
  if (c.claimedYears !== null && (c.dataQualityScore ?? 0) >= MIN_QUALITY_FOR_EXPERIENCE_CLAIM && dated.length >= 2 && !undated && !invalid.length) {
    const computed = Math.round((totalMonths(dated) / 12) * 10) / 10;
    const job = jobs.find(j => j.experienceMin !== null && c.claimedYears! >= j.experienceMin && computed < j.experienceMin - 1);
    if (job && c.claimedYears - computed >= 2) {
      signals.push({
        section: 'resume', signalType: 'jd_experience_stretched', severity: 'medium',
        fingerprint: `jd_experience_stretched:${job.id}`,
        title: 'Experience claim fits the job, the dates don\'t',
        explanation: `The ${jobLabel(job)} job asks for ${job.experienceMin}+ years. The resume claims ${c.claimedYears} years, but its dated jobs add up to about ${computed}. Ask the candidate to account for the missing years.`,
        evidence: { jobId: job.id, jobRole: job.role, required: job.experienceMin, claimed: c.claimedYears, computed },
        relatedCandidateIds: [],
      });
    }
  }

  // 5. Most recent title is the JD's title, but that job's description has nothing from the JD.
  const latest = [...dated].sort((a, b) => b.end - a.end || b.start - a.start)[0];
  const latestEntry = latest ? c.workHistory[latest.index] : c.workHistory[0];
  if (latestEntry?.title && (latestEntry.description?.length ?? 0) >= 80) {
    for (const job of jobs) {
      const role = normalizeForComparison(job.role);
      if (role.split(' ').length < 2) continue;
      if (normalizeForComparison(latestEntry.title) !== role && tokenSetRatio(normalizeForComparison(latestEntry.title), role) < 0.95) continue;
      const desc = normalizeForComparison([latestEntry.description, ...(latestEntry.achievements ?? [])].join(' '));
      const skillsInRole = checkableSkills(job).filter(s => containsTerm(desc, s));
      if (skillsInRole.length === 0) {
        signals.push({
          section: 'resume', signalType: 'jd_title_mirrored', severity: 'low',
          fingerprint: `jd_title_mirrored:${job.id}`,
          title: 'Current title copies the job title',
          explanation: `The most recent title is "${latestEntry.title}", the same as the ${jobLabel(job)} job, but that role's description mentions none of the job's skills. The title may have been changed to match; confirm it with the employer.`,
          evidence: { jobId: job.id, jobRole: job.role, title: latestEntry.title, company: latestEntry.company },
          relatedCandidateIds: [],
        });
        break;
      }
    }
  }

  return signals;
}

/** Highest severity among signals (helper for the checklist). */
export function maxSeverity(list: TrustSignal[]): TrustSeverity | undefined {
  const rank: Record<TrustSeverity, number> = { info: 0, low: 1, medium: 2, high: 3 };
  return list.reduce<TrustSeverity | undefined>((a, s) => (!a || rank[s.severity] > rank[a] ? s.severity : a), undefined);
}
