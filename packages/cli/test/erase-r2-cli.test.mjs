// TEST ONLY: P-2a fix round 2 (R27) CLI tests. Every archive, word, label and passphrase here is synthetic. Each
// test is named with the review finding it covers, "(P-2a r2 #N)".
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeKeyring, decodeVaultMetadata, ensureCollectionKeys } from 'vault';
import { COLLECTION_2023, erasureHome } from './erase-cli.test.mjs';
import { makeWritableTree, PASSPHRASE } from './helpers.mjs';

const STDIN = { stdin: `${PASSPHRASE}\n` };

/** The working keyring version. */
function workingVersion(keyringPath, id) {
  const unlocked = decodeKeyring(readFileSync(keyringPath), { passphrase: PASSPHRASE }, id);
  try {
    return unlocked.keyring.version;
  } finally {
    unlocked.masterKey.fill(0);
    for (const key of unlocked.keys.values()) key.fill(0);
  }
}

/** Seal a fresh copy at a synthetic drive folder. */
async function sealCopy(h, name) {
  const drive = join(h.dir, name);
  mkdirSync(drive);
  const hooks = { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) };
  const init = await h.run(['vault', 'copy', 'init', drive, '--label', name], { ...STDIN, hooks });
  assert.equal(init.code, 0, init.stderr);
  const sealed = await h.run(['vault', 'seal', drive], { ...STDIN, hooks });
  assert.equal(sealed.code, 0, sealed.stderr);
  return drive;
}

const nextSecond = () => new Promise(r => setTimeout(r, 1100));

test('(P-2a r2 #1) Codex history: a copy sealed from a restored pre-erasure history is "not confirmed" at a later second with a matched keyring version', async t => {
  const h = await erasureHome(t);
  const id = decodeVaultMetadata(readFileSync(join(h.home, 'vault', 'VAULT.json'))).vault_id;
  const keyringPath = join(h.home, 'vault', 'keyring', 'keyring.json');
  // 1. Snapshot the live (pre-erasure) vault.
  const preVault = join(h.dir, 'pre-vault');
  cpSync(join(h.home, 'vault'), preVault, { recursive: true });
  // 2. Erase the collection (post-erasure state), then save that vault+index.
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  const savedVersion = workingVersion(keyringPath, id);
  const postVault = join(h.dir, 'post-vault');
  const postIndex = join(h.dir, 'post-index');
  cpSync(join(h.home, 'vault'), postVault, { recursive: true });
  cpSync(join(h.home, 'index'), postIndex, { recursive: true });
  // 3. Restore the pre-erasure snapshot (the target collection key is still live).
  makeWritableTree(join(h.home, 'vault'));
  rmSync(join(h.home, 'vault'), { recursive: true, force: true });
  cpSync(preVault, join(h.home, 'vault'), { recursive: true });
  // 4. Add unrelated keys until the keyring version reaches the saved post-erasure version.
  let added = 0;
  while (workingVersion(keyringPath, id) < savedVersion) {
    ensureCollectionKeys(keyringPath, id, { passphrase: PASSPHRASE }, 'me', [`me/test-source/${2030 + added}`]);
    added++;
  }
  // 5. Seal copy A at a LATER second, with the target key still live.
  await nextSecond();
  await sealCopy(h, 'copy-a');
  // 6. Restore the saved post-erasure vault+index, keeping A's receipt (the register is untouched).
  makeWritableTree(join(h.home, 'vault'));
  rmSync(join(h.home, 'vault'), { recursive: true, force: true });
  cpSync(postVault, join(h.home, 'vault'), { recursive: true });
  makeWritableTree(join(h.home, 'index'));
  rmSync(join(h.home, 'index'), { recursive: true, force: true });
  cpSync(postIndex, join(h.home, 'index'), { recursive: true });
  // Under R27-1 the digest of A's keyring (target key live) cannot match the post-erasure working keyring.
  const status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 1, ofCopies: 2, stillHolding: ['copy-a'] });
});

test('(P-2a r2 #2) an EACCES register read after the erase gives "copies not counted"; a retry succeeds', async t => {
  const h = await erasureHome(t);
  await sealCopy(h, 'copy-e');
  const eacces = Object.assign(new Error('TEST ONLY EACCES register read'), { code: 'EACCES' });
  const erased = await h.run(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023, '--json'], {
    ...STDIN, hooks: { eraseRegisterFault: eacces },
  });
  assert.equal(erased.code, 0, erased.stderr);
  const state = JSON.parse(erased.stdout);
  assert.equal(state.hidden, true);
  assert.equal(state.removedFromIndex, true);
  assert.deepEqual(state.keyDestroyed, { copiesCounted: false, onWorkingKeyring: true });
  // The erase committed; a retry without the fault succeeds and counts the copies.
  const retried = await h.run(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023, '--json'], { ...STDIN });
  assert.equal(retried.code, 0, retried.stderr);
  const again = JSON.parse(retried.stdout);
  assert.equal(again.keyDestroyed.onCopies, 1);
  assert.equal(again.keyDestroyed.ofCopies, 2);
});

test('(P-2a r2 #2) a non-fs error at the register boundary still gives INTERNAL', async t => {
  const h = await erasureHome(t);
  const plain = new Error('TEST ONLY non-fs register error');
  const erased = await h.run(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023], {
    ...STDIN, hooks: { eraseRegisterFault: plain },
  });
  assert.equal(erased.code, 2);
  assert.match(erased.stderr, /\[INTERNAL\]/u);
  // A Node programming error carries a string `code` too (ERR_*), but it is not an fs error: still INTERNAL.
  const nodeError = Object.assign(new TypeError('TEST ONLY node arg error'), { code: 'ERR_INVALID_ARG_TYPE' });
  const again = await h.run(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023], {
    ...STDIN, hooks: { eraseRegisterFault: nodeError },
  });
  assert.equal(again.code, 2);
  assert.match(again.stderr, /\[INTERNAL\]/u);
});

test('(P-2a r2 #1) a copy sealed after step 2 is "not confirmed" after any later key change', async t => {
  const h = await erasureHome(t);
  const id = decodeVaultMetadata(readFileSync(join(h.home, 'vault', 'VAULT.json'))).vault_id;
  const keyringPath = join(h.home, 'vault', 'keyring', 'keyring.json');
  await sealCopy(h, 'copy-d');
  await nextSecond();
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  // Seal after step 2: the copy receives the post-destruction keyring, so it is counted.
  const sealed = await h.run(['vault', 'seal', join(h.dir, 'copy-d')], {
    ...STDIN, hooks: { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) },
  });
  assert.equal(sealed.code, 0, sealed.stderr);
  let status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 2, ofCopies: 2, stillHolding: [] });
  // One unrelated key change invalidates the copy's digest until the next seal.
  ensureCollectionKeys(keyringPath, id, { passphrase: PASSPHRASE }, 'me', ['me/test-source/2040']);
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 1, ofCopies: 2, stillHolding: ['copy-d'] });
});
