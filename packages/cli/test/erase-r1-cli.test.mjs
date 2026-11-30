// TEST ONLY: P-2a fix round 1 (R26) CLI tests. Imported from `profiles-cli.test.mjs` (the package test script lists its
// files explicitly). Every archive, word and label here is synthetic. Each test is named with the review finding it
// covers, "(P-2a r1 #N)".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syntheticEmail } from 'importers';
import { COLLECTION_2023, erasureHome, mailArchive } from './erase-cli.test.mjs';
import { PASSPHRASE } from './helpers.mjs';

const STDIN = { stdin: `${PASSPHRASE}\n` };
const CUSTOM = 'partner/custom-zqvlabel';
const crashAt = wanted => ({ ...STDIN, hooks: { eraseCheckpoint: at => { if (at === wanted) throw new Error(`TEST ONLY crash at ${at}`); } } });

const Y2022 = { mbox: 'Wed Jun 01 09:00:00 +0000 2022', rfc: 'Wed, 01 Jun 2022 09:00:00 +0000' };

function customMessage() {
  return [
    `From 3001@xxx ${Y2022.mbox}`, `From: <${syntheticEmail('sender-p2a-r1')}>`, `To: <${syntheticEmail('recipient-p2a-r1')}>`,
    `Date: ${Y2022.rfc}`, 'Subject: Custom', 'Content-Type: text/plain; charset="utf-8"', '', 'Custom text plimvortag.', '',
  ].join('\r\n');
}

async function listed(h) {
  const result = await h.run(['collection', 'list', '--reveal', '--json']);
  assert.equal(result.code, 0, result.stderr);
  return { json: JSON.parse(result.stdout).collections, raw: result.stdout };
}

test('(P-2a r1 #1) collection list --reveal shows no name, count or policy of a withdrawn collection or of any collection of a withdrawn profile; prompt-policy writes are ERASED', async t => {
  const h = await erasureHome(t);
  const archive = await mailArchive(h.dir, 'custom.zip', [customMessage()]);
  await h.ok(['import', archive, '--profile', 'partner', '--collection', CUSTOM]);
  await h.ok(['collection', 'prompt-policy', CUSTOM, '--child-prompts', 'on']);
  const before = await listed(h);
  assert.ok(before.json.some(c => c.collection === CUSTOM), 'listed before the erasure');
  // Step 1 only.
  const crashed = await h.run(['collection', 'erase', CUSTOM, '--confirm', CUSTOM], crashAt('after-event'));
  assert.equal(crashed.code, 2);
  let after = await listed(h);
  assert.equal(after.raw.includes(CUSTOM), false, 'no name after step 1');
  assert.equal(after.json.length, before.json.length - 1, 'no row (count or policy) for it either');
  const policy = await h.run(['collection', 'prompt-policy', CUSTOM, '--child-prompts', 'off']);
  assert.equal(policy.code, 2);
  assert.match(policy.stderr, /\[ERASED\]\n$/u);
  // All steps done: still nothing.
  await h.ok(['collection', 'erase', CUSTOM, '--confirm', CUSTOM]);
  after = await listed(h);
  assert.equal(after.raw.includes(CUSTOM), false, 'no name after step 2 (the binding event survives under me/system)');
  // A profile erase stopped after step 1, then finished: no collection of the profile is listed at any point.
  const profileCrash = await h.run(['profile', 'erase', 'partner', '--confirm', 'partner'], crashAt('after-event'));
  assert.equal(profileCrash.code, 2);
  after = await listed(h);
  assert.equal(after.json.some(c => c.collection.startsWith('partner/') || c.profile === 'partner'), false, 'step 1 only');
  const other = await h.run(['collection', 'prompt-policy', COLLECTION_2023, '--child-prompts', 'on']);
  assert.equal(other.code, 2, 'a collection of a withdrawn profile is ERASED too');
  assert.match(other.stderr, /\[ERASED\]\n$/u);
  await h.ok(['profile', 'erase', 'partner', '--confirm', 'partner']);
  after = await listed(h);
  assert.equal(after.json.some(c => c.collection.startsWith('partner/') || c.profile === 'partner'), false, 'all steps done');
  assert.ok(after.json.some(c => c.collection.startsWith('me/')), 'the owner collections stay');
});
