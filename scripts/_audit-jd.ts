import { writeFileSync } from 'fs';
import { pool } from '../src/db/index.js';
import { loadCandidates, toTrustCandidate } from '../src/modules/candidate-trust/repository.js';
import { jdChecks, jdTypos } from '../src/modules/candidate-trust/checks/resume/jd-checks.js';
import { loadVocabulary } from '../src/modules/candidate-trust/online/vocabulary.js';
async function main() {
  const { rows: jobs } = await pool.query(`SELECT id, role, company, required_skills, experience_min, description, raw_text FROM jobs`);
  const vocab = await loadVocabulary(pool);
  console.log('word list size:', vocab?.size ?? 0);
  const counts: Record<string, Record<string, number>> = {};
  const samples: any[] = [];
  let pairs = 0;
  for (const j of jobs) {
    const job = { id: j.id, role: j.role, company: j.company, requiredSkills: j.required_skills ?? [], experienceMin: j.experience_min,
      text: [j.description, j.raw_text].filter(Boolean).join('\n') || (j.required_skills ?? []).join('\n'), source: 'matched' as const, typos: [] as string[] };
    job.typos = jdTypos(job.text, vocab);
    console.log(`JD "${j.role}": typos found in JD = ${JSON.stringify(job.typos)}`);
    const { rows } = await pool.query(`SELECT candidate_id FROM ranked_candidates WHERE job_id = $1`, [j.id]);
    for (let i = 0; i < rows.length; i += 200) {
      const cands = await loadCandidates(pool, rows.slice(i, i + 200).map(r => r.candidate_id), 12000);
      for (const r of cands) {
        if (r.parse_status !== 'completed') continue;
        pairs++;
        const c = { ...toTrustCandidate(r), text: r.raw_text ?? '', jobs: [job] };
        for (const s of jdChecks(c)) {
          (counts[s.signalType] ??= { low: 0, medium: 0, high: 0 })[s.severity]++;
          if (samples.filter(x => x.type === s.signalType).length < 6) samples.push({ type: s.signalType, severity: s.severity, name: c.name, job: j.role, explanation: s.explanation.slice(0, 300), evidence: s.evidence });
        }
      }
    }
  }
  console.log('pairs checked:', pairs);
  console.table(counts);
  writeFileSync('logs/trust-jd-audit.json', JSON.stringify({ pairs, counts, samples }, null, 2));
  for (const s of samples) console.log(`- ${s.severity} ${s.type} | ${s.name} | ${s.job} | ${s.explanation.slice(0, 220)}`);
  await pool.end();
}
main();
