export type ProfileErrorCode =
  | 'INVALID_PROFILE'
  | 'INVALID_DISPLAY_NAME'
  | 'INVALID_COLLECTION'
  | 'INVALID_SOURCE'
  | 'INVALID_CONSENT_BASIS'
  | 'CONSENT_NOT_APPLICABLE'
  | 'CONSENT_REQUIRED'
  | 'INVALID_CONSENT_NOTE'
  | 'INVALID_SENSITIVITY'
  | 'INVALID_SENSITIVITY_RULE'
  | 'PRE_PROFILE_VAULT';

/**
 * Typed domain error for profile, collection, sensitivity, and consent invariants.
 * Messages are fixed generic strings and never echo caller-supplied names, notes, or paths.
 */
export class ProfileError extends Error {
  readonly code: ProfileErrorCode;

  constructor(code: ProfileErrorCode, message: string) {
    super(message);
    this.name = 'ProfileError';
    this.code = code;
  }
}

/**
 * A-49 (P-2b): why a redaction target is refused. `unknown-seq`: no such event (or not a sequence number);
 * `withdrawal-event`: a `key.destroyed`, `consent.withdrawn` or `redaction.applied` event (redacting it could undo a
 * withdrawal); `key-destroyed`: an item under a destroyed or erased key (already unreadable or withdrawn);
 * `subject-not-erased`: a consent record or collection binding whose profile or collection is not erased;
 * `not-redactable`: every other event.
 */
/** `recovery-needed` (R31-4): the vault has an interrupted write only the vault writer can finish; nothing was changed. */
export type RedactRefusal =
  | 'unknown-seq' | 'withdrawal-event' | 'key-destroyed' | 'subject-not-erased' | 'not-redactable' | 'recovery-needed';

/** REDACT_NOT_ALLOWED with a fixed reason (never input text). A refused batch writes nothing. */
export class RedactNotAllowedError extends Error {
  readonly code = 'REDACT_NOT_ALLOWED' as const;
  readonly reason: RedactRefusal;

  constructor(reason: RedactRefusal) {
    super(`REDACT_NOT_ALLOWED: ${reason}`);
    this.name = 'RedactNotAllowedError';
    this.reason = reason;
  }
}
