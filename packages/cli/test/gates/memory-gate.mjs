// TEST ONLY: V-7 memory gate (OS exit-time peak RSS for every `foundry` command, passphrase & recovery key, 95% ceiling rule).
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { syntheticEmail, writeMultiPartTakeoutFolder, writeZipArchive } from 'importers/fixtures';
import { cleanupDir, measureCliPeakRss } from './peak-rss.mjs';

assert.equal(process.versions.node, '24.22.3', `Expected pinned Node 24.22.3, got ${process.versions.node}`);

const HEADROOM_FACTOR = 0.95;
const negArg = process.argv.find(a => a.startsWith('--negative-control-ceiling-mib='));
const NEG_CEILING = negArg ? Number(negArg.split('=')[1]) : undefined;
if (negArg !== undefined) {
  assert.ok(Number.isFinite(NEG_CEILING) && NEG_CEILING > 0 && NEG_CEILING < 128,
    `--negative-control-ceiling-mib must be a finite number in (0, 128), got ${negArg}`);
}
const SMOKE = process.argv.includes('--smoke');

const PASSPHRASE = 'TEST ONLY memory gate passphrase';
const NEW_PASSPHRASE = 'TEST ONLY memory gate replacement passphrase';

// Architecture section 9 + A-39:
// init, reset-passphrase and every passphrase-KDF command (including passphrase search): 256 MiB;
// import / index rebuild: 256 MiB; search (recovery key): 192 MiB; vault verify: 128 MiB.
const CEILINGS_MIB = {
  'init:passphrase': 256,
  'import:passphrase': 256,
  'import:recovery': 256,
  'search:passphrase': 256,
  'search:recovery': 192,
  'index-rebuild:passphrase': 256,
  'index-rebuild:recovery': 256,
  'vault-verify:none': 128,
  'vault-reset-passphrase:recovery+passphrase': 256,
  // P-2a (A-48): an erasure ends with a full index rebuild, so it has the rebuild's ceiling.
  'profile-erase:recovery': 256,
  // P-2b (A-49): a redaction ends with a full index rebuild, so it has the rebuild's ceiling too.
  'redact:recovery': 256,
  // R31-7: a 256-target batch whose targets all have identical bytes (one tombstone, counted once).
  'redact-shared-256:recovery': 256,
};

function checkMeasurement(command, credential, measured) {
  const key = `${command}:${credential}`;
  const baseCeilingMiB = CEILINGS_MIB[key];
  assert.ok(Number.isFinite(baseCeilingMiB) && baseCeilingMiB > 0, `unknown ceiling for ${key}`);
  const ceilingMiB = NEG_CEILING !== undefined ? Math.min(baseCeilingMiB, NEG_CEILING) : baseCeilingMiB;
  const limit95KiB = Math.floor(ceilingMiB * 1024 * HEADROOM_FACTOR);
  const peakMiB = Number((measured.externalPeakKiB / 1024).toFixed(2));
  const headroom95MiB = Number((ceilingMiB * HEADROOM_FACTOR).toFixed(2));
  const overBudget = measured.externalPeakKiB > limit95KiB;
  const record = {
    gate: 'cli-memory',
    os: process.platform,
    command,
    credential,
    externalPeakKiB: measured.externalPeakKiB,
    peakMiB,
    ceilingMiB,
    headroom95MiB,
    wallMs: measured.wallMs,
    overBudget,
  };
  console.log(JSON.stringify(record));
  return record;
}

const root = mkdtempSync(join(tmpdir(), 'foundry-v7-memory-gate-'));
try {
  const archiveDir = join(root, 'takeout');
  await writeMultiPartTakeoutFolder(archiveDir, {
    contactsCount: SMOKE ? 5 : 40,
    calendarEvents: SMOKE ? 4 : 30,
    mailMessages: SMOKE ? 6 : 60,
  });

  const homePass = join(root, 'home-pass');
  const homeRec = join(root, 'home-rec');

  // 1. init (passphrase)
  const initRes = measureCliPeakRss(['init', '--vault', homePass, '--passphrase-stdin'], { stdin: PASSPHRASE + '\n' });
  assert.equal(initRes.status, 0, `init failed: ${initRes.stderr}`);
  const recoveryMatch = /^\s{4}(\S+)$/mu.exec(initRes.stdout);
  assert.ok(recoveryMatch, 'init did not print recovery key');
  const recoveryKey = recoveryMatch[1];

  // Clone the freshly initialized vault so both passphrase and recovery import paths start identically.
  cpSync(homePass, homeRec, { recursive: true });

  const results = [];
  results.push(checkMeasurement('init', 'passphrase', initRes));

  // 2. import (passphrase, then recovery)
  const impPass = measureCliPeakRss(['import', archiveDir, '--vault', homePass, '--passphrase-stdin', '--json'], {
    stdin: PASSPHRASE + '\n',
  });
  assert.equal(impPass.status, 0, `import (passphrase) failed: ${impPass.stderr}`);
  assert.ok(JSON.parse(impPass.stdout).itemsAdded > 0);
  results.push(checkMeasurement('import', 'passphrase', impPass));

  const impRec = measureCliPeakRss(['import', archiveDir, '--vault', homeRec, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(impRec.status, 0, `import (recovery) failed: ${impRec.stderr}`);
  assert.ok(JSON.parse(impRec.stdout).itemsAdded > 0);
  results.push(checkMeasurement('import', 'recovery', impRec));

  // 3. search (passphrase, then recovery)
  const searchPass = measureCliPeakRss(['search', 'Synthetic', '--vault', homePass, '--passphrase-stdin', '--json'], {
    stdin: PASSPHRASE + '\n',
  });
  assert.equal(searchPass.status, 0, `search (passphrase) failed: ${searchPass.stderr}`);
  assert.ok(JSON.parse(searchPass.stdout).results.length > 0);
  results.push(checkMeasurement('search', 'passphrase', searchPass));

  const searchRec = measureCliPeakRss(['search', 'Synthetic', '--vault', homeRec, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(searchRec.status, 0, `search (recovery) failed: ${searchRec.stderr}`);
  assert.ok(JSON.parse(searchRec.stdout).results.length > 0);
  results.push(checkMeasurement('search', 'recovery', searchRec));

  // 4. index rebuild (passphrase, then recovery)
  const rebuildPass = measureCliPeakRss(['index', 'rebuild', '--vault', homePass, '--passphrase-stdin'], {
    stdin: PASSPHRASE + '\n',
  });
  assert.equal(rebuildPass.status, 0, `index rebuild (passphrase) failed: ${rebuildPass.stderr}`);
  results.push(checkMeasurement('index-rebuild', 'passphrase', rebuildPass));

  const rebuildRec = measureCliPeakRss(['index', 'rebuild', '--vault', homeRec, '--recovery-key-stdin'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(rebuildRec.status, 0, `index rebuild (recovery) failed: ${rebuildRec.stderr}`);
  results.push(checkMeasurement('index-rebuild', 'recovery', rebuildRec));

  // 4b. profile erase (recovery key): a partner profile with its own import, then erased (P-2a, A-48).
  const partnerDir = join(root, 'takeout-partner');
  await writeMultiPartTakeoutFolder(partnerDir, {
    contactsCount: SMOKE ? 3 : 20,
    calendarEvents: SMOKE ? 2 : 15,
    mailMessages: SMOKE ? 4 : 30,
  });
  for (const argv of [
    ['profile', 'add', 'partner'],
    ['consent', 'record', 'partner', '--basis', 'exported-by-them'],
    ['import', partnerDir, '--profile', 'partner'],
  ]) {
    const setup = measureCliPeakRss([...argv, '--vault', homeRec, '--recovery-key-stdin'], { stdin: recoveryKey + '\n' });
    assert.equal(setup.status, 0, `${argv.slice(0, 2).join(' ')} failed: ${setup.stderr}`);
  }
  const eraseRes = measureCliPeakRss(
    ['profile', 'erase', 'partner', '--confirm', 'partner', '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(eraseRes.status, 0, `profile erase failed: ${eraseRes.stderr}`);
  assert.equal(JSON.parse(eraseRes.stdout).removedFromIndex, true);
  results.push(checkMeasurement('profile-erase', 'recovery', eraseRes));

  // 4c. redact (recovery key): one item of the owner's import, picked by its event sequence number (P-2b, A-49).
  const pick = measureCliPeakRss(['search', 'Synthetic', '--limit', '1', '--vault', homeRec, '--recovery-key-stdin', '--json'], {
    stdin: recoveryKey + '\n',
  });
  assert.equal(pick.status, 0, `search for a redaction target failed: ${pick.stderr}`);
  const target = String(JSON.parse(pick.stdout).results[0].eventSeq);
  const redactRes = measureCliPeakRss(
    ['redact', target, '--confirm', target, '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(redactRes.status, 0, `redact failed: ${redactRes.stderr}`);
  assert.equal(JSON.parse(redactRes.stdout).redactions[0].removedFromIndex, true);
  results.push(checkMeasurement('redact', 'recovery', redactRes));

  // 4d. redact (recovery key), R31-7: the largest batch (256 targets) of items that all have identical bytes.
  const sharedMessage = [
    'From 7001@xxx Tue Apr 11 14:30:00 +0000 2023',
    `From: <${syntheticEmail('sender-memory-shared')}>`,
    `To: <${syntheticEmail('recipient-memory-shared')}>`,
    'Date: Tue, 11 Apr 2023 14:30:00 +0000',
    'Subject: TEST ONLY shared',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'TEST ONLY shared text quellivarn.',
    '',
  ].join('\r\n');
  const sharedArchive = join(root, 'shared.zip');
  await writeZipArchive(sharedArchive, [{
    path: 'Takeout/Mail/Shared.mbox', data: Buffer.from(sharedMessage.repeat(256), 'utf8'), compression: 'deflate',
  }]);
  const sharedImport = measureCliPeakRss(
    ['import', sharedArchive, '--collection', 'me/test-only-shared', '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(sharedImport.status, 0, `shared import failed: ${sharedImport.stderr}`);
  const sharedHits = measureCliPeakRss(
    ['search', 'quellivarn', '--limit', '500', '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(sharedHits.status, 0, `shared search failed: ${sharedHits.stderr}`);
  const sharedSeqs = JSON.parse(sharedHits.stdout).results.map(hit => hit.eventSeq).sort((a, b) => a - b);
  assert.equal(sharedSeqs.length, 256);
  const sharedRes = measureCliPeakRss(
    ['redact', ...sharedSeqs.map(String), '--confirm', sharedSeqs.join(','), '--vault', homeRec, '--recovery-key-stdin', '--json'],
    { stdin: recoveryKey + '\n' },
  );
  assert.equal(sharedRes.status, 0, `shared redact failed: ${sharedRes.stderr}`);
  assert.equal(JSON.parse(sharedRes.stdout).itemsHiddenTotal, 256);
  results.push(checkMeasurement('redact-shared-256', 'recovery', sharedRes));

  // 5. vault verify (no key)
  const verifyRes = measureCliPeakRss(['vault', 'verify', '--vault', homePass, '--json']);
  assert.equal(verifyRes.status, 0, `vault verify failed: ${verifyRes.stderr}`);
  assert.equal(JSON.parse(verifyRes.stdout).ok, true);
  results.push(checkMeasurement('vault-verify', 'none', verifyRes));

  // 6. vault reset-passphrase (recovery + new passphrase)
  const resetRes = measureCliPeakRss(
    ['vault', 'reset-passphrase', '--vault', homePass, '--recovery-key-stdin', '--passphrase-stdin'],
    { stdin: `${recoveryKey}\n${NEW_PASSPHRASE}\n` },
  );
  assert.equal(resetRes.status, 0, `vault reset-passphrase failed: ${resetRes.stderr}`);
  results.push(checkMeasurement('vault-reset-passphrase', 'recovery+passphrase', resetRes));

  const failed = results.filter(r => r.overBudget);
  assert.equal(
    failed.length,
    0,
    `CLI memory gate failed (95% headroom rule): ${failed.map(r => `${r.command}:${r.credential} ${r.peakMiB} MiB > ${r.headroom95MiB} MiB`).join(', ')}`,
  );
} finally {
  cleanupDir(root);
}
