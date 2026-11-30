// TEST ONLY: P-2a fix round 1 (R26) index tests. Imported from `projection.test.mjs` (the package test script lists
// its files explicitly). Synthetic data only. Each test is named with the review finding it covers, "(P-2a r1 #N)".
import assert from 'node:assert/strict';
import { existsSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { rebuildIndex } from '../dist/index.js';
import { note, syntheticVault } from './fixture.mjs';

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
