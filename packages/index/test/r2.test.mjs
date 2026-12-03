// TEST ONLY: P-2a fix round 2 (R27) index tests. Imported from `projection.test.mjs` (the package test script lists
// its files explicitly). Synthetic data only. Each test is named with the review finding it covers, "(P-2a r2 #N)".
import assert from 'node:assert/strict';
import { existsSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readIndexGeneration, rebuildIndex, rebuildIndexUnlessCurrent, updateIndex } from '../dist/index.js';
import { note, syntheticVault } from './fixture.mjs';

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'foundry-p2a-r2-index-'));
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

function evidenceRows(options) {
  const db = new DatabaseSync(join(options.directory, 'generations.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT generation FROM generation_evidence').all().map(row => row.generation);
  } finally { db.close(); }
}

test('(P-2a r2 #4) a retry after a stop between publication and retirement finishes retirement without a second build', t => {
  const { vault, options } = fixture(t);
  vault.write(writer => note(writer, 'one', 'TEST ONLY r2-4 needle'));
  // Build a first generation.
  rebuildIndex(options);
  const first = catalog(options).active;
  // Force a new generation, but stop after publication and before retirement.
  assert.throws(() => rebuildIndexUnlessCurrent({ ...options,
    afterPublish() { throw new Error('TEST ONLY stop after publication'); },
  }, () => false), /TEST ONLY stop after publication/u);
  const mid = catalog(options);
  assert.equal(mid.retiring, first, 'the old generation is pending retirement');
  assert.notEqual(mid.active, first, 'a new generation was published');
  const published = mid.active;
  // The retry's done-check sees the published generation as current once retirement finishes.
  let calls = 0;
  const done = rebuildIndexUnlessCurrent(options, gen => {
    calls++;
    return gen.active === published && gen.retiring === null;
  });
  assert.equal(done, false, 'no second build');
  assert.equal(calls, 1, 'done-check ran once');
  const after = catalog(options);
  assert.equal(after.active, published, 'the same generation stays active');
  assert.equal(after.retiring, null, 'retirement finished');
});

test('(P-2a r2 #5) a stale staged generation has its evidence row removed by the next update', t => {
  const { vault, options } = fixture(t);
  vault.write(writer => note(writer, 'one', 'TEST ONLY r2-5 needle'));
  // Interrupt a rebuild after staging, leaving the staged generation and a catalog entry behind.
  assert.throws(() => rebuildIndex({ ...options, projection: {
    checkpoint() { throw new Error('TEST ONLY stop while staging'); },
  } }), /TEST ONLY stop while staging/u);
  const staged = catalog(options).staged;
  assert.ok(staged, 'a staged generation remains');
  // Simulate a catalog left by a stop between the evidence insert and publication (the old separate statements).
  const db = new DatabaseSync(join(options.directory, 'generations.sqlite'));
  try {
    db.prepare('INSERT OR REPLACE INTO generation_evidence VALUES (?, ?)').run(staged, JSON.stringify([]));
  } finally { db.close(); }
  assert.ok(evidenceRows(options).includes(staged), 'the stale generation has an evidence row');
  // Append to the vault so the staged generation becomes stale.
  vault.write(writer => note(writer, 'two', 'TEST ONLY r2-5 second needle'));
  // The next update discards the stale stage and clears its catalog entry.
  updateIndex(options);
  assert.equal(catalog(options).staged, null, 'the staged pointer is cleared');
  assert.equal(evidenceRows(options).includes(staged), false, 'no evidence row remains for the deleted generation');
  assert.ok(!existsSync(join(options.directory, `generation-${staged}.sqlite`)), 'the stale generation file is gone');
});

test('(P-2a r3) a failed catalog publication rolls back the generation evidence insert in the same transaction', t => {
  const { vault, options } = fixture(t);
  vault.write(writer => note(writer, 'one', 'TEST ONLY r3 evidence rollback'));
  rebuildIndex(options);
  const first = catalog(options).active;
  assert.ok(evidenceRows(options).includes(first), 'initial generation has an evidence row');

  // Abort UPDATE catalog only when active changes (staging updates staged, not active).
  // R29-3: branch on evidence presence so a regression moving the insert after publication fails distinctly.
  const db = new DatabaseSync(join(options.directory, 'generations.sqlite'));
  try {
    db.exec(`
      CREATE TRIGGER fail_catalog_publish
      BEFORE UPDATE ON catalog
      WHEN NEW.active IS NOT OLD.active
      BEGIN
        SELECT CASE
          WHEN EXISTS (SELECT 1 FROM generation_evidence WHERE generation = NEW.active)
          THEN RAISE(ABORT, 'TEST ONLY abort catalog publication after evidence insert')
          ELSE RAISE(ABORT, 'TEST ONLY evidence missing before catalog publication')
        END;
      END;
    `);
  } finally {
    db.close();
  }

  vault.write(writer => note(writer, 'two', 'TEST ONLY r3 second note'));
  assert.throws(() => rebuildIndex(options), /TEST ONLY abort catalog publication after evidence insert/u);

  const after = catalog(options);
  assert.equal(after.active, first, 'active generation is unchanged');
  assert.ok(after.staged && after.staged !== first, 'staged generation pointer remains');
  assert.deepEqual(evidenceRows(options), [first],
    'evidence insert for the staged generation rolled back with the aborted catalog update');
});
