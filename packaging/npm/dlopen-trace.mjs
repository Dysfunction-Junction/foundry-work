// TEST ONLY preload for smoke.mjs (in the checkout, never in the tester package). Loaded with
// NODE_OPTIONS=--import=<this file>, it runs in the main thread and in every worker thread, and appends one JSON line
// per native module load ({ threadId, filename }) to the file named by FOUNDRY_V8_DLOPEN_LOG.
import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { threadId } from 'node:worker_threads';

const log = process.env.FOUNDRY_V8_DLOPEN_LOG;
if (log) {
  appendFileSync(log, JSON.stringify({ threadId, preload: true }) + '\n');
  const dlopen = process.dlopen;
  process.dlopen = function tracedDlopen(module, filename, ...rest) {
    appendFileSync(log, JSON.stringify({ threadId, filename: String(filename) }) + '\n');
    return dlopen.call(this, module, filename, ...rest);
  };
}
