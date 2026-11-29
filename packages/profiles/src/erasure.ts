/**
 * A-48 (P-2a): erase a whole profile or one collection by key destruction (Architecture 5.7, steps 1 to 3).
 *
 * Order of operations, each step durable before the next starts:
 * 1. Append `key.destroyed` under `me`'s `system` key. Body `{ profile }` for a profile, `{ collection }` (the full
 *    `<profile>/...` name) for a collection, nothing else: the index hides one target per body field (`recordHidden`),
 *    and the profiles replay erases a profile only for `body.profile`. From here on every read path hides the target
 *    and the importer and `ensureCollectionKeys` refuse it with ERASED, even while its keys are still active.
 * 2. Destroy `erasureKeyIds(current keyring, target)` in the working keyring (one publish, `destroyErasureKeys`).
 *    Steps 1 and 2 run inside ONE vault writer session (the vault writer lock is held across both).
 * 3. Bring the index up to date and build a new index generation, retiring the old index key (the existing index
 *    rebuild path, under the index writer lock). The profiles package does not depend on the index package, so the
 *    caller passes this step in (`ErasureIndex`); the CLI passes `rebuildIndex` and the index catalog reader.
 *
 * The state is DERIVED, never stored in a progress file: step 1 done = the event exists; step 2 done = every key that
 * `erasureKeyIds` lists is destroyed (after a profile erasure the destroyed profile key has no label, so with the event
 * present and no active profile of that label, step 2 is done); step 3 done = the published index generation covers the
 * event's sequence, no generation is staged or retiring, and no other index key is active. A repeated erase continues
 * from the first step not done and is a no-op when all are done.
 *
 * Credentials (V6_KEY_CACHE_FINDING item 7, A-34): an erasure always runs on a fresh passphrase or recovery key that
 * the caller has just read. No key cache is read or written here; `none` is the only key-cache adapter that exists.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertErasable,
  decodeKeyring,
  decodeVaultMetadata,
  destroyErasureKeys,
  EraseNotAllowedError,
  erasureKeyIds,
  openVaultReplay,
  unlockVault,
} from 'vault';
import type { Unlock, VaultCredential } from 'vault';
import { ProfileError } from './errors.ts';
import { withSystemEventWriter } from './store.ts';
import type { ProfileId } from './types.ts';
import { assertProfileCollectionName, assertProfileId, formatUtcTimestamp, SYSTEM_COLLECTION } from './validation.ts';

const OWNER_PROFILE: ProfileId = 'me';

/** A whole profile, or one collection of it (`collection` is the full `<profile>/...` name). */
export type ErasureTarget = { readonly profile: ProfileId; readonly collection?: string };

/** The index generation catalog as the index package reads it (no key needed). */
export interface ErasureIndexGeneration {
  readonly active: string | null;
  readonly staged: string | null;
  readonly retiring: string | null;
  readonly lastSeq: number;
}

/** Step 3, supplied by the caller (the profiles package does not depend on the index package). */
export interface ErasureIndex {
  /** The published generation, or undefined when no index exists yet. Read-only. */
  generation(): ErasureIndexGeneration | undefined;
  /** The existing index rebuild path: new generation from a full replay (withdrawals first), old key retired. */
  rebuild(): void;
}

/** One registered second copy: its label and the keyring version it last received (null: none recorded). */
export interface ErasureCopy {
  readonly label: string;
  readonly keyringVersion: number | null;
}

/** The three states, always reported separately (Architecture 5.7). */
export interface ErasureState {
  /** Step 1: the `key.destroyed` event exists. */
  readonly hidden: boolean;
  /** Step 3: the published index generation was built after the event and the old generation key is destroyed. */
  readonly removedFromIndex: boolean;
  /**
   * Steps 2 and 4: `ofCopies` = 1 (the working keyring) + the registered second copies. `onCopies` = 1 when step 2 is
   * done, plus every copy whose recorded keyring version is at least the working keyring's version now (only such a
   * copy surely holds a keyring written after step 2; see A-48 for why this is conservative). `stillHolding` lists the
   * other copies by label; a copy with no recorded keyring is always still holding.
   */
  readonly keyDestroyed: { readonly onCopies: number; readonly ofCopies: number; readonly stillHolding: readonly string[] };
  /** The event's sequence, when step 1 is done. */
  readonly eventSeq: number | null;
}

export interface EraseResult extends ErasureState {
  /** True when this call appended the event (false: an earlier run had, so this run resumed). */
  readonly appendedEvent: boolean;
  /** Keyring entries this call destroyed (0 when an earlier run had destroyed them). */
  readonly keysDestroyed: number;
  /** True when this call ran the index rebuild. */
  readonly rebuiltIndex: boolean;
}

/** Test-only crash points between the steps (the CLI passes a hook to the index rebuild for step 3). */
export type ErasureCheckpoint = 'after-event' | 'after-keys';

export interface EraseOptions {
  readonly index: ErasureIndex;
  readonly copies?: readonly ErasureCopy[];
  readonly now?: () => Date;
  /** TEST ONLY: called after each durable step; throwing from it simulates a crash at that boundary. */
  readonly checkpoint?: (point: ErasureCheckpoint) => void;
}

export interface ErasureStatusOptions {
  readonly index: Pick<ErasureIndex, 'generation'>;
  readonly copies?: readonly ErasureCopy[];
}

/**
 * Validate a target before any key derivation: a generic profile (INVALID_PROFILE) and, for a collection, a
 * `<profile>/...` name of that profile (INVALID_COLLECTION). `me` and `<profile>/system` are ERASE_NOT_ALLOWED (codec).
 */
export function assertErasureTarget(input: unknown): ErasureTarget {
  const fields = input !== null && typeof input === 'object' ? input as { profile?: unknown; collection?: unknown } : {};
  const profile = assertProfileId(fields.profile);
  if (fields.collection === undefined) {
    assertErasable({ profile });
    return { profile };
  }
  const { collection, profile: owner } = assertProfileCollectionName(fields.collection);
  if (owner !== profile) {
    throw new ProfileError('INVALID_COLLECTION', 'The collection must belong to the profile of the erasure target.');
  }
  assertErasable({ profile, collection });
  return { profile, collection };
}

/**
 * A-42 pattern: one `UnlockSession` per call (one KDF run with a passphrase, none with a recovery key), disposed in
 * `finally`. A caller's `{ session }` is used unchanged and never disposed.
 */
function withSession<T>(keyringPath: string, vaultId: string, credential: Unlock, work: (credential: Unlock) => T): T {
  if (credential !== null && typeof credential === 'object' && (credential as { session?: unknown }).session !== undefined) {
    return work(credential);
  }
  const session = unlockVault(keyringPath, vaultId, credential as VaultCredential);
  try {
    return work({ session });
  } finally {
    session.dispose();
  }
}

function paths(vaultDir: string) {
  const root = resolve(vaultDir);
  const vaultId = decodeVaultMetadata(readFileSync(join(root, 'VAULT.json'))).vault_id;
  return { root, vaultId, keyringPath: join(root, 'keyring', 'keyring.json') };
}

function eventBody(target: ErasureTarget): Record<string, string> {
  return target.collection === undefined ? { profile: target.profile } : { collection: target.collection };
}

/** The pinned body shape: a profile erasure names only `profile`, a collection erasure only `collection`. */
function matchesTarget(body: unknown, target: ErasureTarget): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const fields = body as Record<string, unknown>;
  return target.collection === undefined
    ? fields.profile === target.profile && fields.collection === undefined
    : fields.collection === target.collection && fields.profile === undefined;
}

/** The sequence of the first `key.destroyed` event for `target` under `me`/`system` (withdrawal replay only). */
function findErasureEvent(vaultDir: string, credential: Unlock, target: ErasureTarget): number | undefined {
  const source = openVaultReplay(vaultDir, credential);
  try {
    for (const entry of source.replay({ withdrawalsOnly: true })) {
      if (entry.type !== 'event') continue;
      const { kind, profile, collection, body } = entry.event;
      if (kind === 'key.destroyed' && profile === OWNER_PROFILE && collection === SYSTEM_COLLECTION
        && matchesTarget(body, target)) {
        return entry.seq;
      }
    }
    return undefined;
  } finally {
    source.close();
  }
}

type Unlocked = ReturnType<typeof decodeKeyring>;

function withKeyring<T>(keyringPath: string, vaultId: string, credential: Unlock, work: (unlocked: Unlocked) => T): T {
  const unlocked = decodeKeyring(readFileSync(keyringPath), credential, vaultId);
  try {
    return work(unlocked);
  } finally {
    unlocked.masterKey.fill(0);
    for (const key of unlocked.keys.values()) key.fill(0);
    unlocked.labels.clear();
  }
}

/** `erasureKeyIds` for a target whose event exists: an unknown target then means nothing is left (step 2 done). */
function listedKeys(unlocked: Unlocked, target: ErasureTarget): string[] {
  try {
    return erasureKeyIds(unlocked, target);
  } catch (error) {
    if (error instanceof EraseNotAllowedError && error.reason === 'unknown-target') return [];
    throw error;
  }
}

function keysDestroyed(unlocked: Unlocked, target: ErasureTarget): boolean {
  const ids = new Set(listedKeys(unlocked, target));
  return unlocked.keyring.keys.every(entry => !ids.has(entry.key_id) || entry.state === 'destroyed');
}

function indexCurrent(unlocked: Unlocked, generation: ErasureIndexGeneration | undefined, eventSeq: number): boolean {
  if (!generation || generation.active === null || generation.staged !== null || generation.retiring !== null) return false;
  if (generation.lastSeq < eventSeq) return false;
  return unlocked.keyring.keys.every(entry => entry.kind !== 'index' || entry.state !== 'active'
    || entry.key_id === generation.active);
}

function stateOf(
  unlocked: Unlocked, target: ErasureTarget, eventSeq: number | undefined,
  generation: ErasureIndexGeneration | undefined, copies: readonly ErasureCopy[],
): ErasureState {
  const hidden = eventSeq !== undefined;
  const keysGone = hidden && keysDestroyed(unlocked, target);
  const version = unlocked.keyring.version;
  const current = copies.filter(copy => keysGone && copy.keyringVersion !== null && copy.keyringVersion >= version);
  return {
    hidden,
    removedFromIndex: hidden && indexCurrent(unlocked, generation, eventSeq),
    keyDestroyed: {
      onCopies: keysGone ? 1 + current.length : 0,
      ofCopies: 1 + copies.length,
      stillHolding: copies.filter(copy => !current.includes(copy)).map(copy => copy.label),
    },
    eventSeq: eventSeq ?? null,
  };
}

/**
 * Run (or resume) the erasure of `target`. The caller has the CLI's command lock and a fresh credential; see the
 * module comment for the steps and the derived resume rule. Refusals (before anything is written): INVALID_PROFILE,
 * INVALID_COLLECTION, ERASE_NOT_ALLOWED (`owner-profile`, `system-collection`, `unknown-target`).
 */
export function eraseTarget(vaultDir: string, credential: Unlock, input: ErasureTarget, options: EraseOptions): EraseResult {
  const target = assertErasureTarget(input);
  const { root, vaultId, keyringPath } = paths(vaultDir);
  return withSession(keyringPath, vaultId, credential, session => eraseUnlocked(root, vaultId, keyringPath, session, target,
    options));
}

function eraseUnlocked(
  root: string, vaultId: string, keyringPath: string, credential: Unlock, target: ErasureTarget, options: EraseOptions,
): EraseResult {
  let appendedEvent = false;
  let destroyed = 0;
  // Unknown target, refused before anything is written: no keys can be listed for it and no event names it.
  const listed = withKeyring(keyringPath, vaultId, credential, unlocked => listedKeys(unlocked, target).length);
  if (listed === 0 && findErasureEvent(root, credential, target) === undefined) {
    throw new EraseNotAllowedError('unknown-target');
  }
  // Steps 1 and 2 under one vault writer session: opening it also recovers an interrupted earlier write.
  const eventSeq = withSystemEventWriter(root, credential, OWNER_PROFILE, append => {
    let seq = findErasureEvent(root, credential, target);
    if (seq === undefined) {
      const ts = formatUtcTimestamp(options.now?.() ?? new Date());
      [seq] = append([{
        ts, kind: 'key.destroyed', profile: OWNER_PROFILE, collection: SYSTEM_COLLECTION, sensitivity: 'personal',
        body: eventBody(target),
      }]);
      appendedEvent = true;
    }
    options.checkpoint?.('after-event');
    // Step 2: recomputed from the CURRENT keyring, so a key created after the event is destroyed too.
    destroyed = destroyErasureKeys(keyringPath, vaultId, credential, target).destroyed;
    return seq!;
  });
  options.checkpoint?.('after-keys');
  // Step 3.
  const needsIndex = withKeyring(keyringPath, vaultId, credential,
    unlocked => !indexCurrent(unlocked, options.index.generation(), eventSeq));
  if (needsIndex) options.index.rebuild();
  const state = withKeyring(keyringPath, vaultId, credential,
    unlocked => stateOf(unlocked, target, eventSeq, options.index.generation(), options.copies ?? []));
  return { ...state, appendedEvent, keysDestroyed: destroyed, rebuiltIndex: needsIndex };
}

/**
 * The three states of `target` without changing anything. It needs the credential: the event and the profile labels
 * are encrypted, and Architecture 5.4 accepts erasure states only from a MAC-verified keyring. A target that was never
 * erased and has no keys is ERASE_NOT_ALLOWED `unknown-target`.
 */
export function erasureStatus(
  vaultDir: string, credential: Unlock, input: ErasureTarget, options: ErasureStatusOptions,
): ErasureState {
  const target = assertErasureTarget(input);
  const { root, vaultId, keyringPath } = paths(vaultDir);
  return withSession(keyringPath, vaultId, credential, session => {
    const eventSeq = findErasureEvent(root, session, target);
    return withKeyring(keyringPath, vaultId, session, unlocked => {
      if (eventSeq === undefined && listedKeys(unlocked, target).length === 0) {
        throw new EraseNotAllowedError('unknown-target');
      }
      return stateOf(unlocked, target, eventSeq, options.index.generation(), options.copies ?? []);
    });
  });
}
