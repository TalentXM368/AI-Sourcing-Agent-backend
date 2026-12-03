import pdfParse from 'pdf-parse';
import { extractTextViaDI } from '../../../parsers/text-extractor.js';
import type { TravelEvent, WorkAuthDocType, WorkAuthDocument, WorkAuthFields } from '../types.js';
import { normalizeClass, parseAdmitUntil, parseDocDate } from './visa.js';

export interface ReadResult {
  text: string;
  pdfInfo: WorkAuthDocument['pdfInfo'];
}

/** PDF date "D:20230814101500-04'00'" → ISO timestamp. */
function pdfDate(raw: unknown): string | undefined {
  const m = typeof raw === 'string' ? raw.match(/D?:?(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/) : null;
  if (!m) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}Z`;
}

/** Text of an uploaded PDF or image (image/scanned files go to the document-intelligence service). */
export async function readDocument(buffer: Buffer, mimetype: string, fileName: string): Promise<ReadResult> {
  let text = '';
  let pdfInfo: ReadResult['pdfInfo'] = {};
  if (buffer.subarray(0, 5).toString('ascii').startsWith('%PDF')) {
    try {
      const r = await pdfParse(buffer);
      text = r.text ?? '';
      const info = (r.info ?? {}) as Record<string, unknown>;
      pdfInfo = {
        producer: typeof info.Producer === 'string' ? info.Producer.slice(0, 200) : undefined,
        creator: typeof info.Creator === 'string' ? info.Creator.slice(0, 200) : undefined,
        created: pdfDate(info.CreationDate),
        modified: pdfDate(info.ModDate),
      };
    } catch { /* fall through to the document-intelligence service */ }
  }
  if (text.trim().length < 40) {
    const di = await extractTextViaDI(buffer, mimetype, fileName).catch(() => null);
    if (di) text = di;
  }
  return { text, pdfInfo };
}

/** Value after a label: same line ("Label: value") or the next non-empty line. */
function after(text: string, label: RegExp, value: RegExp, reach = 120): string | null {
  const m = label.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length, m.index + m[0].length + reach).replace(/^[\s:#.-]+/, '');
  const v = rest.match(value);
  return v ? (v[1] ?? v[0]).trim() : null;
}

const DATE = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}\s+[A-Za-z]{3,9}\.?\s+\d{1,2}|\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})/;
const I94_NO = /\b(\d{9}[A-Z]\d|\d{11})\b/;
const CLASS = /\b([A-Z]{1,3}-?\d{0,2}[A-Z]?\d?(?:\/[A-Z]-?\d)?)\b/;
const NAME = /([A-Z][A-Za-z' -]{0,40}?)(?=\s*(?:\n|First|Given|Birth|Document|Country|$))/;
const UPPER_NAME = /([A-Za-z][A-Za-z' -]{0,40})/;

function clean<T extends WorkAuthFields>(f: T): T {
  for (const k of Object.keys(f) as Array<keyof T>) if (f[k] === null || f[k] === undefined || f[k] === '') delete f[k];
  return f;
}

/** CBP "Most Recent I-94" printout (and the I-94 strip at the bottom of an I-797). */
export function parseI94(text: string): WorkAuthFields {
  const cls = after(text, /Class\s+of\s+Admission/i, CLASS);
  return clean({
    i94Number: after(text, /(Admission\s*\(?I-?94\)?\s*Record\s*Number|I-?94\s*(Record\s*)?(Number|No\.?|#))/i, I94_NO),
    mostRecentEntry: parseDocDate(after(text, /(Most\s+Recent\s+)?Date\s+of\s+Entry/i, DATE)),
    classOfAdmission: cls ? normalizeClass(cls) : null,
    admitUntil: parseAdmitUntil(after(text, /Admit\s+Until(\s+Date)?/i, /(D\s*\/\s*S|Duration of Status|\S.{0,25})/i)),
    lastName: after(text, /Last\s*\/?\s*Surname|Family\s+Name/i, NAME)?.replace(/\s+/g, ' '),
    firstName: after(text, /First\s*\(?Given\)?\s*Name|Given\s+Name/i, NAME)?.replace(/\s+/g, ' '),
    dateOfBirth: parseDocDate(after(text, /Birth\s*Date|Date\s+of\s+Birth/i, DATE)),
    passportNumber: after(text, /Document\s+Number|Passport\s+(Number|No\.?)/i, /\b([A-Z0-9]{5,12})\b/),
    passportCountry: after(text, /Country\s+of\s+(Citizenship|Issuance)/i, UPPER_NAME)?.replace(/\s+(Get|Click|Most|Admission).*$/i, ''),
  });
}

/** CBP travel history printout: rows of date + Arrival/Departure + port. */
export function parseTravelHistory(text: string): TravelEvent[] {
  const out: TravelEvent[] = [];
  const re = new RegExp(`${DATE.source}\\s*(Arrival|Departure)\\s*([A-Z][A-Za-z ,.'-]{2,40})?`, 'gi');
  for (const m of text.matchAll(re)) {
    const date = parseDocDate(m[1]);
    if (date) out.push({ date, type: m[2].toLowerCase() as TravelEvent['type'], port: m[3]?.trim() || null });
  }
  // Some printouts put the type before the date.
  if (!out.length) {
    const re2 = new RegExp(`(Arrival|Departure)\\s*${DATE.source}`, 'gi');
    for (const m of text.matchAll(re2)) {
      const date = parseDocDate(m[2]);
      if (date) out.push({ date, type: m[1].toLowerCase() as TravelEvent['type'], port: null });
    }
  }
  const seen = new Set<string>();
  return out.filter(e => (seen.has(`${e.date}${e.type}`) ? false : (seen.add(`${e.date}${e.type}`), true)))
    .sort((a, b) => a.date.localeCompare(b.date));
}

const NO_RECORD = /no\s+record|unable\s+to\s+(find|locate)|record\s+(was\s+)?not\s+found|could\s+not\s+(be\s+)?(found|located)|not\s+able\s+to\s+find/i;

/** The CBP website's result page, saved by the recruiter: the I-94 record, or "no record found". */
export function parseCbpResult(text: string): WorkAuthFields {
  const f = parseI94(text);
  if (!f.i94Number && NO_RECORD.test(text)) return { cbpNoRecord: true };
  return f;
}

/** EAD card (Form I-766). */
export function parseEad(text: string): WorkAuthFields {
  const category = after(text, /Category/i, /\b([ACac]\s?\d{2}\s?[A-Za-z]?)\b/)?.replace(/\s/g, '').toUpperCase();
  return clean({
    eadCategory: category,
    eadValidFrom: parseDocDate(after(text, /Valid\s+From/i, DATE)),
    eadValidUntil: parseDocDate(after(text, /Card\s+Expires|Expires|Valid\s+(Until|Thru|Through)/i, DATE)),
    lastName: after(text, /Surname|Last\s+Name/i, UPPER_NAME),
    firstName: after(text, /Given\s+Name|First\s+Name/i, UPPER_NAME),
    dateOfBirth: parseDocDate(after(text, /Date\s+of\s+Birth|Birth\s*Date/i, DATE)),
  });
}

/** I-797 approval notice; may also carry the new I-94 (change of status inside the US). */
export function parseI797(text: string): WorkAuthFields {
  const range = text.match(new RegExp(`Valid\\s+from\\s*${DATE.source}\\s*(?:to|-|through)\\s*${DATE.source}`, 'i'));
  const cls = after(text, /Class(ification)?\s*:/i, CLASS) ?? after(text, /Classification/i, CLASS);
  const strip = parseI94(text.slice(Math.max(0, text.search(/I-?94/i))));
  return clean({
    i797ReceiptNumber: text.match(/\b((?:EAC|WAC|LIN|SRC|NBC|MSC|IOE|YSC|TSC|VSC|NSC|CSC)\d{10})\b/)?.[1] ?? null,
    i797Petitioner: after(text, /Petitioner|Employer/i, /([A-Za-z0-9&.,' -]{3,80}?)(?=\s*(\n|Beneficiary|Receipt|Notice|Case|$))/),
    i797Class: cls ? normalizeClass(cls) : null,
    i797ValidFrom: range ? parseDocDate(range[1]) : null,
    i797ValidUntil: range ? parseDocDate(range[2]) : null,
    i797I94Number: strip.i94Number ?? null,
  });
}

export function extractFields(docType: WorkAuthDocType, text: string): WorkAuthFields {
  if (!text.trim()) return {};
  switch (docType) {
    case 'i94': return parseI94(text);
    case 'i94_history': {
      const travelHistory = parseTravelHistory(text);
      // The history page also repeats the name / birth date / passport.
      const { firstName, lastName, dateOfBirth, passportNumber } = parseI94(text);
      return clean({ travelHistory: travelHistory.length ? travelHistory : null, firstName, lastName, dateOfBirth, passportNumber });
    }
    case 'ead': return parseEad(text);
    case 'i797': return parseI797(text);
    case 'cbp_screenshot': return parseCbpResult(text);
    default: return {};
  }
}
