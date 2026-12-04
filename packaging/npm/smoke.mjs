import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// The generator comes from the checkout (the workspace link), never from the installed tester package.
import { writeMultiPartTakeoutFolder } from 'importers/fixtures';

function resolveTar() {
  const exe = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const fixed = process.platform === 'win32' ? ['C:\\Windows\\System32'] : ['/usr/bin', '/bin', '/usr/local/bin'];
  for (const dir of [...fixed, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)]) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return exe;
}

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Usage: node packaging/npm/smoke.mjs PACKED_TGZ VERIFIED_BINARIES DRY_RUN_PACK_JSON
const [tgzPath, binaryDir, packJson] = process.argv.slice(2);
const tgz = resolve(tgzPath);
const packed = JSON.parse(readFileSync(packJson, 'utf8'))[0];
const expected = readFileSync('packaging/npm/allowlist.txt', 'utf8').trim().split(/\r?\n/);
assert.deepEqual(packed.files.map(f => f.path).sort(byCodeUnits), [...expected].sort(byCodeUnits));
// The real archive holds exactly the allowlisted files. tar gets the bare file name from the archive's folder: GNU
// tar would read a `D:` path prefix as a remote host name.
const listing = spawnSync(resolveTar(), ['-tzf', basename(tgz)], { cwd: dirname(tgz), encoding: 'utf8' });
assert.ifError(listing.error);
assert.equal(listing.status, 0, listing.stderr);
const entries = listing.stdout.split(/\r?\n/).filter(Boolean);
assert(entries.every(entry => entry.startsWith('package/')), 'Every archive entry is under package/');
assert.deepEqual(entries.map(entry => entry.slice('package/'.length)).sort(byCodeUnits), [...expected].sort(byCodeUnits));
const consumer = mkdtempSync(join(tmpdir(), 'foundry-v8-consumer-'));
writeFileSync(join(consumer, 'package.json'), '{"name":"v8-consumer","version":"1.0.0","private":true}');
// An empty npm cache of this run only: nothing can come from an earlier download.
const cache = mkdtempSync(join(tmpdir(), 'foundry-v8-npm-cache-'));
assert.deepEqual(readdirSync(cache), []);
const win = process.platform === 'win32';
function run(program, args, input, env = process.env) {
  const result = spawnSync(program, args, { cwd: consumer, input, env, encoding: 'utf8', timeout: 120000 });
  assert.ifError(result.error);
  return result;
}
function command(program, args, input, env) {
  const result = run(program, args, input, env);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const installArgs = ['install', '--offline', '--no-audit', '--no-fund', '--cache', cache, tgz];
if (process.env.V8_NPM_CLI) {
  command(process.execPath, [process.env.V8_NPM_CLI, ...installArgs]);
} else if (win) {
  command('cmd.exe', ['/d', '/c', 'npm', ...installArgs]);
} else {
  command('npm', installArgs);
}
const bin = win ? 'node_modules\\.bin\\foundry.cmd' : './node_modules/.bin/foundry';
function cliResult(args, input, env) {
  return win ? run('cmd.exe', ['/d', '/c', bin, ...args], input, env) : run(bin, args, input, env);
}
function cli(args, input, env) {
  const result = cliResult(args, input, env);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
assert.match(cli(['--version']), /0\.0\.0-v8\.0/);
const pass = 'V8 synthetic fixture only\n';
cli(['init', '--vault', 'home', '--passphrase-stdin'], pass);
await writeMultiPartTakeoutFolder(join(consumer, 'takeout'), { contactsCount: 5, calendarEvents: 4, mailMessages: 6 });
assert(JSON.parse(cli(['import', 'takeout', '--vault', 'home', '--passphrase-stdin', '--json'], pass)).itemsAdded > 0);
assert(JSON.parse(cli(['search', 'Synthetic', '--vault', 'home', '--passphrase-stdin', '--json'], pass)).results.length > 0);
cli(['vault', 'verify', '--vault', 'home']);
const installed = join(consumer, 'node_modules/foundry-v8-testers');
const requireInstalled = createRequire(join(installed, 'package.json'));
assert(!existsSync(join(installed, 'node_modules/importers/dist/fixtures')), 'The tester package must not ship fixture generators');
assert.deepEqual(JSON.parse(readFileSync(join(installed, 'node_modules/importers/package.json'), 'utf8')).exports, { '.': './dist/index.js' });
const binaryName = process.platform + '-x64.node';
const binary = join(installed, 'node_modules/better-sqlite3-multiple-ciphers/prebuilds', binaryName);
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const attested = digest(join(binaryDir, binaryName));
assert.equal(digest(binary), attested);
// The installed `foundry` command, worker thread included, loads exactly the attested binary. A preload from the
// checkout (never from the package) records every native module load of every thread.
const trace = join(mkdtempSync(join(tmpdir(), 'foundry-v8-trace-')), 'dlopen.jsonl');
const traceEnv = {
  ...process.env,
  FOUNDRY_V8_DLOPEN_LOG: trace,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(resolve('packaging/npm/dlopen-trace.mjs')).href]
    .filter(Boolean).join(' '),
};
assert(JSON.parse(cli(['search', 'Synthetic', '--vault', 'home', '--passphrase-stdin', '--json'], pass, traceEnv)).results.length > 0);
const records = readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
assert(records.some(record => record.preload && record.threadId === 0), 'The preload ran in the main thread');
assert(records.some(record => record.preload && record.threadId !== 0), 'The preload ran in the worker thread');
const loads = records.filter(record => record.filename !== undefined);
assert(loads.some(record => record.threadId !== 0), 'The worker thread loaded a native module');
// Node passes Windows paths in their \\?\ namespaced form; Windows file names compare without case.
const plainPath = path => (win && path.startsWith('\\\\?\\') ? path.slice(4) : path);
const samePath = path => (win ? realpathSync(path).toLowerCase() : realpathSync(path));
assert.deepEqual([...new Set(loads.map(record => samePath(plainPath(record.filename))))], [samePath(binary)]);
for (const record of loads) assert.equal(digest(plainPath(record.filename)), attested);
renameSync(binary, binary + '.missing');
try {
  const missing = spawnSync(process.execPath, ['-e', "new (require('better-sqlite3-multiple-ciphers'))(':memory:')"], { cwd: installed });
  assert.notEqual(missing.status, 0);
  assert.match(String(missing.stderr), /binding|prebuild|MODULE_NOT_FOUND/i);
  // The installed command without its binary: the fixed ADDON line and exit 2, no stack trace, no results.
  const searchWithout = cliResult(['search', 'Synthetic', '--vault', 'home', '--passphrase-stdin', '--json'], pass);
  assert.equal(searchWithout.status, 2, searchWithout.stderr);
  assert.equal(searchWithout.stderr, 'foundry: the encrypted index engine could not be loaded [ADDON]\n');
  assert.equal(searchWithout.stdout, '');
} finally {
  renameSync(binary + '.missing', binary);
}
const Database = requireInstalled('better-sqlite3-multiple-ciphers');
const indexDir = join(consumer, 'home', 'index');
const generations = readdirSync(indexDir).filter(file => /^generation-.*\.sqlite$/.test(file));
assert(generations.length > 0, 'Expected an encrypted index after import');
for (const file of generations) {
  const unkeyed = new Database(join(indexDir, file), { readonly: true });
  try {
    assert.throws(() => unkeyed.prepare('SELECT count(*) FROM sqlite_master').get(), { code: 'SQLITE_NOTADB' });
  } finally {
    unkeyed.close();
  }
}
const db = new Database(':memory:');
db.exec('CREATE VIRTUAL TABLE ft USING fts5(text); CREATE VIRTUAL TABLE rt USING rtree(id, lo, hi)');
assert(Object.keys(requireInstalled.cache).some(path => path.endsWith(binaryName) && digest(path) === digest(binary)));
db.close();
console.log(JSON.stringify({ node: process.version, abi: process.versions.modules, platform: process.platform,
  arch: process.arch, glibc: process.report.getReport().header.glibcVersionRuntime, files: entries.length,
  sha256: attested, workerLoads: loads.filter(record => record.threadId !== 0).length }));
