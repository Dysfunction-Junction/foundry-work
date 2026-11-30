// TEST ONLY: P-2a fix round 1 (R26) tests for `foundry-profiles`. Imported from `profiles.test.mjs` (the package test
// script lists its files explicitly). Every label, name and passphrase here is synthetic. Each test is named with the
// review finding it covers, "(P-2a r1 #N)".
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createVault, decodeKeyring, decodeRecoveryKey, destroyErasureKeys, ensureCollectionKeys, erasureKeyIds, openVaultReplay,
} from 'vault';
import * as profiles from '../dist/index.js';

const PASSPHRASE = 'TEST ONLY erasure r1 passphrase';
export const DATA_A = 'partner/test-source/2023';
export const DATA_B = 'partner/test-source/2024';
export const CHILD_A = 'child/test-source/2023';

/** A vault with `me`, `partner` (two data collections) and `child` (one data collection, child prompts switched on). */
export function r1Vault(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'foundry-erasure-r1-'));
  t.after(() => temp.remove());
  const vaultDir = join(temp.path, 'vault');
  const created = createVault(vaultDir, { passphrase: PASSPHRASE });
  const credential = { recoveryKey: decodeRecoveryKey(created.recoveryKey) };
  const keyringPath = join(vaultDir, 'keyring', 'keyring.json');
  profiles.addProfile(vaultDir, credential, { profile: 'me', displayName: 'TEST ONLY Owner' });
  profiles.addProfile(vaultDir, credential, { profile: 'partner', displayName: 'TEST ONLY Partner Label' });
  profiles.recordConsent(vaultDir, credential, { profile: 'partner', basis: 'exported-by-them' });
  profiles.addProfile(vaultDir, credential, { profile: 'child', displayName: 'TEST ONLY Child Label' });
  profiles.recordConsent(vaultDir, credential, { profile: 'child', basis: 'parent-or-guardian' });
  ensureCollectionKeys(keyringPath, created.vaultId, credential, 'partner', [DATA_A, DATA_B]);
  ensureCollectionKeys(keyringPath, created.vaultId, credential, 'child', [CHILD_A]);
  profiles.setCollectionPromptPolicy(vaultDir, credential, { collection: CHILD_A, allowChildModelPrompts: true });
  return { temp, vaultDir, vaultId: created.vaultId, credential, keyringPath };
}

export function withRing(vault, work) {
  const unlocked = decodeKeyring(readFileSync(vault.keyringPath), vault.credential, vault.vaultId);
  try {
    return work(unlocked);
  } finally {
    unlocked.masterKey.fill(0);
    for (const key of unlocked.keys.values()) key.fill(0);
  }
}

/** Every destroyed non-index key ID of the working keyring, sorted. */
export function destroyedKeyIds(vault) {
  return withRing(vault, unlocked => unlocked.keyring.keys
    .filter(entry => entry.kind !== 'index' && entry.state === 'destroyed').map(entry => entry.key_id).sort());
}

/**
 * A stand-in for the index package (it never opens an index): `ensure` runs the caller's done check and "rebuilds" a
 * generation that covers every event so far and records the destroyed key IDs of that moment. It also offers the
 * P-2a port (`generation`, `rebuild`), so a test runs on both shapes.
 */
export function fakeIndex(vault) {
  let generation;
  const calls = { rebuild: 0, ensure: 0 };
  const build = () => {
    calls.rebuild++;
    generation = {
      active: 'a'.repeat(32), staged: null, retiring: null,
      lastSeq: profiles.loadVaultProfileState(vault.vaultDir, vault.credential).lastEventSeq,
      destroyedKeys: destroyedKeyIds(vault),
    };
  };
  return {
    calls,
    generation: () => generation,
    rebuild: build,
    ensure(isCurrent) {
      calls.ensure++;
      if (isCurrent(generation)) return false;
      build();
      return true;
    },
  };
}

export const crashAt = wanted => point => { if (point === wanted) throw new Error(`TEST ONLY crash at ${point}`); };

const candidate = (vault, profile, collection, sensitivity = 'personal') => ({ vaultId: vault.vaultId, profile, collection, sensitivity });

test('(P-2a r1 #2) after step 1 only, a freshly replayed state refuses a candidate of the target, also an opted-in child candidate', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  const before = profiles.loadVaultProfileState(vault.vaultDir, vault.credential);
  assert.equal(profiles.isPromptEligible(candidate(vault, 'partner', DATA_A), before).eligible, true, 'eligible before');
  assert.equal(profiles.isPromptEligible(candidate(vault, 'child', CHILD_A, 'child'), before).eligible, true, 'opted in');
  for (const target of [{ profile: 'partner', collection: DATA_A }, { profile: 'child', collection: CHILD_A }]) {
    assert.throws(() => profiles.eraseTarget(vault.vaultDir, vault.credential, target, { index, checkpoint: crashAt('after-event') }),
      /TEST ONLY crash/u);
  }
  const state = profiles.loadVaultProfileState(vault.vaultDir, vault.credential);
  assert.deepEqual(profiles.isPromptEligible(candidate(vault, 'partner', DATA_A), state), { eligible: false, reason: 'WITHDRAWN_TARGET' });
  assert.deepEqual(profiles.isPromptEligible(candidate(vault, 'child', CHILD_A, 'child'), state),
    { eligible: false, reason: 'WITHDRAWN_TARGET' }, 'the child opt-in does not switch a withdrawn collection back on');
  assert.equal(profiles.isPromptEligible(candidate(vault, 'partner', DATA_B), state).eligible, true, 'the other collection stays');
  assert.deepEqual(profiles.filterItemsForModelPrompt([candidate(vault, 'partner', DATA_A), candidate(vault, 'partner', DATA_B)], state)
    .map(item => item.collection), [DATA_B]);
  // A profile erase stopped after step 1: every collection of the profile is refused.
  assert.throws(() => profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'partner' },
    { index, checkpoint: crashAt('after-event') }), /TEST ONLY crash/u);
  const later = profiles.loadVaultProfileState(vault.vaultDir, vault.credential);
  assert.deepEqual(profiles.isPromptEligible(candidate(vault, 'partner', DATA_B), later), { eligible: false, reason: 'WITHDRAWN_TARGET' });
  // The gate reads its private copy taken at replay time: emptying the public sets changes nothing.
  later.erasedProfiles.clear?.();
  later.erasedCollections.clear?.();
  assert.equal(profiles.isPromptEligible(candidate(vault, 'partner', DATA_B), later).eligible, false);
});

test('(P-2a r1 #1) one exported withdrawn check: event exists (keys active or not) or the owner profile is withdrawn', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  assert.equal(typeof profiles.isTargetWithdrawn, 'function', 'exported from foundry-profiles');
  assert.throws(() => profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'partner', collection: DATA_A },
    { index, checkpoint: crashAt('after-event') }), /TEST ONLY crash/u);
  let state = profiles.loadVaultProfileState(vault.vaultDir, vault.credential);
  assert.equal(profiles.isTargetWithdrawn(state, { collection: DATA_A }), true, 'step 1 only, key still active');
  assert.equal(profiles.isTargetWithdrawn(state, { collection: DATA_B }), false);
  assert.equal(profiles.isTargetWithdrawn(state, { profile: 'partner' }), false);
  // The public collection projection hides the withdrawn collection: no name, count or policy.
  assert.equal(profiles.listCollections(vault.vaultDir, vault.credential).collections.some(c => c.collection === DATA_A), false);
  // A prompt-policy write to it is ERASED and appends nothing.
  const seq = state.lastEventSeq;
  assert.throws(() => profiles.setCollectionPromptPolicy(vault.vaultDir, vault.credential, { collection: DATA_A, allowChildModelPrompts: true }),
    { code: 'ERASED' });
  assert.equal(profiles.loadVaultProfileState(vault.vaultDir, vault.credential).lastEventSeq, seq);
  // A whole profile: every collection of it is withdrawn, also one never named by an event.
  profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'child' }, { index });
  state = profiles.loadVaultProfileState(vault.vaultDir, vault.credential);
  assert.equal(profiles.isTargetWithdrawn(state, { profile: 'child' }), true);
  assert.equal(profiles.isTargetWithdrawn(state, { collection: CHILD_A }), true);
  assert.equal(profiles.isTargetWithdrawn(state, { collection: 'child/never-named/2020' }), true);
  assert.equal(profiles.listCollections(vault.vaultDir, vault.credential).collections.some(c => c.collection.startsWith('child/')), false);
  assert.throws(() => profiles.setCollectionPromptPolicy(vault.vaultDir, vault.credential, { collection: CHILD_A, allowChildModelPrompts: false }),
    { code: 'ERASED' });
});

test('(P-2a r1 #3) a reused step-1 event (written, killed before its fsync) is synced under the vault writer lock before step 2 starts', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  const target = { profile: 'partner', collection: DATA_A };
  // Kill after the complete record write, before the batch fsync.
  assert.throws(() => profiles.eraseTarget(vault.vaultDir, vault.credential, target, {
    index, writerCheckpoint: crashAt('before-batch-fsync'),
  }), /TEST ONLY crash at before-batch-fsync/u);
  // Without the TEST ONLY writer hook (an earlier build ignores it) nothing stops; this run then appended normally.
  const order = [];
  const resumed = profiles.eraseTarget(vault.vaultDir, vault.credential, target, {
    index,
    writerCheckpoint: point => { order.push(`writer:${point}`); },
    checkpoint: point => { order.push(`erase:${point}`); },
  });
  assert.equal(resumed.appendedEvent, false, 'the record of the killed run is reused');
  const synced = order.indexOf('writer:after-open-sync');
  const keys = order.indexOf('erase:before-keys');
  assert.ok(order.includes('writer:before-open-sync') && synced > order.indexOf('writer:before-open-sync'), JSON.stringify(order));
  assert.ok(synced >= 0 && keys > synced, `step 2 starts only after the reused event is synced: ${JSON.stringify(order)}`);
  assert.equal(resumed.keysDestroyed, 1);
  // An event appended in this run is synced by its own batch; a rerun with every step done syncs the reused event again.
  const again = [];
  profiles.eraseTarget(vault.vaultDir, vault.credential, target, {
    index, writerCheckpoint: point => { again.push(point); },
  });
  assert.ok(again.includes('after-open-sync'));
});

test('(P-2a r1 #4) the copies are counted only after steps 1 to 3; an unreadable register gives "copies not counted", never a failed erase', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  const order = [];
  const result = profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'partner', collection: DATA_A }, {
    index: { ...index, ensure: isCurrent => { order.push('step 3'); return index.ensure(isCurrent); } },
    checkpoint: point => { order.push(point); },
    copies: () => { order.push('copies'); return undefined; },
  });
  assert.deepEqual(order, ['after-event', 'before-keys', 'after-keys', 'step 3', 'copies']);
  assert.deepEqual([result.hidden, result.removedFromIndex], [true, true]);
  assert.deepEqual(result.keyDestroyed, { copiesCounted: false, onWorkingKeyring: true });
  const status = profiles.erasureStatus(vault.vaultDir, vault.credential, { profile: 'partner', collection: DATA_A },
    { index, copies: () => undefined });
  assert.deepEqual(status.keyDestroyed, { copiesCounted: false, onWorkingKeyring: true });
});

/** The `key.destroyed` events under `me`/`system`, with their bodies. */
function destroyedEvents(vault) {
  const source = openVaultReplay(vault.vaultDir, vault.credential);
  try {
    return [...source.replay({ withdrawalsOnly: true })]
      .filter(entry => entry.type === 'event' && entry.event.kind === 'key.destroyed').map(entry => entry.event.body);
  } finally {
    source.close();
  }
}

function profileKeyId(vault, label) {
  return withRing(vault, unlocked => unlocked.keyring.keys
    .find(entry => entry.kind === 'profile' && entry.state === 'active' && unlocked.labels.get(entry.key_id) === label)?.key_id);
}

test('(P-2a r1 #8) a pending erase of child does not explain the destroyed key of partner: profile add partner stays ERASED', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  // The compatibility case: partner's keys destroyed with no withdrawal event (not written by eraseTarget).
  destroyErasureKeys(vault.keyringPath, vault.vaultId, vault.credential, { profile: 'partner' });
  assert.throws(() => profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'partner' }), { code: 'ERASED' },
    'the conservative rule before any event');
  // Erasing the active child profile, stopped after step 1: its one event must not balance partner's destroyed key.
  assert.throws(() => profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'child' },
    { index, checkpoint: crashAt('after-event') }), /TEST ONLY crash/u);
  const before = destroyedKeyIds(vault);
  assert.throws(() => profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'partner' }), { code: 'ERASED' });
  assert.throws(() => profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'other' }), { code: 'ERASED' },
    'every unknown label stays ERASED while a destroyed profile key is unexplained');
  assert.deepEqual(destroyedKeyIds(vault), before, 'no replacement key was created');
  // Finishing child's erase explains child's key only: partner's key is still unexplained.
  profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'child' }, { index });
  assert.throws(() => profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'partner' }), { code: 'ERASED' });
  assert.throws(() => profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'other' }), { code: 'ERASED' });
});

test('(P-2a r1 #8) the key.destroyed body names the destroyed key (key_id): the profile key, or the collection key', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  const partnerKey = profileKeyId(vault, 'partner');
  const collectionKey = withRing(vault, unlocked => erasureKeyIds(unlocked, { profile: 'partner', collection: DATA_A }))[0];
  profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'partner', collection: DATA_A }, { index });
  profiles.eraseTarget(vault.vaultDir, vault.credential, { profile: 'partner' }, { index });
  assert.deepEqual(destroyedEvents(vault), [
    { collection: DATA_A, key_id: collectionKey },
    { profile: 'partner', key_id: partnerKey },
  ]);
  // An event whose key is destroyed explains it: with every destroyed profile key explained, a new label works and the
  // erased label stays refused.
  profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'other', displayName: 'TEST ONLY Other' });
  assert.throws(() => profiles.addProfile(vault.vaultDir, vault.credential, { profile: 'partner' }), { code: 'ERASED' });
  const state = profiles.loadVaultProfileState(vault.vaultDir, vault.credential);
  assert.equal(state.unexplainedDestroyedProfileKeys, 0);
});

test('(P-2a r1 #7) a copy counts only with the digest of the working keyring (R27-1 replaces the version and seal-time rule); otherwise "not confirmed"', t => {
  const vault = r1Vault(t);
  const index = fakeIndex(vault);
  const target = { profile: 'partner', collection: DATA_A };
  profiles.eraseTarget(vault.vaultDir, vault.credential, target, { index });
  const version = withRing(vault, unlocked => unlocked.keyring.version);
  const digest = createHash('sha256').update(readFileSync(vault.keyringPath)).digest('hex');
  const later = new Date(Date.now() + 60_000).toISOString();
  const copies = [
    // The restore case: a keyring from another history (another digest), however high its version or late its seal.
    { label: 'TEST ONLY restored-history', keyringSha256: 'e'.repeat(64), keyringVersion: version + 5, writtenAt: later },
    // A version and a seal time that the R26-4 rule would have counted, but no digest (an older register).
    { label: 'TEST ONLY no-digest', keyringSha256: null, keyringVersion: version, writtenAt: later },
    { label: 'TEST ONLY digest-field-absent', keyringVersion: version, writtenAt: later },
    { label: 'TEST ONLY confirmed', keyringSha256: digest },
  ];
  const status = profiles.erasureStatus(vault.vaultDir, vault.credential, target, { index, copies });
  assert.deepEqual(status.keyDestroyed, {
    onCopies: 2, ofCopies: 5, stillHolding: ['TEST ONLY restored-history', 'TEST ONLY no-digest', 'TEST ONLY digest-field-absent'],
  });
});
