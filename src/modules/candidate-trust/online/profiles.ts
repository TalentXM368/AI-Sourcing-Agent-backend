import type { Pool } from 'pg';
import { getApiKey } from '../../../services/api-key-store.js';

/**
 * Public-profile lookups for Trust Check (GitHub, Stack Overflow). Only profiles
 * linked on the resume are fetched, and results are cached so each profile is
 * fetched at most about once a week.
 */

export interface GithubProfile {
  login: string;
  name: string | null;
  type: 'User' | 'Organization' | string;
  createdAt: string;
  publicRepos: number;
  followers: number;
  ownRepos: number;
  forkedRepos: number;
  /** Languages of their own (non-fork) repos, most used first. */
  languages: string[];
  lastPushAt: string | null;
}

export interface StackOverflowProfile {
  userId: string;
  displayName: string;
  createdAt: string;
  reputation: number;
  lastAccessAt: string | null;
  topTags: string[];
}

export type Lookup<T> =
  | { status: 'ok'; data: T; fetchedAt: string }
  | { status: 'not_found'; fetchedAt: string }
  | { status: 'error'; message: string };

const TIMEOUT_MS = 8000;
const OK_TTL_DAYS = 7;
const NOT_FOUND_TTL_DAYS = 1;

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'trust-check', ...headers }, signal: controller.signal });
    const body = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchGithubProfile(username: string, organizationId?: string | null): Promise<Lookup<GithubProfile>> {
  try {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const token = await getApiKey('github', organizationId ?? undefined).catch(() => null);
    if (token) headers.Authorization = `Bearer ${token}`;

    const user = await fetchJson(`https://api.github.com/users/${encodeURIComponent(username)}`, headers);
    if (user.status === 404) return { status: 'not_found', fetchedAt: new Date().toISOString() };
    if (user.status !== 200 || !user.body) {
      return { status: 'error', message: user.status === 403 || user.status === 429 ? 'GitHub rate limit reached' : `GitHub returned ${user.status}` };
    }
    const repos = await fetchJson(`https://api.github.com/users/${encodeURIComponent(username)}/repos?per_page=100&sort=pushed&type=owner`, headers);
    const list: any[] = repos.status === 200 && Array.isArray(repos.body) ? repos.body : [];
    const own = list.filter(r => !r.fork);
    const langCount = new Map<string, number>();
    for (const r of own) if (r.language) langCount.set(r.language, (langCount.get(r.language) ?? 0) + 1);
    const lastPush = list.map(r => r.pushed_at).filter(Boolean).sort().pop() ?? null;
    return {
      status: 'ok',
      fetchedAt: new Date().toISOString(),
      data: {
        login: user.body.login,
        name: user.body.name ?? null,
        type: user.body.type,
        createdAt: user.body.created_at,
        publicRepos: user.body.public_repos ?? list.length,
        followers: user.body.followers ?? 0,
        ownRepos: own.length,
        forkedRepos: list.length - own.length,
        languages: [...langCount.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l),
        lastPushAt: lastPush,
      },
    };
  } catch (err) {
    return { status: 'error', message: (err as Error).name === 'AbortError' ? 'GitHub did not respond in time' : 'Could not reach GitHub' };
  }
}

export async function fetchStackOverflowProfile(userId: string): Promise<Lookup<StackOverflowProfile>> {
  try {
    const key = process.env.STACKEXCHANGE_KEY ? `&key=${encodeURIComponent(process.env.STACKEXCHANGE_KEY)}` : '';
    const user = await fetchJson(`https://api.stackexchange.com/2.3/users/${encodeURIComponent(userId)}?site=stackoverflow${key}`);
    if (user.status !== 200 || !user.body) {
      return { status: 'error', message: user.body?.error_message ?? `Stack Overflow returned ${user.status}` };
    }
    const item = user.body.items?.[0];
    if (!item) return { status: 'not_found', fetchedAt: new Date().toISOString() };
    const tags = await fetchJson(`https://api.stackexchange.com/2.3/users/${encodeURIComponent(userId)}/top-tags?site=stackoverflow&pagesize=6${key}`);
    return {
      status: 'ok',
      fetchedAt: new Date().toISOString(),
      data: {
        userId,
        displayName: decodeEntities(item.display_name ?? ''),
        createdAt: new Date(item.creation_date * 1000).toISOString(),
        reputation: item.reputation ?? 0,
        lastAccessAt: item.last_access_date ? new Date(item.last_access_date * 1000).toISOString() : null,
        topTags: Array.isArray(tags.body?.items) ? tags.body.items.map((t: any) => t.tag_name) : [],
      },
    };
  } catch (err) {
    return { status: 'error', message: (err as Error).name === 'AbortError' ? 'Stack Overflow did not respond in time' : 'Could not reach Stack Overflow' };
  }
}

function decodeEntities(s: string): string {
  return s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

/** Cached lookup: reuses a stored result while it's fresh; errors are never cached. */
export async function cachedLookup<T>(
  pool: Pool, platform: 'github' | 'stackoverflow', handle: string, fetcher: () => Promise<Lookup<T>>,
): Promise<Lookup<T>> {
  const key = handle.toLowerCase();
  try {
    const { rows } = await pool.query(
      `SELECT status, data, fetched_at FROM trust_online_profiles
       WHERE platform = $1 AND handle = $2
         AND fetched_at > NOW() - (CASE WHEN status = 'ok' THEN $3 ELSE $4 END) * INTERVAL '1 day'`,
      [platform, key, OK_TTL_DAYS, NOT_FOUND_TTL_DAYS],
    );
    if (rows[0]) {
      const r = rows[0];
      return r.status === 'ok'
        ? { status: 'ok', data: r.data as T, fetchedAt: new Date(r.fetched_at).toISOString() }
        : { status: 'not_found', fetchedAt: new Date(r.fetched_at).toISOString() };
    }
  } catch { /* table missing: just fetch */ }

  const result = await fetcher();
  if (result.status !== 'error') {
    await pool.query(
      `INSERT INTO trust_online_profiles (platform, handle, status, data, fetched_at) VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (platform, handle) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data, fetched_at = NOW()`,
      [platform, key, result.status, JSON.stringify(result.status === 'ok' ? result.data : {})],
    ).catch(() => {});
  }
  return result;
}
