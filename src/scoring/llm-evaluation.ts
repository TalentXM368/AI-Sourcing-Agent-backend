/**
 * AI rating of candidate-job fit (part of the match score).
 *
 * Privacy (2026-12-03): candidate data is no longer sent to free public AI services
 * (Pollinations, with Groq as fallback), with which there was no data agreement. The
 * rating now uses Claude Haiku 5.5 on the company's Anthropic account (cheap: about
 * $0.0002 per rating). Without an Anthropic key, or with MATCH_AI_RATING=off, the
 * rating is skipped and the match score uses skills, experience and embeddings only
 * (scoring/index.ts already handles a missing rating).
 *
 * Fairness: the profile sent for rating never includes the candidate's name, contact
 * details or graduation years, the candidate's name is removed from free text, and
 * employment gaps are not treated as a red flag (they penalize caregivers and people
 * with health issues without saying anything about job fit).
 */
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import * as z from 'zod/v4'

/** Cheapest current Claude model; ample for a 0-100 fit rating. Override with MATCH_AI_MODEL. */
const MATCH_AI_MODEL = process.env.MATCH_AI_MODEL || 'claude-haiku-5-5'

/** True when the AI rating can run: an Anthropic credential is set and it isn't switched off. */
export function isMatchAiEnabled(): boolean {
  if (process.env.MATCH_AI_RATING === 'off') return false
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
}

/**
 * The AI rating is a FALLBACK: it runs only when the normal (rule + embedding) score
 * can't judge the match properly. Returns why, or null when the normal score is enough.
 */
export function aiFallbackReason(
  candidate: any,
  job: any,
  opts: { hasEmbeddings: boolean },
): string | null {
  const requiredSkills = Array.isArray(job?.required_skills) ? job.required_skills.filter(Boolean) : []
  const skills = Array.isArray(candidate?.skills) ? candidate.skills.filter(Boolean) : []
  const workHistory = Array.isArray(candidate?.work_history) ? candidate.work_history : []
  if (!opts.hasEmbeddings) return 'no embeddings for the candidate or the job'
  if (requiredSkills.length === 0) return 'the job has no required skills to compare against'
  if (skills.length === 0 && workHistory.length === 0) return "the candidate's resume could not be read"
  return null
}

let client: Anthropic | null = null
function anthropic(): Anthropic {
  client ??= new Anthropic({ timeout: 60_000, maxRetries: 2 })
  return client
}

// ─── Types ─────────────────────────────────────────────────────

export interface LLMEvaluation {
  score: number
  verdict: string
  reasoning: string
}

// ─── Build Candidate Summary ───────────────────────────────────

/** Removes the candidate's own name (and its parts) from free text. */
export function scrubName(text: string, name: string | null | undefined): string {
  if (!text || !name) return text
  const parts = name.split(/[\s,.]+/).filter(p => p.length >= 3 && /^[\p{L}'-]+$/u.test(p))
  let out = text
  for (const part of parts) {
    // Unicode-aware boundaries: \b doesn't treat accented letters (José) as word characters.
    const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, 'giu'), '[candidate]')
  }
  return out
}

/**
 * The profile sent for rating: job-relevant facts only. No name, email, phone, links,
 * photo, graduation years or GPA; location only when the job itself has a location.
 */
export function buildCandidateSummary(candidate: any, job?: any): string {
  const parts: string[] = []
  const clean = (t: string) => scrubName(t, candidate.name)

  if (candidate.headline) parts.push(`Title: ${clean(candidate.headline)}`)
  if (candidate.location && job?.location) parts.push(`Location: ${candidate.location}`)
  if (candidate.summary) parts.push(`Summary: ${clean(String(candidate.summary)).slice(0, 800)}`)
  if (candidate.experience_years) parts.push(`Years of Experience: ${candidate.experience_years}`)

  // Skills
  const skills = Array.isArray(candidate.skills) ? candidate.skills : []
  if (skills.length > 0) {
    const skillNames = skills.map((s: any) => s.name || s).join(', ')
    parts.push(`Skills: ${skillNames}`)
  }

  // Work history
  const workHistory = Array.isArray(candidate.work_history) ? candidate.work_history : []
  if (workHistory.length > 0) {
    const jobs = workHistory.slice(0, 5).map((w: any) => {
      const title = w.title || 'Unknown'
      const company = w.company || 'Unknown'
      const dates = `${w.from || '?'} - ${w.to || 'Present'}`
      const desc = w.description ? `: ${clean(String(w.description)).slice(0, 150)}` : ''
      return `${title} at ${company} (${dates})${desc}`
    })
    parts.push(`Work History:\n${jobs.join('\n')}`)
  }

  // Education: degree and field only (school, year and GPA are left out as age/background proxies)
  const education = Array.isArray(candidate.education) ? candidate.education : []
  if (education.length > 0) {
    const eds = education.slice(0, 3)
      .map((e: any) => [e.degree, e.field].filter(Boolean).join(' - '))
      .filter(Boolean)
    if (eds.length) parts.push(`Education: ${eds.join('; ')}`)
  }

  return parts.join('\n')
}

// ─── Build Job Summary ─────────────────────────────────────────

function buildJobSummary(job: any): string {
  const parts: string[] = []

  parts.push(`Role: ${job.role || 'Unknown'}`)
  if (job.company) parts.push(`Company: ${job.company}`)
  if (job.location) parts.push(`Location: ${job.location}`)
  if (job.experience_min || job.experience_max) {
    parts.push(`Experience: ${job.experience_min || 0}-${job.experience_max || 'any'} years`)
  }
  if (job.description) parts.push(`Description: ${job.description.slice(0, 2000)}`)

  const reqSkills = job.required_skills || []
  if (reqSkills.length > 0) parts.push(`Required Skills: ${reqSkills.join(', ')}`)

  const niceSkills = job.nice_to_have_skills || []
  if (niceSkills.length > 0) parts.push(`Nice-to-have Skills: ${niceSkills.join(', ')}`)

  return parts.join('\n')
}

// ─── LLM Evaluation ────────────────────────────────────────────

/** Fixed rating instructions (the system prompt). Judges job fit only. */
const EVAL_INSTRUCTIONS = `You are an expert technical recruiter. Rate how well an anonymised candidate profile fits a job.
Judge only job-relevant evidence. Do not guess the person's name, gender, age, nationality or background, and do not let any such guess affect the score.

Consider:
1. Skills match: required skills present? exact matches vs related skills?
2. Experience level: are their years of experience right for the role? Too senior or too junior?
3. Domain relevance: have they worked in similar domains or industries?
4. Career trajectory: does their career path lead toward this role?
5. Education relevance: is the degree or field relevant?
6. Location fit: only if the job states a location.
Do not penalize employment gaps.

Score 0-100: 90+ exceptional fit, 70-89 strong, 50-69 moderate, 30-49 weak, below 30 poor.
verdict: one short sentence summarizing the match.
reasoning: 2-4 sentences on what fits and what doesn't, specific about skills and experience.`

function buildUserContent(candidate: any, job: any): string {
  return `CANDIDATE PROFILE:
${buildCandidateSummary(candidate, job)}

JOB REQUIREMENTS:
${buildJobSummary(job)}`
}

/** The full text the model sees (instructions + anonymised profile + job). */
export function buildEvaluationPrompt(candidate: any, job: any): string {
  return `${EVAL_INSTRUCTIONS}

${buildUserContent(candidate, job)}`
}

const RatingSchema = z.object({
  score: z.number(),
  verdict: z.string(),
  reasoning: z.string(),
})

/**
 * AI fit rating with Claude Haiku 5.5. Returns null when the rating is off or the
 * call fails; callers then score without it. Never logs candidate details.
 */
export async function evaluateCandidateWithLLM(
  candidate: any,
  job: any
): Promise<LLMEvaluation | null> {
  if (!isMatchAiEnabled()) return null
  try {
    const response = await anthropic().messages.parse({
      model: MATCH_AI_MODEL,
      max_tokens: 2000,
      // A rating is a short judgment: low effort keeps it fast and cheap.
      output_config: { effort: 'low', format: zodOutputFormat(RatingSchema) },
      system: EVAL_INSTRUCTIONS,
      messages: [{ role: 'user', content: buildUserContent(candidate, job) }],
    })
    if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
      console.warn(`[Match AI] no rating for candidate ${candidate?.id ?? '?'} (${response.stop_reason})`)
      return null
    }
    const r = response.parsed_output
    if (!r) return null
    return {
      score: Math.min(100, Math.max(0, Math.round(r.score))),
      verdict: r.verdict.slice(0, 200),
      reasoning: r.reasoning.slice(0, 1000),
    }
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) console.warn('[Match AI] rate limited; scoring without the AI rating')
    else if (error instanceof Anthropic.AuthenticationError) console.error('[Match AI] Anthropic key rejected; scoring without the AI rating')
    else if (error instanceof Anthropic.APIError) console.error(`[Match AI] API error ${error.status}; scoring without the AI rating`)
    else console.error('[Match AI] rating failed:', String(error).slice(0, 120))
    return null
  }
}
