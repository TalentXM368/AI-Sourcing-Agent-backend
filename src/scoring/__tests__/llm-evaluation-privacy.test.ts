import { describe, expect, it } from 'vitest'
import { buildCandidateSummary, buildEvaluationPrompt, evaluateCandidateWithLLM, isMatchAiEnabled, scrubName } from '../llm-evaluation.js'
import { classifyIndustry } from '../../services/industry-classifier.js'

const candidate = {
  name: 'José María Fernández',
  email: 'jose.fernandez@example.com',
  phone: '+1 555 010 9999',
  linkedin_url: 'https://linkedin.com/in/josefernandez',
  headline: 'Senior Java Developer',
  location: 'Dallas, TX',
  summary: 'José is a backend engineer. Fernández led payments work at Acme.',
  experience_years: 8,
  skills: [{ name: 'Java' }, { name: 'Spring Boot' }],
  work_history: [{ title: 'Java Developer', company: 'Acme', from: 'Jan 2019', to: 'Present', description: 'María built the ledger service.' }],
  education: [{ school: 'Universidad de Sevilla', degree: 'BSc', field: 'Computer Science', year: '2012', gpa: '3.9' }],
}
const job = { role: 'Java Developer', required_skills: ['Java'], description: 'Backend role' }

describe('match-score AI rating: privacy and fairness', () => {
  it('the profile has no name, contact details, school, graduation year or GPA', () => {
    const s = buildCandidateSummary(candidate, job)
    for (const leak of ['José', 'María', 'Fernández', 'jose.fernandez', '555', 'linkedin', 'Sevilla', '2012', '3.9', 'GPA']) {
      expect(s).not.toContain(leak)
    }
    expect(s).toContain('Senior Java Developer')
    expect(s).toContain('Java, Spring Boot')
    expect(s).toContain('BSc - Computer Science')
    expect(s).toContain('[candidate] is a backend engineer')
  })

  it('location is only included when the job has one', () => {
    expect(buildCandidateSummary(candidate, job)).not.toContain('Dallas')
    expect(buildCandidateSummary(candidate, { ...job, location: 'Dallas, TX' })).toContain('Dallas')
  })

  it('the prompt asks for job-relevant judgment only and does not penalize gaps', () => {
    const p = buildEvaluationPrompt(candidate, job)
    expect(p).not.toContain('José')
    expect(p).toMatch(/Do not penalize employment gaps/)
    expect(p).not.toMatch(/gaps, job hopping/)
  })

  it('name scrubbing keeps other words intact', () => {
    expect(scrubName('Joseph met Jose', 'Jose Smith')).toBe('Joseph met [candidate]')
    expect(scrubName('no names here', null)).toBe('no names here')
  })

  it('the AI rating can be switched off, and is off without an Anthropic key', async () => {
    const saved = { ...process.env }
    try {
      process.env.MATCH_AI_RATING = 'off'
      process.env.ANTHROPIC_API_KEY = 'test-key'
      expect(isMatchAiEnabled()).toBe(false)
      expect(await evaluateCandidateWithLLM(candidate, job)).toBeNull()
      delete process.env.MATCH_AI_RATING
      delete process.env.ANTHROPIC_API_KEY
      delete process.env.ANTHROPIC_AUTH_TOKEN
      expect(isMatchAiEnabled()).toBe(false)
      process.env.ANTHROPIC_API_KEY = 'test-key'
      expect(isMatchAiEnabled()).toBe(true)
    } finally {
      process.env = saved
    }
  })

  it('industry classification runs on rules without any network call', async () => {
    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error('no network') }) as any
    try {
      const r = await classifyIndustry('Java backend engineer building banking payment systems', ['Java'], 'Developer')
      expect(r.industry).toBeTruthy()
      expect(calls).toBe(0)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe('AI rating is only a fallback', () => {
  it('runs only when the normal score cannot judge the match', async () => {
    const { aiFallbackReason } = await import('../llm-evaluation.js')
    const job = { required_skills: ['Java'] }
    const good = { skills: ['Java'], work_history: [{ title: 'Dev' }] }
    expect(aiFallbackReason(good, job, { hasEmbeddings: true })).toBeNull()
    expect(aiFallbackReason(good, job, { hasEmbeddings: false })).toMatch(/embeddings/)
    expect(aiFallbackReason(good, { required_skills: [] }, { hasEmbeddings: true })).toMatch(/required skills/)
    expect(aiFallbackReason({ skills: [], work_history: [] }, job, { hasEmbeddings: true })).toMatch(/resume could not be read/)
  })
})
