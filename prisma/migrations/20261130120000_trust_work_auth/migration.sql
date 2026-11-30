-- Trust Check: Work Authorization (I-94) section. Added 2026-11-30.
-- CBP has no public I-94 API, so details come from the recruiter or the candidate
-- (typed in, or read from uploaded documents), and the recruiter records what the
-- CBP I-94 website showed. Rules then compare those details with the resume.
-- Passport numbers, dates of birth and I-94 numbers are stored encrypted; only
-- keyed hashes are kept in clear, for spotting the same document on two candidates.

-- Allow the new section on findings.
ALTER TABLE trust_signals DROP CONSTRAINT IF EXISTS trust_signals_section_check;
ALTER TABLE trust_signals ADD CONSTRAINT trust_signals_section_check CHECK (section IN ('fake', 'resume', 'workauth'));

-- One row per candidate: the details that were typed in (encrypted JSON) and the CBP result.
CREATE TABLE IF NOT EXISTS trust_work_auth (
  candidate_id UUID PRIMARY KEY REFERENCES candidates(id) ON DELETE CASCADE,
  organization_id UUID,
  claimed_status TEXT,
  -- Encrypted JSON of every typed field (see WorkAuthFields in the code).
  entered_enc TEXT,
  -- Keyed hashes of the effective I-94 / passport number (typed or read from a document).
  i94_hash TEXT,
  passport_hash TEXT,
  cbp_result TEXT CHECK (cbp_result IN ('match', 'mismatch', 'not_found')),
  cbp_notes TEXT,
  cbp_verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  cbp_verified_at TIMESTAMPTZ,
  submitted_via TEXT NOT NULL DEFAULT 'recruiter' CHECK (submitted_via IN ('recruiter', 'candidate_link')),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trust_work_auth_i94_idx ON trust_work_auth(organization_id, i94_hash) WHERE i94_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS trust_work_auth_passport_idx ON trust_work_auth(organization_id, passport_hash) WHERE passport_hash IS NOT NULL;

-- Uploaded documents (stored privately in Cloudinary; only signed, short-lived links are handed out).
CREATE TABLE IF NOT EXISTS trust_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  organization_id UUID,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('i94', 'i94_history', 'ead', 'i797', 'cbp_screenshot', 'other')),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  cloudinary_public_id TEXT NOT NULL,
  -- Encrypted JSON of the details read from the document.
  extracted_enc TEXT,
  -- Which fields were found (names only, no values), for the UI.
  fields_found TEXT[] NOT NULL DEFAULT '{}',
  text_found BOOLEAN NOT NULL DEFAULT FALSE,
  -- PDF producer/creator/dates, for the "document edited" check.
  pdf_info JSONB NOT NULL DEFAULT '{}'::jsonb,
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  uploaded_via TEXT NOT NULL DEFAULT 'recruiter' CHECK (uploaded_via IN ('recruiter', 'candidate_link')),
  delete_after TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trust_documents_candidate_idx ON trust_documents(candidate_id, created_at DESC);
CREATE INDEX IF NOT EXISTS trust_documents_purge_idx ON trust_documents(delete_after);

-- One-time links that let a candidate add their own details and documents.
CREATE TABLE IF NOT EXISTS trust_upload_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  candidate_id UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  organization_id UUID,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  sent_to TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  submitted_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  uploads INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trust_upload_links_candidate_idx ON trust_upload_links(candidate_id, created_at DESC);

-- Who looked at sensitive details or documents, and when.
CREATE TABLE IF NOT EXISTS trust_access_log (
  id BIGSERIAL PRIMARY KEY,
  candidate_id UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  detail TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS trust_access_log_candidate_idx ON trust_access_log(candidate_id, at DESC);
