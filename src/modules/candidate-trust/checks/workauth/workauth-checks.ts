import { jaroWinkler, normalizeCompanyName, tokenSetRatio } from '../../../candidate-resolution/utils/string-similarity.js';
import { formatMonth } from '../../utils/dates.js';
import { cleanPersonName } from '../../utils/normalize.js';
import { parseTimeline } from '../resume/timeline.js';
import type {
  ChecklistItem, TrustCandidate, TrustSeverity, TrustSignal, TrustSignalType, WorkAuthFields, WorkAuthView,
} from '../../types.js';
import {
  CLAIMED_STATUS_LABEL, claimNeedsEad, classesForClaim, daysUntil, i94NotNeeded, i94NumberProblem,
  normalizeClass, normalizeDocNumber, usLocationIn, workRule,
} from '../../workauth/visa.js';

const RANK: Record<TrustSeverity, number> = { info: 0, low: 1, medium: 2, high: 3 };
const EXPIRING_DAYS = 90;
/** Months a US-based job must overlap time spent outside the US to be flagged. */
const OUTSIDE_US_MONTHS = 6;
const OUTSIDE_US_MONTHS_HIGH = 12;
/** CBP travel history covers about this many years. */
const HISTORY_YEARS = 10;

/** Editing tools that never produce a genuine CBP/USCIS document. */
const EDITOR = /photoshop|illustrator|gimp|canva|inkscape|pdfescape|sejda|pdffiller|dochub|formswift|smallpdf.*edit|ilovepdf.*edit|pdf\s*editor/i;
/** PDF editors: suspicious on a CBP printout (which comes straight from a browser), normal on a scan. */
const PDF_EDITOR = /acrobat\s*(pro|dc|standard)|adobe\s*acrobat(?!\s*reader)|pdf-?xchange|nitro|foxit\s*phantom|ilovepdf|smallpdf/i;

function sig(
  type: TrustSignalType, severity: TrustSeverity, key: string, title: string, explanation: string,
  evidence: Record<string, unknown> = {}, related: string[] = [],
): TrustSignal {
  return { section: 'workauth', signalType: type, severity, fingerprint: `workauth:${type}:${key}`, title, explanation, evidence, relatedCandidateIds: related };
}

function fmtDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function nameTokens(s: string | null | undefined): string[] {
  return (s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z\s'-]/g, ' ').split(/[\s'-]+/).filter(t => t.length >= 2);
}

function tokenMatch(a: string, b: string): boolean {
  return a === b || (a.length >= 4 && b.length >= 4 && jaroWinkler(a, b) >= 0.92);
}

/** True when the I-94 name and the resume name share at least one real name part. */
export function namesMatch(docFirst: string | null | undefined, docLast: string | null | undefined, resumeName: string): boolean {
  const doc = [...nameTokens(docFirst), ...nameTokens(docLast)];
  const resume = nameTokens(cleanPersonName(resumeName));
  if (!doc.length || !resume.length) return true;
  return doc.some(d => resume.some(r => tokenMatch(d, r)));
}

/** The class that applies now: a valid I-797 change of status replaces the class on the last entry. */
function effectiveClass(f: WorkAuthFields, now: Date): { cls: string | null; changed: boolean } {
  const i94 = normalizeClass(f.classOfAdmission);
  const i797 = normalizeClass(f.i797Class);
  const i797Valid = !f.i797ValidUntil || daysUntil(f.i797ValidUntil, now) >= 0;
  if (i797 && i797Valid && i797 !== i94 && (f.i797I94Number || !i94 || f.i797ValidFrom)) return { cls: i797, changed: !!i94 };
  return { cls: i94, changed: false };
}

/** The date the person's status ends: the later of the I-94 and a valid I-797 extension. */
function statusEnd(f: WorkAuthFields): string | null {
  if (f.admitUntil === 'D/S') return 'D/S';
  const dates = [f.admitUntil, f.i797ValidUntil].filter((d): d is string => !!d && d !== 'D/S');
  return dates.length ? dates.sort().at(-1)! : null;
}

/** Month number (year*12 + month-1), same scale as the resume timeline. */
function monthOf(iso: string): number {
  return Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
}

/** Periods (in months) the travel history shows the person outside the US. */
export function monthsOutsideUs(events: WorkAuthFields['travelHistory'], now: Date): { from: number; to: number; outside: Array<[number, number]> } | null {
  const list = (events ?? []).filter(e => e.date).sort((a, b) => a.date.localeCompare(b.date));
  if (!list.length) return null;
  const nowM = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const from = nowM - HISTORY_YEARS * 12;
  const outside: Array<[number, number]> = [];
  let leftAt: number | null = list[0].type === 'arrival' ? from : null;
  for (const e of list) {
    const m = monthOf(e.date);
    if (e.type === 'departure' && leftAt === null) leftAt = m;
    else if (e.type === 'arrival' && leftAt !== null) { if (m > leftAt) outside.push([leftAt, m]); leftAt = null; }
  }
  if (leftAt !== null && nowM > leftAt) outside.push([leftAt, nowM]);
  return { from, to: nowM, outside };
}

/** Where a job was, read from the resume text near the company name. */
function jobLocation(text: string | undefined, company: string): string | null {
  if (!text || !company || company.length < 3) return null;
  const idx = text.toLowerCase().indexOf(company.toLowerCase().slice(0, 40));
  if (idx < 0) return null;
  return usLocationIn(text.slice(Math.max(0, idx - 80), idx + company.length + 160));
}

const SENSITIVE = new Set<keyof WorkAuthFields>(['passportNumber', 'dateOfBirth', 'i94Number']);
const COMPARED: Array<[keyof WorkAuthFields, string]> = [
  ['i94Number', 'I-94 number'], ['classOfAdmission', 'class of admission'], ['admitUntil', 'admit-until date'],
  ['mostRecentEntry', 'date of entry'], ['passportNumber', 'passport number'], ['dateOfBirth', 'date of birth'],
  ['lastName', 'last name'], ['eadValidUntil', 'EAD expiry'], ['eadCategory', 'EAD category'],
];

function comparable(field: keyof WorkAuthFields, v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v);
  if (field === 'classOfAdmission') return normalizeClass(s);
  if (field === 'i94Number' || field === 'passportNumber' || field === 'eadCategory') return normalizeDocNumber(s);
  if (field === 'lastName') return nameTokens(s).join(' ');
  return s.trim().toUpperCase();
}

/** Every rule check on the work-authorization details of one candidate. */
export function workAuthChecks(c: TrustCandidate, now: Date = new Date()): TrustSignal[] {
  const wa = c.workAuth;
  if (!wa) return [];
  const f = wa.effective;
  const out: TrustSignal[] = [];

  if (wa.cbp.result === 'not_found') {
    out.push(sig('workauth_cbp_failed', 'high', 'not_found', 'CBP has no I-94 record for these details',
      'The recruiter searched the official CBP I-94 website with the details given and no record was found. A real I-94 can always be found there with the exact passport details; ask the candidate to retrieve it themselves on i94.cbp.dhs.gov while you watch.',
      { notes: wa.cbp.notes, verifiedAt: wa.cbp.verifiedAt }));
  } else if (wa.cbp.result === 'mismatch') {
    out.push(sig('workauth_cbp_failed', 'high', 'mismatch', "The CBP record doesn't match what was given",
      "The recruiter found a record on the CBP I-94 website, but it doesn't match the document or details the candidate gave (class, dates or number).",
      { notes: wa.cbp.notes, verifiedAt: wa.cbp.verifiedAt }));
  }

  if (i94NotNeeded(f.claimedStatus)) return out;

  const formatProblem = i94NumberProblem(f.i94Number);
  if (formatProblem) {
    out.push(sig('workauth_i94_format', 'medium', 'i94', 'The I-94 number is not valid',
      `The I-94 number can't be real: ${formatProblem}.`, { number: f.i94Number?.slice(-4) }));
  }

  const { cls, changed } = effectiveClass(f, now);
  const claim = f.claimedStatus ?? null;
  const claimLabel = claim ? CLAIMED_STATUS_LABEL[claim] : null;
  if (changed) {
    out.push(sig('workauth_status_changed', 'info', `${normalizeClass(f.classOfAdmission)}-${cls}`, 'Status changed inside the US',
      `The I-94 from the last entry shows ${normalizeClass(f.classOfAdmission)}, but a valid I-797 shows ${cls}. This is normal after a change of status approved by USCIS; the CBP website may still show the old class.`,
      { i94Class: normalizeClass(f.classOfAdmission), i797Class: cls }));
  }

  const rule = workRule(cls);
  const hasEad = !!f.eadValidUntil || !!f.eadCategory;
  if (rule === 'none') {
    out.push(sig('workauth_not_work_authorized', 'medium', String(cls), `${cls} does not allow work in the US`,
      `The class of admission is ${cls}${cls === 'B1B2' || cls === 'B2' || cls === 'WT' ? ' (visitor)' : ''}, which does not allow employment in the US. Ask what status the candidate will work on.`,
      { class: cls }));
  } else if ((rule === 'needs_ead' || claimNeedsEad(claim) || (rule === 'student' && claim !== 'f1_cpt')) && claim !== 'f1_cpt') {
    if (!hasEad) {
      out.push(sig('workauth_ead_missing', 'medium', String(cls ?? claim), 'Needs an EAD card to work, none given',
        `${claimLabel ?? cls} only allows work with a valid EAD card (Form I-766). Ask for the front and back of the card.`,
        { class: cls, claim }));
    }
  }
  if (f.eadValidUntil && daysUntil(f.eadValidUntil, now) < 0) {
    out.push(sig('workauth_ead_expired', 'medium', f.eadValidUntil, `EAD card expired on ${fmtDate(f.eadValidUntil)}`,
      'The EAD card has expired. Some renewals are automatically extended; ask for the renewal receipt (I-797C) if they say it is being renewed.',
      { eadValidUntil: f.eadValidUntil, eadCategory: f.eadCategory }));
  }

  const allowed = classesForClaim(claim);
  if (allowed && cls && !allowed.includes(cls)) {
    out.push(sig('workauth_claim_mismatch', 'high', `${claim}-${cls}`, `Claims ${claimLabel}, but the I-94 shows ${cls}`,
      `The candidate says they are on ${claimLabel}, but their ${changed ? 'I-797' : 'I-94'} shows the class ${cls}${rule === 'none' ? ', which does not allow work at all' : ''}. The claimed visa status is not supported by the document.`,
      { claim, class: cls }));
  }

  const end = statusEnd(f);
  if (end && end !== 'D/S') {
    const days = daysUntil(end, now);
    if (days < 0) {
      out.push(sig('workauth_expired', 'medium', end, `Status ended on ${fmtDate(end)}`,
        `The admit-until date on the I-94 (or the latest I-797) has passed. The person may be out of status, unless an extension or change was filed in time; ask for the receipt notice (I-797C).`,
        { admitUntil: f.admitUntil, i797ValidUntil: f.i797ValidUntil }));
    } else if (days <= EXPIRING_DAYS) {
      out.push(sig('workauth_expiring', 'low', end, `Status ends soon (${fmtDate(end)})`,
        `The status ends in ${days} days. Ask whether an extension has been filed.`, { statusEnd: end }));
    }
  }

  if ((f.firstName || f.lastName) && !namesMatch(f.firstName, f.lastName, c.name)) {
    out.push(sig('workauth_name_mismatch', 'medium', nameTokens(`${f.firstName} ${f.lastName}`).join('-'), "The name on the I-94 doesn't match the resume",
      `The I-94 is for "${[f.firstName, f.lastName].filter(Boolean).join(' ')}", but the resume is for "${cleanPersonName(c.name)}". No part of the two names matches. The document may belong to someone else.`,
      { i94Name: [f.firstName, f.lastName].filter(Boolean).join(' '), resumeName: cleanPersonName(c.name) }));
  }

  // US-based jobs held while the travel history shows the person outside the US.
  const away = monthsOutsideUs(f.travelHistory, now);
  if (away) {
    const { dated } = parseTimeline(c, now);
    for (const role of dated) {
      const start = Math.max(role.start, away.from);
      if (role.end < away.from) continue;
      const where = jobLocation(c.text, role.company);
      if (!where) continue;
      let months = 0;
      for (const [a, b] of away.outside) months += Math.max(0, Math.min(role.end, b) - Math.max(start, a));
      const needed = role.yearPrecision ? OUTSIDE_US_MONTHS + 7 : OUTSIDE_US_MONTHS;
      if (months < needed) continue;
      out.push(sig('workauth_us_work_outside_us', months >= OUTSIDE_US_MONTHS_HIGH + (role.yearPrecision ? 7 : 0) ? 'high' : 'medium',
        `${role.index}-${role.company.toLowerCase().slice(0, 30)}`,
        `Worked in ${where} while outside the US`,
        `The resume lists "${role.title}" at ${role.company} in ${where} (${role.rawFrom} – ${role.rawTo}), but the CBP travel history shows the person was outside the US for about ${months} months of that time. Either the job was remote from abroad or the US work history is not true.`,
        { company: role.company, location: where, from: role.rawFrom, to: role.rawTo, monthsOutside: months, firstOutside: formatMonth(away.outside[0]?.[0] ?? away.from) }));
    }
  }

  const others = wa.sharedWith.filter(o => !namesMatch(o.name, null, c.name));
  if (others.length) {
    const kinds = [...new Set(others.map(o => (o.kind === 'i94' ? 'I-94 number' : 'passport number')))].join(' and ');
    out.push(sig('workauth_shared_document', 'high', 'shared', `Same ${kinds} as another candidate`,
      `${others.length === 1 ? `"${others[0].name}"` : `${others.length} other candidates`} gave the same ${kinds}. One document can only belong to one person.`,
      { others: others.map(o => ({ id: o.candidateId, name: o.name, kind: o.kind })) }, others.map(o => o.candidateId)));
  }

  // The recruiter's saved CBP page is not a candidate document: it isn't checked for editing or conflicts.
  const candidateDocs = wa.documents.filter(d => d.docType !== 'cbp_screenshot');
  for (const d of candidateDocs) {
    const tool = [d.pdfInfo.producer, d.pdfInfo.creator].filter(Boolean).join(' / ');
    const cbpPrintout = d.docType === 'i94' || d.docType === 'i94_history';
    if (tool && (EDITOR.test(tool) || (cbpPrintout && PDF_EDITOR.test(tool)))) {
      out.push(sig('workauth_document_edited', 'medium', `${d.id}-tool`, `"${d.fileName}" was made with an editing tool`,
        `The file says it was produced by "${tool}". ${cbpPrintout ? 'A real CBP I-94 printout is saved straight from a web browser.' : 'Official documents are not normally made in image or PDF editors.'} Ask for a fresh copy, or have the candidate open the CBP site on a call.`,
        { documentId: d.id, tool }));
    } else if (cbpPrintout && d.pdfInfo.created && d.pdfInfo.modified
      && Math.abs(Date.parse(d.pdfInfo.modified) - Date.parse(d.pdfInfo.created)) > 10 * 60_000) {
      out.push(sig('workauth_document_edited', 'low', `${d.id}-dates`, `"${d.fileName}" was changed after it was saved`,
        'The PDF was modified some time after it was created. A CBP printout saved from the browser is not normally edited afterwards.',
        { documentId: d.id, created: d.pdfInfo.created, modified: d.pdfInfo.modified }));
    }
  }

  const conflicts: Array<{ field: string; document: string; entered?: unknown; read?: unknown }> = [];
  for (const d of candidateDocs) {
    for (const [field, label] of COMPARED) {
      const a = comparable(field, wa.entered[field]);
      const b = comparable(field, d.extracted[field]);
      if (!a || !b || a === b) continue;
      conflicts.push(SENSITIVE.has(field)
        ? { field: label, document: d.fileName }
        : { field: label, document: d.fileName, entered: wa.entered[field], read: d.extracted[field] });
    }
  }
  if (conflicts.length) {
    out.push(sig('workauth_entered_vs_document', 'medium', 'conflicts', "Typed details don't match the documents",
      `What was typed in differs from what the uploaded documents say: ${[...new Set(conflicts.map(x => x.field))].join(', ')}. Check which one is right before verifying on CBP.`,
      { conflicts }));
  }

  const employerClass = cls && workRule(cls) === 'employer';
  if (f.i797Petitioner && employerClass) {
    const { dated } = parseTimeline(c, now);
    const current = dated.filter(r => r.isCurrent);
    const roles = current.length ? current : dated.sort((a, b) => b.end - a.end).slice(0, 1);
    const pet = normalizeCompanyName(f.i797Petitioner);
    if (roles.length && pet && !roles.some(r => { const n = normalizeCompanyName(r.company); return !!n && (n.includes(pet) || pet.includes(n) || tokenSetRatio(n, pet) >= 0.7); })) {
      out.push(sig('workauth_i797_employer', 'low', pet, "The I-797 employer isn't the current job",
        `The I-797 petitioner is "${f.i797Petitioner}", but the resume's current job is at "${roles[0].company}". ${cls} is tied to the sponsoring employer, so ask whether a transfer was filed (or whether they work through that employer as a consultant).`,
        { petitioner: f.i797Petitioner, currentCompany: roles[0].company, class: cls }));
    }
  }

  return out;
}

/** Checklist lines for the Work Authorization section. */
export function workAuthChecklist(c: TrustCandidate, signals: TrustSignal[], now: Date = new Date()): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  const add = (id: string, label: string, types: TrustSignalType[], passed: string, skipped: string | null) => {
    const hits = signals.filter(s => types.includes(s.signalType));
    if (hits.length) {
      const top = hits.reduce((a, b) => (RANK[b.severity] > RANK[a.severity] ? b : a));
      items.push({ id, section: 'workauth', label, status: 'flagged', detail: top.title, severity: top.severity, signalTypes: [...new Set(hits.map(h => h.signalType))] });
    } else if (skipped) {
      items.push({ id, section: 'workauth', label, status: 'skipped', detail: skipped });
    } else {
      items.push({ id, section: 'workauth', label, status: 'passed', detail: passed });
    }
  };
  const wa: WorkAuthView | null | undefined = c.workAuth;
  if (!wa) {
    items.push({ id: 'wa_details', section: 'workauth', label: 'Work authorization details', status: 'skipped', detail: 'No I-94 details or documents added yet' });
    return items;
  }
  const f = wa.effective;
  const verified = wa.cbp.verifiedAt ? ` on ${fmtDate(wa.cbp.verifiedAt.slice(0, 10))}` : '';
  add('wa_cbp', 'Verified on the CBP I-94 website', ['workauth_cbp_failed'],
    `The recruiter confirmed the record on the CBP website${verified}`,
    wa.cbp.result ? null : 'Not verified on the CBP I-94 website yet');
  if (i94NotNeeded(f.claimedStatus)) {
    items.push({ id: 'wa_details', section: 'workauth', label: 'Work authorization details', status: 'skipped', detail: `Not needed: the candidate states ${CLAIMED_STATUS_LABEL[f.claimedStatus!]}` });
    return items;
  }
  const { cls } = effectiveClass(f, now);
  const rule = workRule(cls);
  add('wa_format', 'I-94 number', ['workauth_i94_format'], 'Valid I-94 number format', f.i94Number ? null : 'No I-94 number given');
  add('wa_allowed', 'Allowed to work', ['workauth_not_work_authorized', 'workauth_ead_missing', 'workauth_ead_expired'],
    rule === 'employer' ? `${cls} allows work for the sponsoring employer`
      : rule === 'any' ? `${cls} allows work for any employer`
        : f.eadValidUntil ? `Valid EAD card until ${fmtDate(f.eadValidUntil)}` : `${cls ?? 'The status'} allows this work`,
    cls || f.claimedStatus ? null : 'No class of admission or claimed status given');
  add('wa_claim', 'Claimed status matches the I-94', ['workauth_claim_mismatch', 'workauth_status_changed'],
    `Claims ${f.claimedStatus ? CLAIMED_STATUS_LABEL[f.claimedStatus] : ''}; the I-94 shows ${cls}`,
    !f.claimedStatus ? 'No claimed visa status given' : !cls ? 'No class of admission given' : classesForClaim(f.claimedStatus) ? null : 'Any class can fit this claimed status');
  const end = statusEnd(f);
  add('wa_valid', 'Status still valid', ['workauth_expired', 'workauth_expiring'],
    end === 'D/S' ? 'Admitted for duration of status (D/S)' : end ? `Valid until ${fmtDate(end)}` : '', end ? null : 'No admit-until date given');
  add('wa_name', 'Name matches the resume', ['workauth_name_mismatch'],
    `"${[f.firstName, f.lastName].filter(Boolean).join(' ')}" matches the resume name`, f.firstName || f.lastName ? null : 'No name from the I-94');
  add('wa_travel', 'US jobs vs. time in the US', ['workauth_us_work_outside_us'],
    'US-based jobs on the resume fall within the time spent in the US',
    f.travelHistory?.length ? (c.workHistory.length ? null : 'No work history to compare') : 'Upload the I-94 travel history to compare with the resume');
  add('wa_shared', 'Same I-94 or passport on another candidate', ['workauth_shared_document'],
    'Not used by any other candidate', f.i94Number || f.passportNumber ? null : 'No I-94 or passport number given');
  add('wa_docs', 'Documents look unedited', ['workauth_document_edited'],
    `${wa.documents.length} document${wa.documents.length === 1 ? '' : 's'} show no signs of editing`, wa.documents.length ? null : 'No documents uploaded');
  const enteredAny = Object.values(wa.entered).some(v => v !== null && v !== undefined && v !== '');
  add('wa_consistency', 'Typed details match the documents', ['workauth_entered_vs_document'],
    'Typed details agree with the uploaded documents', wa.documents.length && enteredAny ? null : 'Nothing to compare (needs typed details and a document)');
  if (f.i797Petitioner) {
    add('wa_employer', 'I-797 employer vs. current job', ['workauth_i797_employer'], `Current job is with the petitioner (${f.i797Petitioner})`, null);
  }
  return items;
}
