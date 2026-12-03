import type { WorkAuthFields } from '../types.js';
import { normalizeClass, normalizeDocNumber } from './visa.js';

/**
 * Compares the CBP website's result (from the page the recruiter saved) with what
 * the candidate gave us (typed, or read from their own documents), and decides
 * Matches / Doesn't match / No record found. Rules only.
 */
export interface CbpComparison {
  result: 'match' | 'mismatch' | 'not_found' | null;
  /** Fields present on both sides and compared. */
  compared: string[];
  /** Fields that differ (sensitive values are named, not shown). */
  differences: Array<{ field: string; cbp?: string; candidate?: string }>;
  /** One line for the CBP notes. */
  note: string;
}

const tokens = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z\s-]/g, ' ').split(/[\s-]+/).filter(t => t.length >= 2);

const FIELDS: Array<{ key: keyof WorkAuthFields; label: string; sensitive?: boolean; norm: (v: string) => string | null }> = [
  { key: 'i94Number', label: 'I-94 number', sensitive: true, norm: normalizeDocNumber },
  { key: 'classOfAdmission', label: 'class of admission', norm: normalizeClass },
  { key: 'admitUntil', label: 'admit-until date', norm: v => v.trim().toUpperCase() },
  { key: 'mostRecentEntry', label: 'date of entry', norm: v => v.trim() },
  { key: 'lastName', label: 'last name', norm: v => tokens(v).sort().join(' ') || null },
  // Given names are often shortened on one side; compare the first one only.
  { key: 'firstName', label: 'first name', norm: v => tokens(v)[0] ?? null },
  { key: 'dateOfBirth', label: 'date of birth', sensitive: true, norm: v => v.trim() },
  { key: 'passportNumber', label: 'passport number', sensitive: true, norm: normalizeDocNumber },
];

/** At least this many fields must be readable on both sides to call it a match. */
const MIN_COMPARED = 2;

export function compareWithCbp(cbp: WorkAuthFields, candidate: WorkAuthFields): CbpComparison {
  if (cbp.cbpNoRecord) {
    return { result: 'not_found', compared: [], differences: [], note: 'The saved CBP page says no record was found for these details.' };
  }
  const compared: string[] = [];
  const differences: CbpComparison['differences'] = [];
  for (const f of FIELDS) {
    const a = cbp[f.key];
    const b = candidate[f.key];
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) continue;
    const na = f.norm(a);
    const nb = f.norm(b);
    if (!na || !nb) continue;
    compared.push(f.label);
    if (na !== nb) differences.push(f.sensitive ? { field: f.label } : { field: f.label, cbp: a, candidate: b });
  }
  if (compared.length < MIN_COMPARED) {
    return {
      result: null, compared, differences,
      note: compared.length
        ? `Only the ${compared.join(' and ')} could be compared, which is not enough to decide.`
        : 'No details could be read from the saved CBP page.',
    };
  }
  if (differences.length) {
    const what = differences.map(d => (d.cbp ? `${d.field} (CBP: ${d.cbp}, candidate: ${d.candidate})` : d.field)).join('; ');
    return { result: 'mismatch', compared, differences, note: `CBP record differs from what the candidate gave: ${what}.` };
  }
  return { result: 'match', compared, differences, note: `CBP record matches on ${compared.join(', ')}.` };
}
