import type { ClaimedStatus } from '../types.js';

/**
 * How a class of admission (as printed on the I-94) relates to working in the US.
 *  employer  — may work, but only for the sponsoring employer (H-1B, L-1, TN, …)
 *  any       — may work for any employer, incident to status (E-2S, L-2S, …)
 *  needs_ead — may work only with an EAD card (H-4, L-2 without "S", J-2, parole)
 *  student   — F-1: on-campus only, OPT needs an EAD, CPT needs school approval
 *  none      — not allowed to work (visitors, ESTA, dependants of students)
 */
export type WorkRule = 'employer' | 'any' | 'needs_ead' | 'student' | 'none';

const RULES: Record<string, WorkRule> = {
  H1B: 'employer', H1B1: 'employer', H2A: 'employer', H2B: 'employer', H3: 'employer',
  L1: 'employer', L1A: 'employer', L1B: 'employer', O1: 'employer', O1A: 'employer', O1B: 'employer',
  TN: 'employer', E1: 'employer', E2: 'employer', E3: 'employer', P1: 'employer', R1: 'employer', J1: 'employer', Q1: 'employer',
  E1S: 'any', E2S: 'any', E3S: 'any', L2S: 'any',
  H4: 'needs_ead', L2: 'needs_ead', J2: 'needs_ead', E3D: 'needs_ead', CP: 'needs_ead', DT: 'needs_ead', PAR: 'needs_ead',
  F1: 'student', M1: 'student',
  B1: 'none', B2: 'none', B1B2: 'none', WT: 'none', WB: 'none', F2: 'none', M2: 'none', TD: 'none', O3: 'none', P4: 'none', R2: 'none',
};

/** "H-1B", "h1b", "B1/B2" → "H1B", "H1B", "B1B2". */
export function normalizeClass(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length >= 2 && c.length <= 6 ? c : null;
}

export function workRule(cls: string | null | undefined): WorkRule | null {
  const c = normalizeClass(cls);
  if (!c) return null;
  if (RULES[c]) return RULES[c];
  if (/^B\d?$/.test(c)) return 'none';
  return null;
}

export const CLAIMED_STATUS_LABEL: Record<ClaimedStatus, string> = {
  us_citizen: 'US Citizen', green_card: 'Green Card', gc_ead: 'GC-EAD (green card pending)', h1b: 'H-1B', h4_ead: 'H-4 EAD',
  l1: 'L-1', l2: 'L-2', f1_opt: 'F-1 OPT', f1_stem_opt: 'F-1 STEM OPT', f1_cpt: 'F-1 CPT', tn: 'TN', e3: 'E-3', j1: 'J-1',
  o1: 'O-1', other: 'Other',
};

/** Statuses where no I-94 is needed to work. */
export function i94NotNeeded(s: ClaimedStatus | null | undefined): boolean {
  return s === 'us_citizen' || s === 'green_card';
}

/** The I-94 classes that fit a claimed status (null = any class can fit, e.g. GC-EAD). */
export function classesForClaim(s: ClaimedStatus | null | undefined): string[] | null {
  switch (s) {
    case 'h1b': return ['H1B', 'H1B1'];
    case 'h4_ead': return ['H4'];
    case 'l1': return ['L1', 'L1A', 'L1B'];
    case 'l2': return ['L2', 'L2S'];
    case 'f1_opt': case 'f1_stem_opt': case 'f1_cpt': return ['F1'];
    case 'tn': return ['TN'];
    case 'e3': return ['E3'];
    case 'j1': return ['J1'];
    case 'o1': return ['O1', 'O1A', 'O1B'];
    default: return null;
  }
}

/** Claimed statuses that only allow work with a valid EAD card. */
export function claimNeedsEad(s: ClaimedStatus | null | undefined): boolean {
  return s === 'h4_ead' || s === 'f1_opt' || s === 'f1_stem_opt' || s === 'gc_ead';
}

/**
 * I-94 numbers are 11 characters: 9 digits + a letter + a digit (since 2019),
 * or 11 digits (older records).
 */
export function i94NumberProblem(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const n = raw.toUpperCase().replace(/[\s-]/g, '');
  if (/^\d{9}[A-Z]\d$/.test(n) || /^\d{11}$/.test(n)) {
    if (/^(\d)\1{8}/.test(n)) return 'it is the same digit repeated';
    if (n.startsWith('123456789')) return 'it is a sample number (123456789…)';
    return null;
  }
  return `"${raw}" is not a valid I-94 number (11 characters: 9 digits, a letter and a digit, or 11 digits)`;
}

export function normalizeDocNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const n = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return n.length >= 5 ? n : null;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function iso(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return dt.toISOString().slice(0, 10);
}

/**
 * Reads the date formats seen on CBP, USCIS and typed input:
 * "2023 August 14", "14 Aug 2023", "August 14, 2023", "08/14/2023", "2023-08-14".
 */
export function parseDocDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return iso(+m[3], +m[1], +m[2]);
  m = s.match(/^(\d{4})\s+([A-Za-z]{3,9})\.?\s+(\d{1,2})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return iso(+m[1], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[3]);
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return iso(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return iso(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]);
  return null;
}

/** "D/S" (duration of status), or a parsed date. */
export function parseAdmitUntil(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (/^\s*D\s*\/?\s*S\b/i.test(raw) || /duration of status/i.test(raw)) return 'D/S';
  return parseDocDate(raw);
}

/** Days from `now` to an ISO date (negative = in the past). */
export function daysUntil(isoDate: string, now: Date): number {
  return Math.floor((Date.parse(`${isoDate}T00:00:00Z`) - now.getTime()) / 86_400_000);
}

/** Matches a US city/state style location: "Dallas, TX", "New Jersey", "USA". */
const US_STATES = 'AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC';
const US_STATE_NAMES = 'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming';
const US_LOCATION = new RegExp(`(,\\s*(${US_STATES})\\b(?![a-z])|\\b(${US_STATE_NAMES})\\b|\\b(USA|U\\.S\\.A\\.?|United States)\\b)`);
/** Non-US places that would make a nearby US match unreliable ("Remote", "India"). */
const NON_US = /\b(india|remote|offshore|canada|mexico|uk|united kingdom|philippines|pakistan|bangladesh|sri lanka|nepal)\b/i;

/** The US location text within `window`, or null if none (or if a non-US place is also there). */
export function usLocationIn(window: string): string | null {
  const m = window.match(US_LOCATION);
  if (!m || NON_US.test(window)) return null;
  return m[0].replace(/^,\s*/, '');
}
