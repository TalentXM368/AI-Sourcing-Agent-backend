import { describe, expect, it } from 'vitest';
import { monthsOutsideUs, namesMatch, workAuthChecklist, workAuthChecks } from '../checks/workauth/workauth-checks.js';
import { IdentityIndex } from '../engine/identity-index.js';
import { evaluateCandidate } from '../engine/run-checks.js';
import { decryptJson, docHash, encryptJson, maskTail } from '../workauth/crypto.js';
import { extractFields, parseI797, parseI94, parseTravelHistory } from '../workauth/extract.js';
import { mergeEffective } from '../workauth/repository.js';
import { i94NumberProblem, normalizeClass, parseAdmitUntil, parseDocDate, usLocationIn, workRule } from '../workauth/visa.js';
import type { TrustCandidate, WorkAuthDocument, WorkAuthFields, WorkAuthView } from '../types.js';

const NOW = new Date(Date.UTC(2026, 10, 30));

function view(effective: WorkAuthFields, over: Partial<WorkAuthView> = {}): WorkAuthView {
  return { entered: effective, documents: [], effective, cbp: { result: null, notes: null, verifiedAt: null }, sharedWith: [], ...over };
}

function cand(wa: WorkAuthView | null, over: Partial<TrustCandidate> = {}): TrustCandidate {
  return {
    id: 'c1', organizationId: 'org1', name: 'Priya Sharma', email: null, phone: null, linkedinUrl: null, githubUrl: null,
    location: null, workHistory: [], dataQualityScore: 90, textHash: null, claimedYears: null, contentHashes: [], templatePhrases: [],
    skills: [], stackoverflowId: null, workAuth: wa, ...over,
  };
}

const types = (c: TrustCandidate) => workAuthChecks(c, NOW).map(s => `${s.signalType}:${s.severity}`);

describe('visa rules', () => {
  it('validates I-94 numbers', () => {
    expect(i94NumberProblem('987654321A1')).toBeNull();
    expect(i94NumberProblem('98765432101')).toBeNull();
    expect(i94NumberProblem('12345')).toMatch(/not a valid/);
    expect(i94NumberProblem('123456789A1')).toMatch(/sample/);
    expect(i94NumberProblem('111111111A1')).toMatch(/same digit/);
  });

  it('normalizes classes and knows which allow work', () => {
    expect(normalizeClass('H-1B')).toBe('H1B');
    expect(normalizeClass('B1/B2')).toBe('B1B2');
    expect(workRule('H-1B')).toBe('employer');
    expect(workRule('B2')).toBe('none');
    expect(workRule('WT')).toBe('none');
    expect(workRule('H4')).toBe('needs_ead');
    expect(workRule('L-2S')).toBe('any');
    expect(workRule('F-1')).toBe('student');
  });

  it('reads CBP and USCIS date formats', () => {
    expect(parseDocDate('2023 August 14')).toBe('2023-08-14');
    expect(parseDocDate('08/14/2023')).toBe('2023-08-14');
    expect(parseDocDate('14 Aug 2023')).toBe('2023-08-14');
    expect(parseDocDate('Aug 14, 2023')).toBe('2023-08-14');
    expect(parseDocDate('2023-02-30')).toBeNull();
    expect(parseAdmitUntil('D/S')).toBe('D/S');
  });

  it('spots US locations but not "Indiana"-style mixups with India', () => {
    expect(usLocationIn('Infosys, Dallas, TX Jan 2020')).toBe('TX');
    expect(usLocationIn('Acme Corp — Indianapolis, Indiana')).toBe('Indiana');
    expect(usLocationIn('TCS, Chennai, India')).toBeNull();
    expect(usLocationIn('Remote (USA)')).toBeNull();
  });
});

describe('reading documents', () => {
  const i94Text = `Most Recent I-94
Admission I-94 Record Number: 987654321A1
Most Recent Date of Entry: 2023 August 14
Class of Admission: H1B
Admit Until Date: 09/30/2027
Details provided on the I-94 Information form:
Last/Surname: SHARMA
First (Given) Name: PRIYA
Birth Date: 1992 March 03
Document Number: Z1234567
Country of Citizenship: India`;

  it('reads a CBP I-94 printout', () => {
    expect(parseI94(i94Text)).toEqual({
      i94Number: '987654321A1', mostRecentEntry: '2023-08-14', classOfAdmission: 'H1B', admitUntil: '2027-09-30',
      lastName: 'SHARMA', firstName: 'PRIYA', dateOfBirth: '1992-03-03', passportNumber: 'Z1234567', passportCountry: 'India',
    });
  });

  it('reads labels and values that come out on separate lines', () => {
    const f = parseI94('Admission I-94 Record Number:\n987654321A1\nClass of Admission:\nF1\nAdmit Until Date:\nD/S');
    expect(f).toMatchObject({ i94Number: '987654321A1', classOfAdmission: 'F1', admitUntil: 'D/S' });
  });

  it('reads the travel history table', () => {
    const t = parseTravelHistory('Row Date Type Location\n1 2023-08-14 Arrival NEWARK\n2 2022-12-20 Departure CHICAGO\n3 2021-01-10 Arrival CHICAGO');
    expect(t.map(e => `${e.date} ${e.type}`)).toEqual(['2021-01-10 arrival', '2022-12-20 departure', '2023-08-14 arrival']);
  });

  it('reads an I-797 approval with its I-94 strip', () => {
    const f = parseI797('Receipt Number WAC2412345678\nPetitioner: ACME SOFTWARE INC\nBeneficiary PRIYA SHARMA\nClass: H1B\nValid from 10/01/2024 to 09/30/2027\nI-94 Number: 112233445B6');
    expect(f).toMatchObject({ i797ReceiptNumber: 'WAC2412345678', i797Petitioner: 'ACME SOFTWARE INC', i797Class: 'H1B', i797ValidFrom: '2024-10-01', i797ValidUntil: '2027-09-30', i797I94Number: '112233445B6' });
  });

  it('returns nothing for an empty scan', () => {
    expect(extractFields('i94', '   ')).toEqual({});
  });
});

describe('storage helpers', () => {
  it('encrypts, hashes and masks', () => {
    const enc = encryptJson({ passportNumber: 'Z1234567' });
    expect(enc).not.toContain('Z1234567');
    expect(decryptJson(enc, {})).toEqual({ passportNumber: 'Z1234567' });
    expect(decryptJson('garbage', { a: 1 })).toEqual({ a: 1 });
    expect(docHash('passport', 'Z1234567')).toBe(docHash('passport', 'Z1234567'));
    expect(docHash('passport', 'Z1234567')).not.toBe(docHash('i94', 'Z1234567'));
    expect(maskTail('Z1234567')).toBe('••••4567');
  });

  it('typed values win and documents fill the gaps', () => {
    const doc: WorkAuthDocument = { id: 'd1', docType: 'i94', fileName: 'i94.pdf', uploadedAt: '2026-11-01', textFound: true, extracted: { classOfAdmission: 'B2', admitUntil: '2027-01-01' }, pdfInfo: {} };
    expect(mergeEffective({ classOfAdmission: 'H1B' }, [doc])).toEqual({ classOfAdmission: 'H1B', admitUntil: '2027-01-01' });
  });
});

describe('work authorization checks', () => {
  const good: WorkAuthFields = { claimedStatus: 'h1b', i94Number: '987654321A1', classOfAdmission: 'H1B', admitUntil: '2027-09-30', firstName: 'Priya', lastName: 'Sharma' };

  it('passes a clean H-1B record', () => {
    expect(types(cand(view(good)))).toEqual([]);
  });

  it('flags a visitor visa claimed as H-1B (likely fake)', () => {
    const c = cand(view({ ...good, classOfAdmission: 'B1/B2' }));
    expect(types(c)).toEqual(expect.arrayContaining(['workauth_claim_mismatch:high', 'workauth_not_work_authorized:medium']));
    expect(evaluateCandidate(c, new IdentityIndex(), ['workauth'], NOW).verdict).toBe('LIKELY FAKE');
  });

  it('a failed CBP lookup is high', () => {
    expect(types(cand(view(good, { cbp: { result: 'not_found', notes: null, verifiedAt: '2026-11-30T00:00:00Z' } })))).toContain('workauth_cbp_failed:high');
  });

  it('expired and expiring status', () => {
    expect(types(cand(view({ ...good, admitUntil: '2026-01-01' })))).toContain('workauth_expired:medium');
    expect(types(cand(view({ ...good, admitUntil: '2027-01-15' })))).toContain('workauth_expiring:low');
    expect(types(cand(view({ ...good, admitUntil: 'D/S' })))).toEqual([]);
  });

  it('a valid I-797 change of status is not a mismatch', () => {
    const c = cand(view({ ...good, classOfAdmission: 'F1', admitUntil: 'D/S', i797Class: 'H1B', i797ValidFrom: '2024-10-01', i797ValidUntil: '2027-09-30', i797I94Number: '112233445B6' }));
    expect(types(c)).toEqual(['workauth_status_changed:info']);
  });

  it('H-4 / OPT need an EAD', () => {
    expect(types(cand(view({ claimedStatus: 'h4_ead', classOfAdmission: 'H4', admitUntil: '2027-09-30' })))).toContain('workauth_ead_missing:medium');
    expect(types(cand(view({ claimedStatus: 'f1_opt', classOfAdmission: 'F1', admitUntil: 'D/S', eadValidUntil: '2026-06-01' })))).toContain('workauth_ead_expired:medium');
    expect(types(cand(view({ claimedStatus: 'f1_opt', classOfAdmission: 'F1', admitUntil: 'D/S', eadValidUntil: '2027-06-01' })))).toEqual([]);
  });

  it('name mismatch', () => {
    expect(namesMatch('Priya', 'Sharma', 'PRIYA SHARMA MBA')).toBe(true);
    expect(namesMatch('Venkata Priya', 'Sharmaa', 'Priya S')).toBe(true);
    expect(types(cand(view({ ...good, firstName: 'Rahul', lastName: 'Verma' })))).toContain('workauth_name_mismatch:medium');
  });

  it('US job while the travel history shows the person abroad', () => {
    const wh = [{ title: 'Java Developer', company: 'Acme Software', from: 'Jan 2021', to: 'Present' }];
    const text = 'Java Developer\nAcme Software, Dallas, TX\nJan 2021 - Present';
    const history = [{ date: '2024-03-01', type: 'arrival' as const }];
    const away = monthsOutsideUs(history, NOW)!;
    expect(away.outside.length).toBe(1);
    const c = cand(view({ ...good, travelHistory: history }), { workHistory: wh, text });
    expect(types(c)).toContain('workauth_us_work_outside_us:high');
    // Same job, but in the US the whole time → nothing.
    const c2 = cand(view({ ...good, travelHistory: [{ date: '2019-06-01', type: 'arrival' }] }), { workHistory: wh, text });
    expect(types(c2)).toEqual([]);
    // Job abroad → nothing.
    const c3 = cand(view({ ...good, travelHistory: history }), { workHistory: wh, text: 'Acme Software, Pune, India' });
    expect(types(c3)).toEqual([]);
  });

  it('shared document number with a different person', () => {
    const c = cand(view(good, { sharedWith: [{ candidateId: 'c2', name: 'Rahul Verma', kind: 'passport' }] }));
    expect(types(c)).toContain('workauth_shared_document:high');
    const same = cand(view(good, { sharedWith: [{ candidateId: 'c3', name: 'Priya Sharma', kind: 'i94' }] }));
    expect(types(same)).toEqual([]);
  });

  it('edited documents and typed-vs-document conflicts', () => {
    const doc: WorkAuthDocument = { id: 'd1', docType: 'i94', fileName: 'i94.pdf', uploadedAt: '2026-11-01', textFound: true, extracted: { classOfAdmission: 'B2' }, pdfInfo: { producer: 'Adobe Photoshop 25.0' } };
    const c = cand(view(good, { documents: [doc] }));
    expect(types(c)).toEqual(expect.arrayContaining(['workauth_document_edited:medium', 'workauth_entered_vs_document:medium']));
    const chrome: WorkAuthDocument = { ...doc, extracted: { classOfAdmission: 'H1B' }, pdfInfo: { producer: 'Skia/PDF m131' } };
    expect(types(cand(view(good, { documents: [chrome] })))).toEqual([]);
  });

  it('citizens skip the section; no details means one skipped line', () => {
    expect(types(cand(view({ claimedStatus: 'us_citizen' })))).toEqual([]);
    const none = workAuthChecklist(cand(null), [], NOW);
    expect(none).toHaveLength(1);
    expect(none[0].status).toBe('skipped');
  });

  it("an empty work-auth section does not turn the verdict into CAN'T TELL", () => {
    const r = evaluateCandidate(cand(null), new IdentityIndex(), ['workauth'], NOW);
    expect(r.verdict).toBe('LOOKS GENUINE');
  });
});

describe('CBP result page (saved by the recruiter)', () => {
  const candidate: WorkAuthFields = { i94Number: '987654321A1', classOfAdmission: 'H1B', admitUntil: '2027-09-30', firstName: 'Priya Devi', lastName: 'Sharma', passportNumber: 'Z1234567' };

  it('reads the CBP page and "no record" pages', async () => {
    const { parseCbpResult } = await import('../workauth/extract.js');
    expect(parseCbpResult('Most Recent I-94\nAdmission I-94 Record Number: 987654321A1\nClass of Admission: H1B')).toMatchObject({ i94Number: '987654321A1', classOfAdmission: 'H1B' });
    expect(parseCbpResult('Get Most Recent I-94\nWe were unable to find a record for the information provided.')).toEqual({ cbpNoRecord: true });
  });

  it('matches when the record agrees', async () => {
    const { compareWithCbp } = await import('../workauth/cbp-compare.js');
    const r = compareWithCbp({ i94Number: '987654321A1', classOfAdmission: 'H1B', admitUntil: '2027-09-30', firstName: 'PRIYA', lastName: 'SHARMA' }, candidate);
    expect(r.result).toBe('match');
    expect(r.compared).toEqual(['I-94 number', 'class of admission', 'admit-until date', 'last name', 'first name']);
  });

  it("doesn't match when the class differs, and hides sensitive values", async () => {
    const { compareWithCbp } = await import('../workauth/cbp-compare.js');
    const r = compareWithCbp({ i94Number: '111222333B4', classOfAdmission: 'B2', lastName: 'SHARMA' }, candidate);
    expect(r.result).toBe('mismatch');
    expect(r.differences).toEqual([{ field: 'I-94 number' }, { field: 'class of admission', cbp: 'B2', candidate: 'H1B' }]);
    expect(r.note).not.toContain('111222333B4');
  });

  it('no record found, and too little to decide', async () => {
    const { compareWithCbp } = await import('../workauth/cbp-compare.js');
    expect(compareWithCbp({ cbpNoRecord: true }, candidate).result).toBe('not_found');
    expect(compareWithCbp({ lastName: 'SHARMA' }, candidate).result).toBeNull();
  });

  it("the saved CBP page never fills the candidate's own details", () => {
    const cbpDoc: WorkAuthDocument = { id: 'c1', docType: 'cbp_screenshot', fileName: 'cbp.pdf', uploadedAt: '2026-12-03', textFound: true, extracted: { classOfAdmission: 'B2' }, pdfInfo: {} };
    expect(mergeEffective({}, [cbpDoc])).toEqual({});
  });
});
