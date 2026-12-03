import type { WorkHistoryEntry } from '../../types.js';
import type { GithubProfile, Lookup, StackOverflowProfile } from './online/profiles.js';

export type TrustSection = 'fake' | 'resume' | 'workauth';
export type TrustSeverity = 'info' | 'low' | 'medium' | 'high';

export type TrustSignalType =
  // Fake candidate check
  | 'shared_email'
  | 'shared_phone'
  | 'shared_linkedin'
  | 'shared_github'
  | 'shared_vendor_contact'
  | 'duplicate_resume_file'
  | 'duplicate_work_history'
  | 'copied_resume_content'
  | 'duplicate_record'
  | 'invalid_profile_link'
  | 'location_phone_mismatch'
  | 'placeholder_details'
  | 'github_profile'
  | 'stackoverflow_profile'
  // Resume check
  | 'overlapping_roles'
  | 'employment_gap'
  | 'missing_role_dates'
  | 'invalid_role_dates'
  | 'experience_claim_mismatch'
  // Resume vs. the job description it was submitted for
  | 'jd_text_copied'
  | 'jd_typos_copied'
  | 'jd_skills_unsupported'
  | 'jd_experience_stretched'
  | 'jd_title_mirrored'
  // Resume vs. earlier versions of the same person's resume
  | 'resume_version_changes'
  // Work authorization (I-94 and related documents)
  | 'workauth_cbp_failed'
  | 'workauth_i94_format'
  | 'workauth_not_work_authorized'
  | 'workauth_ead_missing'
  | 'workauth_ead_expired'
  | 'workauth_claim_mismatch'
  | 'workauth_status_changed'
  | 'workauth_expired'
  | 'workauth_expiring'
  | 'workauth_name_mismatch'
  | 'workauth_us_work_outside_us'
  | 'workauth_shared_document'
  | 'workauth_document_edited'
  | 'workauth_entered_vs_document'
  | 'workauth_i797_employer';

/** A job description a candidate is being checked against. */
export interface JobRef {
  id: string;
  role: string;
  company: string | null;
  requiredSkills: string[];
  experienceMin: number | null;
  /** Full JD text (description + raw text). */
  text: string;
  /** Why this JD was used: picked on upload, the project's job, or matched by the system. */
  source: 'picked' | 'project' | 'matched';
  /** Misspelled words in the JD (needs the resume word list; filled in by the service). */
  typos?: string[];
}

/** What an earlier version of a candidate's resume said (for spotting changed facts). */
export interface ResumeSnapshot {
  /** 'version' = an earlier upload of this record; 'record' = another record of the same person. */
  kind: 'version' | 'record';
  recordedAt: string;
  label: string;
  experienceYears: number | null;
  claimedYears: number | null;
  workHistory: WorkHistoryEntry[];
  skills: string[];
}

/** The compact view of a candidate that every check works on. Built once per candidate. */
export interface TrustCandidate {
  id: string;
  organizationId: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  linkedinUrl: string | null;
  githubUrl: string | null;
  location: string | null;
  workHistory: WorkHistoryEntry[];
  dataQualityScore: number | null;
  /** md5 of the full resume text, if any. */
  textHash: string | null;
  /** Largest "N years of experience" claim found in the resume text. */
  claimedYears: number | null;
  /** Hashes of long, distinctive resume lines (achievements/descriptions). */
  contentHashes: string[];
  /** Resume-template instruction text found in the resume ("Describe the tasks…"). */
  templatePhrases: string[];
  /** Skill names from the parsed resume (lower-case). */
  skills: string[];
  /** Stack Overflow user id linked anywhere on the resume. */
  stackoverflowId: string | null;
  /** Public profiles fetched for this check (only for the candidates being checked). */
  online?: { github?: Lookup<GithubProfile>; stackoverflow?: Lookup<StackOverflowProfile> };
  /** Resume text (first ~12k chars); only kept for the candidates being checked. */
  text?: string;
  /** Job descriptions to compare against (only for the candidates being checked). */
  jobs?: JobRef[];
  /** Earlier versions of this person's resume (only for the candidates being checked). */
  previousVersions?: ResumeSnapshot[];
  /** Work authorization details and documents (only for the candidates being checked). */
  workAuth?: WorkAuthView | null;
}

// ─── Work authorization (I-94) ───────────────────────────────

export type ClaimedStatus =
  | 'us_citizen' | 'green_card' | 'gc_ead' | 'h1b' | 'h4_ead' | 'l1' | 'l2' | 'f1_opt' | 'f1_stem_opt'
  | 'f1_cpt' | 'tn' | 'e3' | 'j1' | 'o1' | 'other';

export interface TravelEvent {
  /** yyyy-mm-dd */
  date: string;
  type: 'arrival' | 'departure';
  port?: string | null;
}

/** Every work-authorization detail we can hold. Dates are yyyy-mm-dd. */
export interface WorkAuthFields {
  claimedStatus?: ClaimedStatus | null;
  firstName?: string | null;
  lastName?: string | null;
  dateOfBirth?: string | null;
  passportNumber?: string | null;
  passportCountry?: string | null;
  i94Number?: string | null;
  classOfAdmission?: string | null;
  /** yyyy-mm-dd, or 'D/S' (duration of status). */
  admitUntil?: string | null;
  mostRecentEntry?: string | null;
  eadCategory?: string | null;
  eadValidFrom?: string | null;
  eadValidUntil?: string | null;
  i797ReceiptNumber?: string | null;
  i797Class?: string | null;
  i797Petitioner?: string | null;
  i797ValidFrom?: string | null;
  i797ValidUntil?: string | null;
  /** I-94 number printed on the I-797 (a change of status inside the US). */
  i797I94Number?: string | null;
  /** Only on a saved CBP result page: CBP said no record was found. */
  cbpNoRecord?: boolean | null;
  travelHistory?: TravelEvent[] | null;
}

export type WorkAuthDocType = 'i94' | 'i94_history' | 'ead' | 'i797' | 'cbp_screenshot' | 'other';

export interface WorkAuthDocument {
  id: string;
  docType: WorkAuthDocType;
  fileName: string;
  uploadedAt: string;
  textFound: boolean;
  extracted: WorkAuthFields;
  pdfInfo: { producer?: string; creator?: string; created?: string; modified?: string };
}

/** What the work-authorization checks see for one candidate. */
export interface WorkAuthView {
  /** What was typed in (by the recruiter or the candidate). */
  entered: WorkAuthFields;
  documents: WorkAuthDocument[];
  /** Typed value, else the value read from a document. */
  effective: WorkAuthFields;
  cbp: { result: 'match' | 'mismatch' | 'not_found' | null; notes: string | null; verifiedAt: string | null };
  /** Other candidates (same organization) with the same I-94 or passport number. */
  sharedWith: Array<{ candidateId: string; name: string; kind: 'i94' | 'passport' }>;
}

export interface TrustSignal {
  section: TrustSection;
  signalType: TrustSignalType;
  severity: TrustSeverity;
  /** Stable key for this finding on this candidate (survives re-runs). */
  fingerprint: string;
  title: string;
  explanation: string;
  evidence: Record<string, unknown>;
  relatedCandidateIds: string[];
}

/** One line of the per-candidate checklist: every check, including the ones that passed. */
export interface ChecklistItem {
  id: string;
  section: TrustSection;
  label: string;
  status: 'passed' | 'flagged' | 'skipped';
  /** Plain-language result ("No other candidate uses this email"). */
  detail: string;
  /** Highest severity of the signals behind a flagged item. */
  severity?: TrustSeverity;
  signalTypes?: TrustSignalType[];
}

export type TrustVerdict = 'LIKELY FAKE' | 'SUSPICIOUS' | 'LOOKS GENUINE' | "CAN'T TELL";

export interface CandidateTrustResult {
  candidateId: string;
  sections: TrustSection[];
  signals: TrustSignal[];
  checklist: ChecklistItem[];
  verdict: TrustVerdict;
  /** One plain-language paragraph a recruiter can read in 10 seconds. */
  remark: string;
}
