import type { Pool } from 'pg';

/**
 * Word frequencies across all resumes ("how many resumes contain this word").
 * Used to tell a real word ("roles", in thousands of resumes) from a typo
 * ("immigrtion", in almost none). Built by `run-trust-check.ts vocabulary`
 * (and nightly); read once and cached in memory.
 */

const WORD = /[a-z]{4,20}/g;
const MIN_STORED_DF = 2;
const CACHE_MS = 6 * 3600 * 1000;

let cache: { vocab: Map<string, number>; at: number } | null = null;

let loading: Promise<Map<string, number> | null> | null = null;

async function fetchVocabulary(pool: Pool): Promise<Map<string, number> | null> {
  try {
    const { rows } = await pool.query<{ word: string; df: number }>(`SELECT word, df FROM trust_vocabulary`);
    if (!rows.length) return null;
    cache = { vocab: new Map(rows.map(r => [r.word, r.df])), at: Date.now() };
    return cache.vocab;
  } catch {
    return null; // table not built yet: the typo check is skipped
  } finally {
    loading = null;
  }
}

/**
 * The word list. Loaded once (about 55k words); when it's older than CACHE_MS the
 * old copy keeps being used while a fresh one loads in the background.
 */
export async function loadVocabulary(pool: Pool): Promise<Map<string, number> | null> {
  if (cache) {
    if (Date.now() - cache.at >= CACHE_MS && !loading) loading = fetchVocabulary(pool);
    return cache.vocab;
  }
  loading ??= fetchVocabulary(pool);
  return loading;
}

/** Starts loading the word list early (at server start), so the first check doesn't wait for it. */
export function warmVocabulary(pool: Pool): void {
  if (!cache && !loading) loading = fetchVocabulary(pool);
}

/** Recounts word frequencies over every parsed resume and replaces the stored list. */
export async function buildVocabulary(pool: Pool, onProgress?: (n: number) => void): Promise<number> {
  const df = new Map<string, number>();
  let lastId = '00000000-0000-0000-0000-000000000000';
  let docs = 0;
  for (;;) {
    const { rows } = await pool.query<{ id: string; t: string | null }>(
      `SELECT id, lower(left(raw_text, 20000)) AS t FROM candidates
       WHERE parse_status = 'completed' AND raw_text IS NOT NULL AND id > $1 ORDER BY id LIMIT 500`,
      [lastId],
    );
    if (!rows.length) break;
    for (const r of rows) {
      for (const w of new Set(r.t?.match(WORD) ?? [])) df.set(w, (df.get(w) ?? 0) + 1);
    }
    docs += rows.length;
    lastId = rows[rows.length - 1].id;
    onProgress?.(docs);
  }
  const entries = [...df.entries()].filter(([, n]) => n >= MIN_STORED_DF);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM trust_vocabulary');
    for (let i = 0; i < entries.length; i += 5000) {
      const chunk = entries.slice(i, i + 5000);
      await client.query(
        `INSERT INTO trust_vocabulary (word, df) SELECT * FROM unnest($1::text[], $2::int[])`,
        [chunk.map(e => e[0]), chunk.map(e => e[1])],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  cache = null;
  return entries.length;
}
