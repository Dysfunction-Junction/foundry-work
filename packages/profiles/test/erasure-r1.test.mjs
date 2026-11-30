// TEST ONLY: P-2a fix round 1 (R26) tests for `foundry-profiles`. Imported from `profiles.test.mjs` (the package test
// script lists its files explicitly). Every label, name and passphrase here is synthetic. Each test is named with the
// review finding it covers, "(P-2a r1 #N)".
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createVault, decodeKeyring, decodeRecoveryKey, ensureCollectionKeys } from 'vault';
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
