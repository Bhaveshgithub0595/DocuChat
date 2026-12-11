import { pool } from "../db/pool.js";
import { HttpError } from "../errors.js";

/**
 * Version of the disclosure shown to the user. Raise it whenever the wording below changes in substance
 * (new provider, new data sent, different retention); everyone is then asked to accept again.
 */
export const CONSENT_VERSION = 1;

export const CONSENT_DISCLOSURE = {
  version: CONSENT_VERSION,
  title: "Before you search: your content is sent to Google Gemini",
  points: [
    "To find the relevant parts of your documents, your questions are sent to Google's Gemini API. When answers are generated, the relevant excerpts of your documents are sent as well.",
    "This app uses the Gemini API free tier. Google states that content sent through the free tier may be used to improve its products, which can include review by people. The free tier does not get the same data-use protections as the paid tier.",
    "Only use synthetic, public or dummy documents while this app runs on the free tier. Do not use confidential or personal documents.",
    "Your documents stay private to your account inside this app. Other users cannot search or read them.",
  ],
} as const;

export interface ConsentState {
  accepted: boolean;
  acceptedAt: string | null;
  disclosure: typeof CONSENT_DISCLOSURE;
}

export async function getConsent(userId: string): Promise<ConsentState> {
  const { rows } = await pool.query("SELECT ai_consent_at, ai_consent_version FROM users WHERE id = $1", [userId]);
  const r = rows[0];
  const accepted = !!r && r.ai_consent_at !== null && r.ai_consent_version === CONSENT_VERSION;
  return { accepted, acceptedAt: accepted ? new Date(r.ai_consent_at).toISOString() : null, disclosure: CONSENT_DISCLOSURE };
}

/** Records acceptance of the CURRENT disclosure. Accepting an outdated version is refused so a stale page cannot consent. */
export async function recordConsent(userId: string, version: unknown): Promise<ConsentState> {
  if (version !== CONSENT_VERSION) throw new HttpError(409, "consent_version_mismatch", "The disclosure has changed. Reload the page and read it again.");
  await pool.query("UPDATE users SET ai_consent_at = now(), ai_consent_version = $2 WHERE id = $1", [userId, CONSENT_VERSION]);
  return getConsent(userId);
}

/** Must be called before anything a user wrote is sent to the AI provider. */
export async function requireConsent(userId: string) {
  if (!(await getConsent(userId)).accepted) {
    throw new HttpError(403, "consent_required", "Please read and accept the data-use notice before using AI features.");
  }
}
