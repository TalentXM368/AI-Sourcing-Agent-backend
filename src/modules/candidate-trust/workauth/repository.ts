import { createHash, randomUUID } from 'crypto';
import type { Pool } from 'pg';
import type { WorkAuthDocType, WorkAuthDocument, WorkAuthFields, WorkAuthView } from '../types.js';
import { assertEncryptionReady, decryptJson, docHash, encryptJson, linkTokenHash, maskTail, newLinkToken } from './crypto.js';
import { extractFields, readDocument } from './extract.js';
import { deletePrivateDocument, uploadPrivateDocument } from './storage.js';
import { normalizeDocNumber } from './visa.js';

export const RETENTION_DAYS = Number(process.env.TRUST_DOC_RETENTION_DAYS || 180);
export const LINK_DAYS = 7;
export const MAX_LINK_UPLOADS = 12;
export const MAX_DOC_BYTES = 7 * 1024 * 1024;

const DOC_PRIORITY: Record<WorkAuthDocType, number> = { i94: 0, i797: 1, ead: 2, i94_history: 3, cbp_screenshot: 9, other: 9 };

/** Typed values win; empty fields are filled from documents (I-94 first, then I-797, EAD, history). */
export function mergeEffective(entered: WorkAuthFields, docs: WorkAuthDocument[]): WorkAuthFields {
  const out: WorkAuthFields = { ...entered };
  // The saved CBP result is what we compare against, never a source of the candidate's details.
  const ordered = docs.filter(d => d.docType !== 'cbp_screenshot').sort((a, b) => DOC_PRIORITY[a.docType] - DOC_PRIORITY[b.docType] || b.uploadedAt.localeCompare(a.uploadedAt));
  for (const d of ordered) {
    for (const [k, v] of Object.entries(d.extracted) as Array<[keyof WorkAuthFields, any]>) {
      const cur = out[k];
      if ((cur === null || cur === undefined || cur === '' || (Array.isArray(cur) && !cur.length)) && v !== null && v !== undefined) (out as any)[k] = v;
    }
  }
  return out;
}

interface WorkAuthRow {
  candidate_id: string; organization_id: string | null; entered_enc: string | null; i94_hash: string | null; passport_hash: string | null;
  cbp_result: WorkAuthView['cbp']['result']; cbp_notes: string | null; cbp_verified_at: Date | null; submitted_via: string; updated_at: Date;
}
interface DocRow {
  id: string; candidate_id: string; doc_type: WorkAuthDocType; file_name: string; mime_type: string; bytes: number; extracted_enc: string | null;
  fields_found: string[]; text_found: boolean; pdf_info: WorkAuthDocument['pdfInfo']; uploaded_via: string; created_at: Date;
  cloudinary_public_id: string;
}

function toDoc(r: DocRow): WorkAuthDocument {
  return {
    id: r.id, docType: r.doc_type, fileName: r.file_name, uploadedAt: new Date(r.created_at).toISOString(), textFound: r.text_found,
    extracted: decryptJson<WorkAuthFields>(r.extracted_enc, {}), pdfInfo: r.pdf_info ?? {},
  };
}

/** Work-authorization views for these candidates (only those that have details or documents). */
export async function loadWorkAuth(pool: Pool, ids: string[]): Promise<Map<string, WorkAuthView>> {
  const out = new Map<string, WorkAuthView>();
  if (!ids.length) return out;
  const [rows, docs] = await Promise.all([
    pool.query<WorkAuthRow>(`SELECT * FROM trust_work_auth WHERE candidate_id = ANY($1::uuid[])`, [ids]),
    pool.query<DocRow>(`SELECT * FROM trust_documents WHERE candidate_id = ANY($1::uuid[]) ORDER BY created_at DESC`, [ids]),
  ]);
  const docsBy = new Map<string, WorkAuthDocument[]>();
  for (const d of docs.rows) docsBy.set(d.candidate_id, [...(docsBy.get(d.candidate_id) ?? []), toDoc(d)]);
  const byId = new Map(rows.rows.map(r => [r.candidate_id, r]));

  // Other candidates with the same document numbers (same organization).
  const hashed = rows.rows.filter(r => r.i94_hash || r.passport_hash);
  const shared = new Map<string, WorkAuthView['sharedWith']>();
  if (hashed.length) {
    const { rows: hits } = await pool.query<{ me: string; other: string; name: string; kind: 'i94' | 'passport' }>(
      `SELECT me.candidate_id AS me, o.candidate_id AS other, c.name,
              CASE WHEN me.i94_hash IS NOT NULL AND me.i94_hash = o.i94_hash THEN 'i94' ELSE 'passport' END AS kind
       FROM trust_work_auth me
       JOIN trust_work_auth o ON o.candidate_id <> me.candidate_id
         AND o.organization_id IS NOT DISTINCT FROM me.organization_id
         AND ((me.i94_hash IS NOT NULL AND o.i94_hash = me.i94_hash) OR (me.passport_hash IS NOT NULL AND o.passport_hash = me.passport_hash))
       JOIN candidates c ON c.id = o.candidate_id
       WHERE me.candidate_id = ANY($1::uuid[]) LIMIT 200`,
      [hashed.map(r => r.candidate_id)],
    );
    for (const h of hits) shared.set(h.me, [...(shared.get(h.me) ?? []), { candidateId: h.other, name: h.name, kind: h.kind }]);
  }

  for (const id of ids) {
    const row = byId.get(id);
    const documents = docsBy.get(id) ?? [];
    const entered = decryptJson<WorkAuthFields>(row?.entered_enc, {});
    const hasEntered = Object.values(entered).some(v => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length));
    if (!hasEntered && !documents.length && !row?.cbp_result) continue;
    out.set(id, {
      entered, documents, effective: mergeEffective(entered, documents),
      cbp: { result: row?.cbp_result ?? null, notes: row?.cbp_notes ?? null, verifiedAt: row?.cbp_verified_at ? new Date(row.cbp_verified_at).toISOString() : null },
      sharedWith: shared.get(id) ?? [],
    });
  }
  return out;
}

async function ensureRow(pool: Pool, candidateId: string, orgId: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO trust_work_auth (candidate_id, organization_id) VALUES ($1, $2) ON CONFLICT (candidate_id) DO NOTHING`,
    [candidateId, orgId],
  );
}

/** Recomputes the document-number hashes from the current typed + document values. */
export async function refreshHashes(pool: Pool, candidateId: string): Promise<void> {
  const view = (await loadWorkAuth(pool, [candidateId])).get(candidateId);
  if (!view) return;
  const f = view.effective;
  await pool.query(
    `UPDATE trust_work_auth SET i94_hash = $2, passport_hash = $3, claimed_status = $4, updated_at = NOW() WHERE candidate_id = $1`,
    [candidateId, docHash('i94', normalizeDocNumber(f.i94Number)), docHash('passport', normalizeDocNumber(f.passportNumber)), f.claimedStatus ?? null],
  );
}

/** Saves typed details. Keys present in `fields` replace the stored value (null/'' clears it). */
export async function saveEntered(
  pool: Pool, candidateId: string, orgId: string | null, fields: WorkAuthFields, userId: string | null, via: 'recruiter' | 'candidate_link',
): Promise<void> {
  assertEncryptionReady();
  await ensureRow(pool, candidateId, orgId);
  const { rows: [row] } = await pool.query<{ entered_enc: string | null }>(`SELECT entered_enc FROM trust_work_auth WHERE candidate_id = $1`, [candidateId]);
  const next: WorkAuthFields = { ...decryptJson<WorkAuthFields>(row?.entered_enc, {}) };
  for (const [k, v] of Object.entries(fields) as Array<[keyof WorkAuthFields, any]>) {
    if (v === null || v === '' || (Array.isArray(v) && !v.length)) delete next[k];
    else (next as any)[k] = typeof v === 'string' ? v.trim() : v;
  }
  await pool.query(
    `UPDATE trust_work_auth SET entered_enc = $2, updated_by = $3, submitted_via = $4, updated_at = NOW() WHERE candidate_id = $1`,
    [candidateId, encryptJson(next), userId, via],
  );
  await refreshHashes(pool, candidateId);
}

export async function saveCbpResult(
  pool: Pool, candidateId: string, orgId: string | null, result: 'match' | 'mismatch' | 'not_found' | null, notes: string | null, userId: string | null,
): Promise<void> {
  await ensureRow(pool, candidateId, orgId);
  await pool.query(
    `UPDATE trust_work_auth SET cbp_result = $2, cbp_notes = $3, cbp_verified_by = $4,
       cbp_verified_at = CASE WHEN $2::text IS NULL THEN NULL ELSE NOW() END, updated_at = NOW() WHERE candidate_id = $1`,
    [candidateId, result, notes, result ? userId : null],
  );
}

const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/heic': 'heic' };
export const ALLOWED_MIME = Object.keys(EXT);

/** Stores a document privately, reads its details, and refreshes the hashes. */
export async function addDocument(
  pool: Pool, p: { candidateId: string; orgId: string | null; docType: WorkAuthDocType; fileName: string; mime: string; buffer: Buffer; userId: string | null; via: 'recruiter' | 'candidate_link' },
): Promise<{ id: string; fieldsFound: string[]; textFound: boolean; extracted: WorkAuthFields }> {
  assertEncryptionReady(); // before the upload, so a failed save leaves no stray file
  const id = randomUUID();
  const [publicId, read] = await Promise.all([
    uploadPrivateDocument(p.buffer, p.orgId, p.candidateId, id, EXT[p.mime] ?? ''),
    readDocument(p.buffer, p.mime, p.fileName).catch(() => ({ text: '', pdfInfo: {} })),
  ]);
  const extracted = extractFields(p.docType, read.text);
  const fieldsFound = Object.keys(extracted);
  await ensureRow(pool, p.candidateId, p.orgId);
  await pool.query(
    `INSERT INTO trust_documents (id, candidate_id, organization_id, doc_type, file_name, mime_type, bytes, sha256, cloudinary_public_id,
       extracted_enc, fields_found, text_found, pdf_info, uploaded_by, uploaded_via, delete_after)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, NOW() + make_interval(days => $16))`,
    [id, p.candidateId, p.orgId, p.docType, p.fileName.slice(0, 200), p.mime, p.buffer.length, createHash('sha256').update(p.buffer).digest('hex'),
      publicId, encryptJson(extracted), fieldsFound, read.text.trim().length >= 40, JSON.stringify(read.pdfInfo), p.userId, p.via, RETENTION_DAYS],
  );
  await refreshHashes(pool, p.candidateId);
  return { id, fieldsFound, textFound: read.text.trim().length >= 40, extracted };
}

export async function documentFor(pool: Pool, candidateId: string, docId: string): Promise<DocRow | null> {
  const { rows } = await pool.query<DocRow>(`SELECT * FROM trust_documents WHERE id = $1 AND candidate_id = $2`, [docId, candidateId]);
  return rows[0] ?? null;
}

export async function removeDocument(pool: Pool, candidateId: string, docId: string): Promise<boolean> {
  const doc = await documentFor(pool, candidateId, docId);
  if (!doc) return false;
  await deletePrivateDocument(doc.cloudinary_public_id).catch(err => console.error('[trust] document delete failed:', String(err)));
  await pool.query(`DELETE FROM trust_documents WHERE id = $1`, [docId]);
  await refreshHashes(pool, candidateId);
  return true;
}

/**
 * Deletes all work-authorization data of these candidates: documents (Cloudinary
 * files too), typed details, CBP result and upload links. Returns how many
 * documents were deleted. No-op when the tables don't exist yet.
 */
export async function deleteWorkAuthData(pool: Pool, candidateIds: string[]): Promise<number> {
  if (!candidateIds.length) return 0;
  const { rows: [t] } = await pool.query<{ t: string | null }>(`SELECT to_regclass('public.trust_documents')::text AS t`);
  if (!t?.t) return 0;
  const { rows: docs } = await pool.query<{ cloudinary_public_id: string }>(
    `SELECT cloudinary_public_id FROM trust_documents WHERE candidate_id = ANY($1::uuid[])`, [candidateIds],
  );
  for (const d of docs) {
    await deletePrivateDocument(d.cloudinary_public_id).catch(err => console.error('[trust] document delete failed:', String(err)));
  }
  await pool.query(`DELETE FROM trust_documents WHERE candidate_id = ANY($1::uuid[])`, [candidateIds]);
  await pool.query(`DELETE FROM trust_upload_links WHERE candidate_id = ANY($1::uuid[])`, [candidateIds]);
  await pool.query(`DELETE FROM trust_work_auth WHERE candidate_id = ANY($1::uuid[])`, [candidateIds]);
  return docs.length;
}

/** Deletes documents past their retention date (nightly). */
export async function purgeExpiredDocuments(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ id: string; candidate_id: string; cloudinary_public_id: string }>(
    `SELECT id, candidate_id, cloudinary_public_id FROM trust_documents WHERE delete_after < NOW() LIMIT 500`,
  );
  for (const r of rows) {
    await deletePrivateDocument(r.cloudinary_public_id).catch(err => console.error('[trust] purge failed:', String(err)));
    await pool.query(`DELETE FROM trust_documents WHERE id = $1`, [r.id]);
  }
  for (const id of new Set(rows.map(r => r.candidate_id))) await refreshHashes(pool, id);
  return rows.length;
}

export async function logAccess(pool: Pool, candidateId: string, userId: string | null, action: string, detail?: string): Promise<void> {
  await pool.query(`INSERT INTO trust_access_log (candidate_id, user_id, action, detail) VALUES ($1, $2, $3, $4)`, [candidateId, userId, action, detail ?? null])
    .catch(err => console.error('[trust] access log failed:', String(err)));
}

/** What the recruiter panel shows: typed values with sensitive ones masked, plus the document list. */
export function maskedForUi(view: WorkAuthView | undefined) {
  const mask = (f: WorkAuthFields): WorkAuthFields => ({
    ...f,
    passportNumber: maskTail(f.passportNumber), i94Number: maskTail(f.i94Number), dateOfBirth: f.dateOfBirth ? '••••-••-••' : null,
  });
  if (!view) return null;
  return {
    entered: mask(view.entered),
    effective: mask(view.effective),
    hasSensitive: !!(view.effective.passportNumber || view.effective.i94Number || view.effective.dateOfBirth),
    cbp: view.cbp,
    documents: view.documents.map(d => ({
      id: d.id, docType: d.docType, fileName: d.fileName, uploadedAt: d.uploadedAt, textFound: d.textFound,
      fieldsFound: Object.keys(d.extracted),
    })),
  };
}

// ─── Candidate upload links ──────────────────────────────────

export async function createLink(pool: Pool, candidateId: string, orgId: string | null, userId: string | null, sentTo: string | null): Promise<{ token: string; expiresAt: string }> {
  const { token, hash } = newLinkToken();
  const { rows: [r] } = await pool.query<{ expires_at: Date }>(
    `INSERT INTO trust_upload_links (token_hash, candidate_id, organization_id, created_by, sent_to, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(days => $6)) RETURNING expires_at`,
    [hash, candidateId, orgId, userId, sentTo, LINK_DAYS],
  );
  return { token, expiresAt: new Date(r.expires_at).toISOString() };
}

export interface LinkRow {
  id: string; candidate_id: string; organization_id: string | null; created_by: string | null; expires_at: Date;
  submitted_at: Date | null; revoked_at: Date | null; uploads: number; candidate_name: string; organization_name: string | null;
}

/** The link for a token, or null if unknown / expired / revoked. */
export async function findLink(pool: Pool, token: string): Promise<LinkRow | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const { rows } = await pool.query<LinkRow>(
    `SELECT l.*, c.name AS candidate_name, o.name AS organization_name
     FROM trust_upload_links l JOIN candidates c ON c.id = l.candidate_id
     LEFT JOIN organizations o ON o.id = l.organization_id
     WHERE l.token_hash = $1 AND l.revoked_at IS NULL AND l.expires_at > NOW()`,
    [linkTokenHash(token)],
  );
  return rows[0] ?? null;
}

export async function latestLink(pool: Pool, candidateId: string) {
  const { rows } = await pool.query(
    `SELECT created_at, expires_at, submitted_at, sent_to, uploads, revoked_at FROM trust_upload_links
     WHERE candidate_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [candidateId],
  );
  return rows[0] ?? null;
}
