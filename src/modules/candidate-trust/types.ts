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
  // Work authorization: the recruiter's check on the CBP I-94 website
  | 'workauth_cbp_failed';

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
// Light version: the recruiter checks the I-94 on the official CBP website and records
// what it showed. No documents, passport numbers or dates of birth are stored.

export type ClaimedStatus =
  | 'us_citizen' | 'green_card' | 'gc_ead' | 'h1b' | 'h4_ead' | 'l1' | 'l2' | 'f1_opt' | 'f1_stem_opt'
  | 'f1_cpt' | 'tn' | 'e3' | 'j1' | 'o1' | 'other';

export type CbpResult = 'match' | 'mismatch' | 'not_found';

/** What the work-authorization check sees for one candidate. */
export interface WorkAuthView {
  claimedStatus: ClaimedStatus | null;
  cbp: { result: CbpResult | null; notes: string | null; verifiedAt: string | null; verifiedBy: string | null };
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
