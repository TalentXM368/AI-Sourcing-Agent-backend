import { Router, type Request, type Response } from 'express';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { pool } from '../../../db/index.js';
import { getEmailConnection } from '../../../services/email-settings.js';
import { runTrustCheck } from '../service.js';
import type { WorkAuthFields } from '../types.js';
import {
  ALLOWED_MIME, MAX_DOC_BYTES, MAX_LINK_UPLOADS, addDocument, createLink, deleteWorkAuthData, documentFor, findLink, latestLink,
  loadWorkAuth, logAccess, maskedForUi, removeDocument, saveCbpResult, saveEntered,
} from './repository.js';
import { signedDocumentUrl } from './storage.js';
import { CLAIMED_STATUS_LABEL, normalizeClass, parseAdmitUntil, parseDocDate } from './visa.js';
import { encryptionReady } from './crypto.js';
import { compareWithCbp, type CbpComparison } from './cbp-compare.js';

const CLAIMED = Object.keys(CLAIMED_STATUS_LABEL) as [string, ...string[]];
const DOC_TYPES = ['i94', 'i94_history', 'ead', 'i797', 'cbp_screenshot', 'other'] as const;
const PUBLIC_DOC_TYPES = ['i94', 'i94_history', 'ead', 'i797', 'other'] as const;

const text = (max: number) => z.string().trim().max(max).nullish();
const FieldsSchema = z.object({
  claimedStatus: z.enum(CLAIMED).nullish(),
  firstName: text(80), lastName: text(80), dateOfBirth: text(30),
  passportNumber: text(20), passportCountry: text(60), i94Number: text(20),
  classOfAdmission: text(12), admitUntil: text(30), mostRecentEntry: text(30),
  eadCategory: text(8), eadValidFrom: text(30), eadValidUntil: text(30),
  i797ReceiptNumber: text(20), i797Class: text(12), i797Petitioner: text(120), i797ValidFrom: text(30), i797ValidUntil: text(30),
  travelHistory: z.array(z.object({ date: z.string(), type: z.enum(['arrival', 'departure']), port: text(60) })).max(200).nullish(),
}).strict();

const DATE_FIELDS = ['dateOfBirth', 'mostRecentEntry', 'eadValidFrom', 'eadValidUntil', 'i797ValidFrom', 'i797ValidUntil'] as const;

/** Cleans typed fields: dates to yyyy-mm-dd, classes to "H1B" form. Unreadable dates are rejected. */
function cleanFields(raw: z.infer<typeof FieldsSchema>): WorkAuthFields {
  const f: any = { ...raw };
  for (const k of DATE_FIELDS) {
    if (f[k]) {
      const d = parseDocDate(f[k]);
      if (!d) throw new z.ZodError([{ code: 'custom', path: [k], message: `"${f[k]}" is not a date` }]);
      f[k] = d;
    }
  }
  if (f.admitUntil) {
    const d = parseAdmitUntil(f.admitUntil);
    if (!d) throw new z.ZodError([{ code: 'custom', path: ['admitUntil'], message: `"${f.admitUntil}" is not a date or D/S` }]);
    f.admitUntil = d;
  }
  for (const k of ['classOfAdmission', 'i797Class'] as const) if (f[k]) f[k] = normalizeClass(f[k]) ?? f[k];
  if (f.travelHistory) {
    f.travelHistory = f.travelHistory
      .map((e: any) => ({ ...e, date: parseDocDate(e.date) }))
      .filter((e: any) => e.date);
  }
  return f;
}

const FileSchema = z.object({
  doc_type: z.enum(DOC_TYPES),
  file: z.object({ name: z.string().min(1).max(200), mimetype: z.string(), buffer: z.string().min(10) }),
});

function decodeFile(f: z.infer<typeof FileSchema>['file']): { buffer: Buffer; mime: string } {
  const mime = f.mimetype === 'image/jpg' ? 'image/jpeg' : f.mimetype;
  if (!ALLOWED_MIME.includes(mime)) throw new Error('UNSUPPORTED');
  const buffer = Buffer.from(f.buffer, 'base64');
  if (buffer.length > MAX_DOC_BYTES) throw new Error('TOO_LARGE');
  return { buffer, mime };
}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof z.ZodError) { res.status(400).json({ error: 'Validation failed', details: err.errors }); return; }
  const msg = String(err);
  if (msg.includes('WORKAUTH_SETUP')) { res.status(503).json({ error: msg.replace(/^Error: WORKAUTH_SETUP: /, 'Server setup needed: ') }); return; }
  if (msg.includes('UNSUPPORTED')) { res.status(400).json({ error: 'Upload a PDF, PNG, JPG or WEBP file.' }); return; }
  if (msg.includes('TOO_LARGE')) { res.status(400).json({ error: `Files can be up to ${MAX_DOC_BYTES / 1024 / 1024} MB.` }); return; }
  if (/relation "trust_(work_auth|documents|upload_links|access_log)"/.test(msg)) {
    res.status(503).json({ error: 'Work authorization checks are not set up yet (run the trust migration).' });
    return;
  }
  console.error(`[trust/workauth] ${what} failed:`, err);
  res.status(500).json({ error: `Failed to ${what}` });
}

interface Cand { id: string; organization_id: string | null; name: string; email: string | null }

async function candidateFor(req: Request): Promise<Cand | null> {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return null;
  const { rows } = await pool.query<Cand>(
    `SELECT id, organization_id, name, email FROM candidates WHERE id = $1
       AND (organization_id IS NOT DISTINCT FROM $2::uuid OR organization_id IS NULL)`,
    [id.data, req.auth?.organizationId ?? null],
  );
  return rows[0] ?? null;
}

/** Re-runs the checks after a change; never fails the request. */
async function recheck(candidateId: string, userId: string | null) {
  try {
    return await runTrustCheck(pool, [candidateId], { trigger: 'manual', requestedBy: userId });
  } catch (err) {
    console.error('[trust/workauth] re-check failed:', String(err).slice(0, 300));
    return null;
  }
}

async function panelState(candidateId: string) {
  const [view, link] = await Promise.all([loadWorkAuth(pool, [candidateId]), latestLink(pool, candidateId)]);
  return { workAuth: maskedForUi(view.get(candidateId)), link, setup: { encryptionReady: encryptionReady() } };
}

function frontendUrl(): string {
  return (process.env.FRONTEND_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/$/, '');
}

// ─── Recruiter routes (mounted inside /api/trust, behind login) ─

export const workAuthRouter = Router();

workAuthRouter.get('/candidates/:id/work-auth', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    res.json(await panelState(c.id));
  } catch (err) { fail(res, err, 'load work authorization'); }
});

workAuthRouter.put('/candidates/:id/work-auth', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const fields = cleanFields(FieldsSchema.parse(req.body?.fields ?? {}));
    await saveEntered(pool, c.id, c.organization_id, fields, req.auth?.id ?? null, 'recruiter');
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await panelState(c.id)), summary });
  } catch (err) { fail(res, err, 'save work authorization'); }
});

/** Deletes every work-authorization detail, document and link for this candidate. */
workAuthRouter.delete('/candidates/:id/work-auth', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const docs = await deleteWorkAuthData(pool, [c.id]);
    await logAccess(pool, c.id, req.auth?.id ?? null, 'clear_work_auth', `${docs} document(s)`);
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await panelState(c.id)), summary, documentsDeleted: docs });
  } catch (err) { fail(res, err, 'clear work authorization'); }
});

/** Full passport / I-94 / birth date, for typing into the CBP website. Logged. */
workAuthRouter.post('/candidates/:id/work-auth/reveal', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const f = (await loadWorkAuth(pool, [c.id])).get(c.id)?.effective ?? {};
    await logAccess(pool, c.id, req.auth?.id ?? null, 'reveal_details');
    res.json({
      firstName: f.firstName ?? null, lastName: f.lastName ?? null, dateOfBirth: f.dateOfBirth ?? null,
      passportNumber: f.passportNumber ?? null, passportCountry: f.passportCountry ?? null, i94Number: f.i94Number ?? null,
    });
  } catch (err) { fail(res, err, 'show details'); }
});

workAuthRouter.post('/candidates/:id/work-auth/documents', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const body = FileSchema.parse(req.body);
    const { buffer, mime } = decodeFile(body.file);
    const doc = await addDocument(pool, {
      candidateId: c.id, orgId: c.organization_id, docType: body.doc_type, fileName: body.file.name, mime, buffer,
      userId: req.auth?.id ?? null, via: 'recruiter',
    });
    // A saved CBP result page is compared with the candidate's details and sets the CBP result.
    let cbp: CbpComparison | null = null;
    if (body.doc_type === 'cbp_screenshot') {
      const view = (await loadWorkAuth(pool, [c.id])).get(c.id);
      cbp = compareWithCbp(doc.extracted, view?.effective ?? {});
      if (cbp.result) {
        await saveCbpResult(pool, c.id, c.organization_id, cbp.result, `Compared automatically from "${body.file.name}": ${cbp.note}`, req.auth?.id ?? null);
        await logAccess(pool, c.id, req.auth?.id ?? null, 'cbp_result', `${cbp.result} (auto)`);
      }
    }
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ document: { id: doc.id, fieldsFound: doc.fieldsFound, textFound: doc.textFound }, cbp, ...(await panelState(c.id)), summary });
  } catch (err) { fail(res, err, 'upload document'); }
});

workAuthRouter.get('/candidates/:id/work-auth/documents/:docId/url', async (req, res) => {
  try {
    const c = await candidateFor(req);
    const docId = z.string().uuid().safeParse(req.params.docId);
    if (!c || !docId.success) { res.status(404).json({ error: 'Document not found' }); return; }
    const doc = await documentFor(pool, c.id, docId.data);
    if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }
    await logAccess(pool, c.id, req.auth?.id ?? null, 'open_document', doc.id);
    res.json(signedDocumentUrl(doc.cloudinary_public_id));
  } catch (err) { fail(res, err, 'open document'); }
});

workAuthRouter.delete('/candidates/:id/work-auth/documents/:docId', async (req, res) => {
  try {
    const c = await candidateFor(req);
    const docId = z.string().uuid().safeParse(req.params.docId);
    if (!c || !docId.success || !(await removeDocument(pool, c.id, docId.data))) { res.status(404).json({ error: 'Document not found' }); return; }
    await logAccess(pool, c.id, req.auth?.id ?? null, 'delete_document', docId.data);
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await panelState(c.id)), summary });
  } catch (err) { fail(res, err, 'delete document'); }
});

const CbpSchema = z.object({ result: z.enum(['match', 'mismatch', 'not_found']).nullable(), notes: z.string().trim().max(1000).nullish() });

workAuthRouter.post('/candidates/:id/work-auth/cbp', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const body = CbpSchema.parse(req.body);
    await saveCbpResult(pool, c.id, c.organization_id, body.result, body.notes ?? null, req.auth?.id ?? null);
    await logAccess(pool, c.id, req.auth?.id ?? null, 'cbp_result', body.result ?? 'cleared');
    const summary = await recheck(c.id, req.auth?.id ?? null);
    res.json({ ...(await panelState(c.id)), summary });
  } catch (err) { fail(res, err, 'save CBP result'); }
});

const LinkSchema = z.object({ send_email: z.boolean().optional().default(false), email: z.string().email().nullish() });

workAuthRouter.post('/candidates/:id/work-auth/link', async (req, res) => {
  try {
    const c = await candidateFor(req);
    if (!c) { res.status(404).json({ error: 'Candidate not found' }); return; }
    const body = LinkSchema.parse(req.body ?? {});
    const to = body.email ?? c.email;
    const { token, expiresAt } = await createLink(pool, c.id, c.organization_id, req.auth?.id ?? null, body.send_email ? to : null);
    const url = `${frontendUrl()}/verify-documents/${token}`;
    let emailed = false;
    let emailError: string | null = null;
    if (body.send_email) {
      try {
        if (!to) throw new Error('The candidate has no email address');
        const conn = c.organization_id ? await getEmailConnection(c.organization_id) : null;
        if (!conn) throw new Error('No email connection is set up in Settings');
        const transporter = nodemailer.createTransport({
          host: conn.host, port: conn.port, secure: conn.port === 465, auth: { user: conn.username, pass: conn.password },
        });
        const first = c.name.split(/\s+/)[0] || 'there';
        await transporter.sendMail({
          from: conn.fromName ? `${conn.fromName} <${conn.fromEmail}>` : conn.fromEmail,
          to, replyTo: conn.fromEmail,
          subject: 'Please share your work authorization details',
          text: [
            `Hi ${first},`, '',
            'As part of your application, please share your US work authorization details (I-94 record, and your EAD card or I-797 notice if you have one).',
            'You can get your I-94 from the official CBP website: https://i94.cbp.dhs.gov (choose "Get Most Recent I-94" and save it as a PDF; "Get Travel History" too if you can).', '',
            `Upload them securely here (the link works for 7 days): ${url}`, '',
            'Thank you.',
          ].join('\n'),
        });
        emailed = true;
      } catch (e) { emailError = String((e as Error).message ?? e); }
    }
    await logAccess(pool, c.id, req.auth?.id ?? null, 'create_link', emailed ? `emailed to ${to}` : 'link copied');
    res.json({ url, expiresAt, emailed, emailError, sentTo: emailed ? to : null });
  } catch (err) { fail(res, err, 'create upload link'); }
});

// ─── Public routes for the candidate (no login; the token is the key) ─

export const publicWorkAuthRouter = Router();

async function linkOr404(req: Request, res: Response) {
  const link = await findLink(pool, String(req.params.token ?? ''));
  if (!link) { res.status(404).json({ error: 'This link has expired or is not valid. Ask your recruiter for a new one.' }); return null; }
  return link;
}

publicWorkAuthRouter.get('/:token', async (req, res) => {
  try {
    const link = await linkOr404(req, res);
    if (!link) return;
    const { rows: docs } = await pool.query<{ doc_type: string; file_name: string; created_at: Date }>(
      `SELECT doc_type, file_name, created_at FROM trust_documents WHERE candidate_id = $1 AND uploaded_via = 'candidate_link' ORDER BY created_at`,
      [link.candidate_id],
    );
    res.json({
      firstName: link.candidate_name.split(/\s+/)[0] ?? '', organizationName: link.organization_name,
      expiresAt: link.expires_at, submitted: !!link.submitted_at, uploadsLeft: Math.max(0, MAX_LINK_UPLOADS - link.uploads),
      documents: docs.map(d => ({ docType: d.doc_type, fileName: d.file_name, uploadedAt: d.created_at })),
    });
  } catch (err) { fail(res, err, 'open link'); }
});

publicWorkAuthRouter.post('/:token/documents', async (req, res) => {
  try {
    const link = await linkOr404(req, res);
    if (!link) return;
    if (link.submitted_at) { res.status(409).json({ error: 'These details were already submitted.' }); return; }
    if (link.uploads >= MAX_LINK_UPLOADS) { res.status(429).json({ error: 'Upload limit reached for this link.' }); return; }
    const body = FileSchema.extend({ doc_type: z.enum(PUBLIC_DOC_TYPES) }).parse(req.body);
    const { buffer, mime } = decodeFile(body.file);
    await pool.query(`UPDATE trust_upload_links SET uploads = uploads + 1 WHERE id = $1`, [link.id]);
    const doc = await addDocument(pool, {
      candidateId: link.candidate_id, orgId: link.organization_id, docType: body.doc_type, fileName: body.file.name, mime, buffer,
      userId: null, via: 'candidate_link',
    });
    // The candidate sees what was read from their own document, so they can correct it.
    res.json({ fieldsFound: doc.fieldsFound, textFound: doc.textFound, extracted: doc.extracted });
  } catch (err) { fail(res, err, 'upload document'); }
});

publicWorkAuthRouter.post('/:token/submit', async (req, res) => {
  try {
    const link = await linkOr404(req, res);
    if (!link) return;
    if (link.submitted_at) { res.status(409).json({ error: 'These details were already submitted.' }); return; }
    const fields = cleanFields(FieldsSchema.parse(req.body?.fields ?? {}));
    await saveEntered(pool, link.candidate_id, link.organization_id, fields, null, 'candidate_link');
    await pool.query(`UPDATE trust_upload_links SET submitted_at = NOW() WHERE id = $1`, [link.id]);
    await logAccess(pool, link.candidate_id, null, 'candidate_submitted');
    void recheck(link.candidate_id, link.created_by);
    res.json({ ok: true });
  } catch (err) { fail(res, err, 'submit details'); }
});
