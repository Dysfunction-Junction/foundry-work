// TEST ONLY: P-2a fix round 1 (R26) index tests. Imported from `projection.test.mjs` (the package test script lists
// its files explicitly). Synthetic data only. Each test is named with the review finding it covers, "(P-2a r1 #N)".
import assert from 'node:assert/strict';
import { existsSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openSqlDriver, readIndexGeneration, rebuildIndex, updateIndex } from '../dist/index.js';
import { ids, note, syntheticVault, systemEvent } from './fixture.mjs';

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'foundry-p2a-r1-index-'));
  const vault = syntheticVault(join(temp.path, 'vault'));
  t.after(() => {
    vault.writable();
    temp.remove();
  });
  const options = { directory: join(temp.path, 'index'), vaultDirectory: vault.directory, credential: vault.credential };
  return { vault, options, temp };
}

export function catalog(options) {
  const db = new DatabaseSync(join(options.directory, 'generations.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT * FROM catalog').get(); } finally { db.close(); }
}

const generationFiles = (options, id) => ['', '-journal', '-wal', '-shm']
  .map(suffix => join(options.directory, `generation-${id}.sqlite${suffix}`)).filter(path => existsSync(path));

test('(P-2a r1 #9) a stale staged generation: its files are deleted and synced before its catalog entry is cleared', t => {
  const { vault, options } = fixture(t);
  vault.write(writer => note(writer, 'first', 'TEST ONLY stale staged needle'));
  assert.throws(() => rebuildIndex({ ...options, projection: {
    checkpoint() { throw new Error('TEST ONLY interrupted rebuild'); },
  } }), /TEST ONLY interrupted rebuild/u);
  const stale = catalog(options).staged;
  assert.ok(stale);
  assert.ok(generationFiles(options, stale).length > 0, 'the staged generation has files');
  // The vault moves on, so the staged generation is stale (its replay stamp no longer matches).
  vault.write(writer => note(writer, 'second', 'TEST ONLY stale staged second'));
  const order = [];
  assert.throws(() => rebuildIndex({ ...options, staleCheckpoint: point => {
    order.push(point);
    // A kill right after the catalog entry is cleared: nothing of the generation may be left behind.
    if (point === 'pointer-cleared') throw new Error('TEST ONLY kill after the catalog entry is cleared');
  } }), /TEST ONLY kill after the catalog entry is cleared/u);
  assert.deepEqual(order, ['files-removed', 'pointer-cleared']);
  assert.equal(catalog(options).staged, null);
  assert.deepEqual(generationFiles(options, stale), [], 'no file of the stale generation is stranded');
  const done = rebuildIndex(options);
  assert.equal(done.lastEventSeq, 2, 'a later rebuild completes from scratch');
});

const itemKey = n => n.toString(16).padStart(64, '0');

function activeItemKeys(vault, options) {
  const id = catalog(options).active;
  const ring = vault.unlock();
  const db = openSqlDriver(join(options.directory, `generation-${id}.sqlite`), { key: ring.keys.get(id) });
  try {
    return db.prepare('SELECT item_key FROM item_keys ORDER BY item_key').all().map(row => row.item_key);
  } finally {
    db.close();
    ring.masterKey.fill(0);
    for (const key of ring.keys.values()) key.fill(0);
  }
}

test('(P-2a r1 #6) each published generation records the key IDs destroyed when its build started; no record reads as null', t => {
  const { vault, options } = fixture(t);
  vault.write(writer => note(writer, 'one', 'TEST ONLY evidence one'));
  rebuildIndex(options);
  const first = readIndexGeneration(options.directory, vault.vaultId);
  assert.deepEqual(first.destroyedKeys, [], 'nothing was destroyed when the first generation was built');
  vault.destroyCollection();
  // An incremental update keeps the generation and its record: the record says what the build saw, never more.
  updateIndex(options);
  const updated = readIndexGeneration(options.directory, vault.vaultId);
  if (updated.active === first.active) assert.deepEqual(updated.destroyedKeys, []);
  rebuildIndex(options);
  const second = readIndexGeneration(options.directory, vault.vaultId);
  assert.notEqual(second.active, first.active);
  assert.deepEqual(second.destroyedKeys, [ids.erase]);
  // The record of a retired generation is deleted with it.
  const db = new DatabaseSync(join(options.directory, 'generations.sqlite'));
  try {
    assert.deepEqual(db.prepare('SELECT generation FROM generation_evidence').all().map(row => row.generation), [second.active]);
    // A catalog written before the record existed (no table) has no evidence: null, never "every key".
    db.exec('DROP TABLE generation_evidence');
  } finally {
    db.close();
  }
  assert.equal(readIndexGeneration(options.directory, vault.vaultId).destroyedKeys, null);
});

test('(P-2a r1 #6) a key.destroyed target keeps no importer item key in a generation built while its key is live', t => {
  const { vault, options } = fixture(t);
  vault.write(writer => {
    note(writer, 'kept', 'TEST ONLY kept item', { body: { item_key: itemKey(1) } });
    note(writer, 'erased', 'TEST ONLY erased item', { keyId: ids.erase, collection: 'test-erased', body: { item_key: itemKey(2) } });
  });
  rebuildIndex(options);
  assert.deepEqual(activeItemKeys(vault, options), [itemKey(1), itemKey(2)]);
  // Step 1 of an erasure: the event exists, the key is still active (a stop before step 2).
  vault.write(writer => writer.appendBatch([systemEvent('key.destroyed', { collection: 'test-erased', key_id: ids.erase })]));
  rebuildIndex(options);
  assert.deepEqual(activeItemKeys(vault, options), [itemKey(1)], 'the erased target left no fingerprint');
  // The incremental path gives the same rows as a rebuild.
  vault.write(writer => note(writer, 'late', 'TEST ONLY late erased item', { keyId: ids.erase, collection: 'test-erased',
    body: { item_key: itemKey(3) } }));
  updateIndex(options);
  assert.deepEqual(activeItemKeys(vault, options), [itemKey(1)]);
});
