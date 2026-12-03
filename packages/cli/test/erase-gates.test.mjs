// TEST ONLY: P-2a (A-48) gate tests 1 to 5. Imported from `profiles-cli.test.mjs` (the package test script lists its
// files explicitly). They need the P-2a commands and library functions, so each one fails on main. Synthetic data only.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readIndexGeneration, rebuildIndex, rebuildIndexUnlessCurrent, searchIndex } from 'foundry-index';
import { addSensitivityRule, eraseTarget, loadVaultProfileState } from 'foundry-profiles';
import { decodeKeyring, decodeVaultMetadata, openVaultReplay } from 'vault';
import { loadProjection } from '../dist/derive.js';
import { COLLECTION_2023, COLLECTION_2024, erasureHome, keyStates, WORDS } from './erase-cli.test.mjs';
import { PASSPHRASE, runInline } from './helpers.mjs';

const credential = { passphrase: PASSPHRASE };
const vaultIdOf = vaultDir => decodeVaultMetadata(readFileSync(join(vaultDir, 'VAULT.json'))).vault_id;

/** Every search word's hit count, as the user sees it. */
async function visible(h) {
  const counts = {};
  for (const [name, word] of Object.entries(WORDS)) counts[name] = await h.searchCount(word);
  return counts;
}

/** Records the read-only replay could not decrypt (destroyed keys) and the count the replay itself reports. */
function replaySkips(vaultDir) {
  const source = openVaultReplay(vaultDir, credential);
  try {
    const iterator = source.replay();
    let seen = 0;
    for (;;) {
      const next = iterator.next();
      if (next.done) return { seen, reported: next.value.skipped };
      if (next.value.type === 'skipped') seen++;
    }
  } finally {
    source.close();
  }
}

async function profileListJson(h) {
  const listed = await h.run(['profile', 'list', '--reveal', '--json']);
  assert.equal(listed.code, 0, listed.stderr);
  return JSON.parse(listed.stdout).profiles;
}

/** Shared checks of gates 1 and 2: search, vault verify, replay skips, rebuild = incremental, re-import refused. */
async function assertErasedEverywhere(h, hiddenWords, keptWords) {
  const incremental = await visible(h);
  for (const word of hiddenWords) assert.equal(incremental[word], 0, `${word} is not found after the erasure`);
  for (const word of keptWords) assert.equal(incremental[word], 1, `${word} is still found`);
  const verified = await runInline(h.dir, ['vault', 'verify', '--vault', h.home]);
  assert.equal(verified.code, 0, verified.stderr);
  const skips = replaySkips(join(h.home, 'vault'));
  assert.ok(skips.seen >= hiddenWords.length, 'the replay skips the records of the destroyed keys');
  assert.equal(skips.reported, skips.seen, 'and counts them');
  await h.ok(['index', 'rebuild']);
  assert.deepEqual(await visible(h), incremental, 'a full rebuild shows the same result as the incremental path');
  const keys = keyStates(h.home);
  const reimport = await h.run(['import', h.archives.partner, '--profile', 'partner']);
  assert.equal(reimport.code, 2);
  assert.match(reimport.stderr, /\[ERASED\]\n$/u);
  assert.deepEqual(keyStates(h.home), keys, 'the refused re-import created no key');
}

test('P-2a gate 1: collection erase hides it from search, verify passes, replay skips and counts, rebuild = incremental, re-import ERASED', async t => {
  const h = await erasureHome(t);
  assert.deepEqual(await visible(h), { a2023: 1, b2024: 1, owner: 1 });
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  await assertErasedEverywhere(h, ['a2023'], ['b2024', 'owner']);
});

test('P-2a gate 2: profile erase hides every collection; display name and scoped rules are gone from profile list and replay', async t => {
  const h = await erasureHome(t);
  const vaultDir = join(h.home, 'vault');
  addSensitivityRule(vaultDir, credential, { id: 'partner-scoped', tier: 'private', profile: 'partner', keyword: 'test-only-scoped' });
  const before = await profileListJson(h);
  assert.equal(before.find(p => p.profile === 'partner')?.displayName, 'TEST ONLY Partner Label');
  await h.ok(['profile', 'erase', 'partner', '--confirm', 'partner']);
  await assertErasedEverywhere(h, ['a2023', 'b2024'], ['owner']);
  const after = await profileListJson(h);
  assert.equal(after.some(p => p.profile === 'partner'), false, 'no display name in profile list');
  assert.equal(after.find(p => p.profile === 'me')?.displayName, 'TEST ONLY Owner');
  const state = loadVaultProfileState(vaultDir, credential);
  assert.equal(state.profiles.has('partner'), false);
  assert.equal(state.sensitivityRules.some(rule => rule.id === 'partner-scoped'), false, 'scoped rules gone from replay');
  assert.ok(!JSON.stringify([...state.profiles.values()]).includes('TEST ONLY Partner Label'));
});

/** Every file under `dir`, recursively. Also used by the P-2b gate 5 (`redact-gates.test.mjs`). */
export function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

test('P-2a gate 3: after a collection erase the word is absent from every index file (database, WAL, journal); old generation and key gone', async t => {
  const h = await erasureHome(t);
  const vaultDir = join(h.home, 'vault');
  const id = vaultIdOf(vaultDir);
  // An unencrypted index (test-only policy), so the bytes on disk can be searched.
  const plain = join(h.dir, 'plain-index');
  mkdirSync(plain);
  const options = {
    directory: plain, vaultDirectory: vaultDir, credential,
    policy: { adapter: 'plain', allowPlain: true, checkDiskEncryption: () => true },
    projection: await loadProjection(),
  };
  rebuildIndex(options);
  const marker = Buffer.from(WORDS.a2023, 'utf8');
  const holding = () => filesUnder(plain).filter(file => readFileSync(file).includes(marker));
  assert.ok(holding().length > 0, 'the word is on disk before the erasure (the check can see it)');
  const old = readIndexGeneration(plain, id).active;
  assert.ok(old);
  const result = eraseTarget(vaultDir, credential, { profile: 'partner', collection: COLLECTION_2023 }, {
    index: { generation: () => readIndexGeneration(plain, id), ensure: isCurrent => rebuildIndexUnlessCurrent(options, isCurrent) },
  });
  // This gate adds a second index folder beside the CLI's own, so the keyring holds two active index keys and the
  // derived `removedFromIndex` stays false by design (it requires no other active index key). Check this folder.
  assert.equal(result.rebuiltIndex, true);
  assert.deepEqual(holding(), [], 'no index file holds the word');
  const now = readIndexGeneration(plain, id);
  assert.notEqual(now.active, old, 'a new generation');
  assert.deepEqual([now.staged, now.retiring], [null, null], 'published, nothing staged or retiring');
  assert.ok(now.lastSeq >= result.eventSeq, 'the generation covers the erasure event');
  assert.equal(filesUnder(plain).some(file => file.includes(old)), false, 'the old generation files are removed');
  const unlocked = decodeKeyring(readFileSync(join(vaultDir, 'keyring', 'keyring.json')), credential, id);
  try {
    assert.equal(unlocked.keyring.keys.find(entry => entry.key_id === old)?.state, 'destroyed', 'the old index key is destroyed');
  } finally {
    unlocked.masterKey.fill(0);
    for (const key of unlocked.keys.values()) key.fill(0);
  }
  assert.equal(searchIndex(options, WORDS.b2024, {}).length, 1, 'the other collection stays searchable');
});

test('P-2a gate 4: a restore from a second copy sealed before the erasure does not bring the erased collection back', async t => {
  const h = await erasureHome(t);
  const drive = join(h.dir, 'drive');
  mkdirSync(drive);
  const hooks = { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) };
  const stdin = { stdin: `${PASSPHRASE}\n`, hooks };
  const init = await h.run(['vault', 'copy', 'init', drive, '--label', 'test-copy'], stdin);
  assert.equal(init.code, 0, init.stderr);
  const sealed = await h.run(['vault', 'seal', drive], stdin);
  assert.equal(sealed.code, 0, sealed.stderr);
  const erased = await h.run(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  assert.equal(erased.code, 0, erased.stderr);
  // R26-4: a copy without positive signs of a post-erasure keyring is listed as "not confirmed".
  assert.match(erased.stdout, /^Key destroyed: on 1 of 2 copies; not confirmed: test-copy/mu);
  // The copy's keyring still holds the collection key active.
  const vaultDir = join(h.home, 'vault');
  const id = vaultIdOf(vaultDir);
  const copyRing = decodeKeyring(readFileSync(join(drive, 'keyring', 'keyring.json')), credential, id);
  const workRing = decodeKeyring(readFileSync(join(vaultDir, 'keyring', 'keyring.json')), credential, id);
  try {
    const destroyed = workRing.keyring.keys.filter(entry => entry.kind === 'collection' && entry.state === 'destroyed').map(entry => entry.key_id);
    assert.equal(destroyed.length, 1);
    assert.equal(copyRing.keyring.keys.find(entry => entry.key_id === destroyed[0])?.state, 'active', 'the copy still holds the key');
  } finally {
    for (const ring of [copyRing, workRing]) {
      ring.masterKey.fill(0);
      for (const key of ring.keys.values()) key.fill(0);
    }
  }
  // Restore: the copy's sealed files and OLD keyring, plus the working open segment (the erasure event is there).
  const restore = join(h.dir, 'restore');
  mkdirSync(restore);
  for (const name of ['VAULT.json', 'HEAD.json', 'segments', 'keyring']) {
    assert.ok(existsSync(join(drive, name)), `the copy holds ${name}`);
    cpSync(join(drive, name), join(restore, name), { recursive: true });
  }
  cpSync(join(vaultDir, 'open'), join(restore, 'open'), { recursive: true });
  const restored = { directory: join(h.dir, 'restore-index'), vaultDirectory: restore, credential, projection: await loadProjection() };
  rebuildIndex(restored);
  assert.equal(searchIndex(restored, WORDS.a2023, {}).length, 0, 'the restore rule hides the erased collection');
  assert.equal(searchIndex(restored, WORDS.b2024, {}).length, 1, 'the other collection is restored');
  assert.equal(searchIndex(restored, WORDS.owner, {}).length, 1);
  assert.ok(statSync(join(restore, 'keyring', 'keyring.json')).size > 0);
});

test('P-2a gate 5: erasing one collection leaves the other collections, the display name, scoped rules and other profiles', async t => {
  const h = await erasureHome(t);
  const vaultDir = join(h.home, 'vault');
  addSensitivityRule(vaultDir, credential, { id: 'partner-scoped', tier: 'private', profile: 'partner', keyword: 'test-only-scoped' });
  await h.ok(['profile', 'add', 'child', '--display-name', 'TEST ONLY Child']);
  const profilesBefore = await profileListJson(h);
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  assert.deepEqual(await visible(h), { a2023: 0, b2024: 1, owner: 1 });
  const profilesAfter = await profileListJson(h);
  const pick = list => list.map(({ profile, displayName, sensitivityRules }) => ({ profile, displayName, sensitivityRules }));
  assert.deepEqual(pick(profilesAfter), pick(profilesBefore), 'display names and rules of every profile are unchanged');
  const state = loadVaultProfileState(vaultDir, credential);
  assert.ok(state.sensitivityRules.some(rule => rule.id === 'partner-scoped'));
  assert.equal(state.collections.has(COLLECTION_2024), true);
  // Other profiles are untouched: the owner's import still runs.
  const more = await h.run(['import', h.archives.owner]);
  assert.equal(more.code, 0, more.stderr);
  const status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2024, '--json'])).stdout);
  assert.equal(status.hidden, false, 'the other collection was never erased');
});
