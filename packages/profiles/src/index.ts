export { ProfileError, RedactNotAllowedError } from './errors.ts';
export type { ProfileErrorCode, RedactRefusal } from './errors.ts';

export { KEY_DESTROYED_NOT_YET, MAX_REDACTION_TARGETS, redactEvents, redactionCandidates, redactionStatus } from './redaction.ts';
export type {
  KeyDestroyedNotYet, RedactionCandidate, RedactionCandidates, RedactionCheckpoint, RedactionState, RedactionStatusOptions,
  RedactOptions, RedactResult,
} from './redaction.ts';

export {
  CONSENT_BASES,
  CONSENT_SUBJECT_PROFILES,
  PROFILE_IDS,
  SENSITIVITY_TIERS,
} from './types.ts';
export type {
  ClassificationInput,
  ClassificationResult,
  CollectionState,
  ConsentBasis,
  ConsentRecord,
  ConsentSubjectProfileId,
  ProfileId,
  ProfileRecord,
  PromptCandidateItem,
  PromptEligibility,
  PromptExclusionReason,
  SensitivityTier,
  UserSensitivityRule,
  VaultProfileState,
} from './types.ts';

export {
  assertCollectionForProfile,
  assertCollectionName,
  assertConsentBasis,
  assertConsentNote,
  assertConsentNoteForBasis,
  assertConsentSubjectProfile,
  assertDisplayName,
  assertProfileCollectionName,
  assertProfileId,
  assertSensitivityTier,
  assertSourceId,
  assertUserCollectionName,
  assertUserSensitivityRule,
  defaultCollectionForItem,
  formatUtcTimestamp,
  isConsentBasis,
  isConsentSubjectProfile,
  isProfileId,
  isSensitivityTier,
  MAX_COLLECTION_BYTES,
  MAX_CONSENT_NOTE_BYTES,
  MAX_DISPLAY_NAME_BYTES,
  MAX_RULE_ID_BYTES,
  MAX_RULE_PATTERN_BYTES,
  profileOfCollection,
  RESERVED_COLLECTION_PREFIX,
  SYSTEM_COLLECTION,
  validateCollectionName,
} from './validation.ts';

export {
  byteScanWindows,
  classifySensitivity,
  compareSensitivity,
  DEFAULT_SENSITIVITY_BY_SOURCE,
  defaultSensitivityForSource,
  maxSensitivity,
  SCAN_OVERLAP_BYTES,
  SCAN_WINDOW_BYTES,
  SENSITIVITY_PRECEDENCE,
  SHIPPED_SCAN_PATTERNS,
  stringScanWindows,
} from './sensitivity.ts';
export type { ShippedScanPattern } from './sensitivity.ts';

export { isDefaultCollectionName } from './default-collection.ts';

export { filterItemsForModelPrompt, isPromptEligible } from './prompt-policy.ts';
export { isTargetWithdrawn } from './withdrawn.ts';
export type { WithdrawnTarget } from './withdrawn.ts';

export { assertErasureTarget, eraseTarget, erasureStatus, INDEX_REBUILD_NEEDED, RECOVERY_NEEDED } from './erasure.ts';
export type {
  EraseOptions,
  EraseResult,
  ErasureCheckpoint,
  ErasureCopies,
  ErasureCopy,
  ErasureIndex,
  ErasureIndexGeneration,
  ErasureState,
  ErasureStatusOptions,
  ErasureTarget,
  KeyDestroyedState,
  IndexRebuildNeeded,
  RecoveryNeeded,
} from './erasure.ts';

export {
  addProfile,
  addSensitivityRule,
  assertImportConsent,
  assertProfileVault,
  erasedTargetsOf,
  hasActiveConsent,
  listCollections,
  listConsents,
  listProfiles,
  loadVaultProfileState,
  recordCollectionBindings,
  recordConsent,
  setCollectionPromptPolicy,
} from './store.ts';
export type {
  AddProfileInput,
  AddProfileResult,
  AddSensitivityRuleResult,
  RecordCollectionBindingsResult,
  RecordConsentInput,
  RecordConsentResult,
  SetCollectionPromptPolicyInput,
  SetCollectionPromptPolicyResult,
} from './store.ts';
