-- Trust Check: work authorization simplified to a "light" check. Added 2026-12-04.
-- The recruiter checks the I-94 on the official CBP website and records the result
-- (Matches / Doesn't match / No record found) plus the claimed visa status.
-- Document uploads, candidate upload links and stored passport / I-94 / birth-date
-- details were removed, so their tables and columns are dropped.
DROP TABLE IF EXISTS trust_documents;
DROP TABLE IF EXISTS trust_upload_links;
ALTER TABLE trust_work_auth DROP COLUMN IF EXISTS entered_enc;
ALTER TABLE trust_work_auth DROP COLUMN IF EXISTS i94_hash;
ALTER TABLE trust_work_auth DROP COLUMN IF EXISTS passport_hash;
ALTER TABLE trust_work_auth DROP COLUMN IF EXISTS submitted_via;
DROP INDEX IF EXISTS trust_work_auth_i94_idx;
DROP INDEX IF EXISTS trust_work_auth_passport_idx;
