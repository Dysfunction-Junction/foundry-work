// TEST ONLY: P-2a fix round 2 (R27) CLI tests. Every archive, word, label and passphrase here is synthetic. Each
// test is named with the review finding it covers, "(P-2a r2 #N)".
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeKeyring, decodeVaultMetadata, ensureCollectionKeys } from 'vault';
import { REGISTER_NAME } from '../dist/commands.js';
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

test('(P-2a r3 #1) Codex history (keyring restore): an interrupted reseal at after-keyring unconfirms the copy across register and replay', async t => {
  const h = await erasureHome(t);
  const keyringPath = join(h.home, 'vault', 'keyring', 'keyring.json');
  const drive = await sealCopy(h, 'copy-a');
  // 1. Save pre-erasure keyring (target key live).
  const liveKeyring = readFileSync(keyringPath);
  // 2. Erase the collection and reseal copy-a so it is confirmed.
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  const sealed = await h.run(['vault', 'seal', drive], {
    ...STDIN, hooks: { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) },
  });
  assert.equal(sealed.code, 0, sealed.stderr);
  let status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 2, ofCopies: 2, stillHolding: [] });
  // 3. Save post-erasure keyring, then restore pre-erasure keyring while keeping the segment chain.
  const erasedKeyring = readFileSync(keyringPath);
  makeWritableTree(join(h.home, 'vault', 'keyring'));
  writeFileSync(keyringPath, liveKeyring);
  // 4. Reseal same drive and stop at after-keyring: drive now holds liveKeyring.
  const interrupted = await h.run(['vault', 'seal', drive], {
    ...STDIN,
    hooks: {
      secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }),
      copyCheckpoint: point => {
        if (point === 'after-keyring') throw Object.assign(new Error('TEST ONLY stop after keyring'), { code: 'EIO' });
      },
    },
  });
  assert.equal(interrupted.code, 2);
  assert.deepEqual(readFileSync(join(drive, 'keyring', 'keyring.json')), liveKeyring);
  // 5. Restore post-erasure working keyring: copy-a must be unconfirmed both from register and on event-only replay.
  makeWritableTree(join(h.home, 'vault', 'keyring'));
  writeFileSync(keyringPath, erasedKeyring);
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 1, ofCopies: 2, stillHolding: ['copy-a'] });
  unlinkSync(join(h.home, REGISTER_NAME));
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 1, ofCopies: 2, stillHolding: ['copy-a'] });
});

test('(P-2a r3 #1) Codex history (full vault restore): interrupted reseal vetoes restored post-erasure receipt until a matching reseal completes', async t => {
  const h = await erasureHome(t);
  t.after(() => makeWritableTree(h.dir));
  const drive = join(h.dir, 'copy-r');
  mkdirSync(drive);
  const ntfsHook = { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) };
  assert.equal((await h.run(['vault', 'copy', 'init', drive, '--label', 'copy-r'], { ...STDIN, hooks: ntfsHook })).code, 0);
  // 1. Stop erasure after step 1, then stop a seal right after closeSegment() (sealAfterPendingRegister) so liveVault
  // holds the sealed withdrawal and K_live with an empty open/ directory; save liveVault.
  const step1 = await h.run(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023], {
    ...STDIN, hooks: { eraseCheckpoint: p => { if (p === 'after-event') throw new Error('TEST ONLY stop step 1'); } },
  });
  assert.equal(step1.code, 2);
  const stoppedPreUnconf = await h.run(['vault', 'seal', drive], {
    ...STDIN,
    hooks: { ...ntfsHook, sealAfterPendingRegister: () => { throw new Error('TEST ONLY stop before unconfirmed'); } },
  });
  assert.equal(stoppedPreUnconf.code, 2);
  const liveVault = join(h.dir, 'live-vault');
  cpSync(join(h.home, 'vault'), liveVault, { recursive: true });
  const liveKeyring = readFileSync(join(liveVault, 'keyring', 'keyring.json'));
  // 2. Finish erasure (step 2 destroys key; open/ stays empty) and seal again at the same segment to confirm copy-r.
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023]);
  assert.equal((await h.run(['vault', 'seal', drive], { ...STDIN, hooks: ntfsHook })).code, 0);
  let status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 2, ofCopies: 2, stillHolding: [] });
  const postVault = join(h.dir, 'post-vault');
  const postIndex = join(h.dir, 'post-index');
  cpSync(join(h.home, 'vault'), postVault, { recursive: true });
  cpSync(join(h.home, 'index'), postIndex, { recursive: true });
  // 3. Restore liveVault while keeping the register, then reseal and stop at after-keyring-rename.
  makeWritableTree(join(h.home, 'vault'));
  rmSync(join(h.home, 'vault'), { recursive: true, force: true });
  cpSync(liveVault, join(h.home, 'vault'), { recursive: true });
  const interrupted = await h.run(['vault', 'seal', drive], {
    ...STDIN,
    hooks: {
      ...ntfsHook,
      copyCheckpoint: p => {
        if (p === 'after-keyring-rename') throw Object.assign(new Error('TEST ONLY stop after keyring rename'), { code: 'EIO' });
      },
    },
  });
  assert.equal(interrupted.code, 2);
  assert.deepEqual(readFileSync(join(drive, 'keyring', 'keyring.json')), liveKeyring);
  // 4. Restore postVault + postIndex while keeping the register (pending_seals + needs_replay: true).
  makeWritableTree(join(h.home, 'vault'));
  rmSync(join(h.home, 'vault'), { recursive: true, force: true });
  cpSync(postVault, join(h.home, 'vault'), { recursive: true });
  makeWritableTree(join(h.home, 'index'));
  rmSync(join(h.home, 'index'), { recursive: true, force: true });
  cpSync(postIndex, join(h.home, 'index'), { recursive: true });
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 1, ofCopies: 2, stillHolding: ['copy-r'] });
  // 5. Complete a fresh reseal from postVault: first stop after receipt event (still needs_replay), then finish.
  const afterReceipt = await h.run(['vault', 'seal', drive], {
    ...STDIN,
    hooks: { ...ntfsHook, sealAfterReceiptEvent: () => { throw new Error('TEST ONLY stop after receipt'); } },
  });
  assert.equal(afterReceipt.code, 2);
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 2, ofCopies: 2, stillHolding: [] });
  assert.equal((await h.run(['vault', 'seal', drive], { ...STDIN, hooks: ntfsHook })).code, 0);
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 2, ofCopies: 2, stillHolding: [] });
});

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

test('(P-2a r3 #2) vault seal refuses a legacy register near 1 MiB before changing the drive or vault', async t => {
  const h = await erasureHome(t);
  const drive = await sealCopy(h, 'copy-cap');
  const regPath = join(h.home, REGISTER_NAME);
  const reg = JSON.parse(readFileSync(regPath, 'utf8'));
  // Strip sha256 to form a valid legacy register, then pad copies within ~60 bytes of 1 MiB.
  delete reg.copies[0].keyring.sha256;
  for (let i = 2; i <= 5000; i++) {
    reg.copies.push({
      copy_id: i.toString(16).padStart(32, '0'), label: `pad-${i}`, created_at: '2026-01-01T00:00:00Z',
      head: { segment: 1, manifest_sha256: 'a'.repeat(64), sealed_at: '2026-01-02T00:00:00Z' }, keyring: null,
    });
    if (i % 100 === 0 && Buffer.byteLength(canonicalJson(reg)) > 1024 * 1024 - 300) break;
  }
  while (Buffer.byteLength(canonicalJson(reg)) > 1024 * 1024) reg.copies.pop();
  for (let idx = reg.copies.length - 1; idx >= Math.max(1, reg.copies.length - 10); idx--) {
    const entry = reg.copies[idx];
    for (let len = entry.label.length + 1; len <= 32; len++) {
      const prevLabel = entry.label;
      entry.label = `p${idx}-${'x'.repeat(len - String(idx).length - 2)}`;
      if (Buffer.byteLength(canonicalJson(reg)) > 1024 * 1024) {
        entry.label = prevLabel;
        break;
      }
    }
  }
  const planted = canonicalJson(reg);
  assert.ok(Buffer.byteLength(planted) <= 1024 * 1024);
  assert.ok(Buffer.byteLength(planted) > 1024 * 1024 - 60);
  writeFileSync(regPath, planted);
  const driveKeyringBefore = readFileSync(join(drive, 'keyring', 'keyring.json'));
  const vaultHeadBefore = readFileSync(join(h.home, 'vault', 'HEAD.json'));
  const sealed = await h.run(['vault', 'seal', drive], {
    ...STDIN, hooks: { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) },
  });
  assert.equal(sealed.code, 2);
  assert.match(sealed.stderr, /\[REGISTER\]/u);
  assert.equal(readFileSync(regPath, 'utf8'), planted);
  assert.deepEqual(readFileSync(join(drive, 'keyring', 'keyring.json')), driveKeyringBefore);
  assert.deepEqual(readFileSync(join(h.home, 'vault', 'HEAD.json')), vaultHeadBefore);
});

test('(P-2a r4 #1) Codex history (pre-registration vault restore): unwitnessed pending seal preserves unconfirmed copy, and label conflict reports copies not counted', async t => {
  const h = await erasureHome(t);
  t.after(() => makeWritableTree(h.dir));
  const ntfsHook = { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) };
  const liveKeyring = readFileSync(join(h.home, 'vault', 'keyring', 'keyring.json'));

  // 1. Erase COLLECTION_2023 and snapshot the erased vault BEFORE registering any copy.
  await h.ok(['collection', 'erase', COLLECTION_2023, '--confirm', COLLECTION_2023, '--json']);
  const preRegVault = join(h.dir, 'pre-reg-vault');
  const preRegIndex = join(h.dir, 'pre-reg-index');
  cpSync(join(h.home, 'vault'), preRegVault, { recursive: true });
  cpSync(join(h.home, 'index'), preRegIndex, { recursive: true });

  // 2. Init & seal copy-p, then snapshot post-registration vault+index.
  const drive = await sealCopy(h, 'copy-p');
  let status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 2, ofCopies: 2, stillHolding: [] });
  const postRegVault = join(h.dir, 'post-reg-vault');
  const postRegIndex = join(h.dir, 'post-reg-index');
  cpSync(join(h.home, 'vault'), postRegVault, { recursive: true });
  cpSync(join(h.home, 'index'), postRegIndex, { recursive: true });

  // 3. Put liveKeyring back on working vault and interrupt a reseal right after publishing it to the drive.
  makeWritableTree(join(h.home, 'vault', 'keyring'));
  writeFileSync(join(h.home, 'vault', 'keyring', 'keyring.json'), liveKeyring);
  const interrupted = await h.run(['vault', 'seal', drive], {
    ...STDIN,
    hooks: {
      ...ntfsHook,
      copyCheckpoint: p => {
        if (p === 'after-keyring-rename') throw Object.assign(new Error('TEST ONLY stop after keyring rename'), { code: 'EIO' });
      },
    },
  });
  assert.equal(interrupted.code, 2);
  assert.deepEqual(readFileSync(join(drive, 'keyring', 'keyring.json')), liveKeyring);

  // 4. Restore pre-registration vault+index while keeping second-copies.json: unwitnessed pending_seals preserves copy-p as unconfirmed.
  makeWritableTree(join(h.home, 'vault'));
  rmSync(join(h.home, 'vault'), { recursive: true, force: true });
  cpSync(preRegVault, join(h.home, 'vault'), { recursive: true });
  makeWritableTree(join(h.home, 'index'));
  rmSync(join(h.home, 'index'), { recursive: true, force: true });
  cpSync(preRegIndex, join(h.home, 'index'), { recursive: true });
  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { onCopies: 1, ofCopies: 2, stillHolding: ['copy-p'] });

  // 5. Label conflict against replayed copy.registered: fail closed as copiesCounted: false and leave register untouched.
  const regPath = join(h.home, REGISTER_NAME);
  const pendingReg = JSON.parse(readFileSync(regPath, 'utf8'));
  const oldId = pendingReg.copies[0].copy_id;
  const fakeId = 'f0'.repeat(16);
  pendingReg.copies[0].copy_id = fakeId;
  pendingReg.pending_seals = { [fakeId]: pendingReg.pending_seals[oldId] };
  const plantedConflict = canonicalJson(pendingReg);

  makeWritableTree(join(h.home, 'vault'));
  rmSync(join(h.home, 'vault'), { recursive: true, force: true });
  cpSync(postRegVault, join(h.home, 'vault'), { recursive: true });
  makeWritableTree(join(h.home, 'index'));
  rmSync(join(h.home, 'index'), { recursive: true, force: true });
  cpSync(postRegIndex, join(h.home, 'index'), { recursive: true });
  writeFileSync(regPath, plantedConflict);

  status = JSON.parse((await h.ok(['erase', 'status', COLLECTION_2023, '--json'])).stdout);
  assert.deepEqual(status.keyDestroyed, { copiesCounted: false, onWorkingKeyring: true });
  assert.equal(readFileSync(regPath, 'utf8'), plantedConflict);
});

test('(P-2a r4 #2) vault seal accepts an exact-fit 1 MiB completed register at keyring version 9 when me/system already exists', async t => {
  const h = await erasureHome(t);
  t.after(() => makeWritableTree(h.dir));
  const id = decodeVaultMetadata(readFileSync(join(h.home, 'vault', 'VAULT.json'))).vault_id;
  const keyringPath = join(h.home, 'vault', 'keyring', 'keyring.json');
  const drive = join(h.dir, 'copy-fit');
  mkdirSync(drive);
  const ntfsHook = { secondCopyProbe: () => ({ type: 'ntfs', method: 'injected' }) };
  assert.equal((await h.run(['vault', 'copy', 'init', drive, '--label', 'copy-fit'], { ...STDIN, hooks: ntfsHook })).code, 0);

  let padKey = 0;
  while (workingVersion(keyringPath, id) < 9) {
    ensureCollectionKeys(keyringPath, id, { passphrase: PASSPHRASE }, 'me', [`me/pad-version/${padKey++}`]);
  }
  assert.equal(workingVersion(keyringPath, id), 9);

  const sealedAt = '2026-01-02T00:00:00Z';
  const segCount = readdirSync(join(h.home, 'vault', 'segments')).length;
  const targetSegment = existsSync(join(h.home, 'vault', 'open')) ? segCount + 1 : segCount;
  const regPath = join(h.home, REGISTER_NAME);
  const reg = JSON.parse(readFileSync(regPath, 'utf8'));
  const completedSize = r => {
    const c = structuredClone(r);
    c.needs_replay = false;
    c.copies[0].head = { manifest_sha256: '0'.repeat(64), sealed_at: sealedAt, segment: targetSegment };
    c.copies[0].keyring = { sha256: '0'.repeat(64), version: 9, written_at: sealedAt };
    return Buffer.byteLength(canonicalJson(c));
  };
  for (let i = 2; i <= 5000; i++) {
    reg.copies.push({
      copy_id: i.toString(16).padStart(32, '0'), label: `pad-${i}`, created_at: '2026-01-01T00:00:00Z',
      head: { segment: 1, manifest_sha256: 'a'.repeat(64), sealed_at: '2026-01-02T00:00:00Z' }, keyring: null,
    });
    if (i % 100 === 0 && completedSize(reg) > 1024 * 1024 - 300) break;
  }
  while (completedSize(reg) > 1024 * 1024) reg.copies.pop();
  for (let idx = reg.copies.length - 1; idx >= Math.max(1, reg.copies.length - 10); idx--) {
    const entry = reg.copies[idx];
    for (let len = entry.label.length + 1; len <= 32; len++) {
      const prevLabel = entry.label;
      entry.label = `p${idx}-${'x'.repeat(len - String(idx).length - 2)}`;
      if (completedSize(reg) > 1024 * 1024) {
        entry.label = prevLabel;
        break;
      }
    }
  }
  assert.equal(completedSize(reg), 1024 * 1024);
  writeFileSync(regPath, canonicalJson(reg));

  const sealed = await h.run(['vault', 'seal', drive], {
    ...STDIN, hooks: { ...ntfsHook, now: sealedAt },
  });
  assert.equal(sealed.code, 0, sealed.stderr);
  assert.equal(statSync(regPath).size, 1024 * 1024);
});
