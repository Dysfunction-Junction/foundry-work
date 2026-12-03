// Fail when a built native addon holds an absolute build path (a CI workspace, a home folder or a drive letter).
// Usage: node packaging/npm/scan-paths.mjs FILE...
// The bytes are read as Latin-1 (8-bit strings) and as UTF-16LE at both byte alignments (wide strings).
import { readFileSync } from 'node:fs';

// Windows accepts both separators and either drive-letter case, so the strict runner prefix matches all spellings.
const PATTERNS = [/[A-Za-z]:[\\/]/g, /\/home\//g, /\/runner\//g, /[Dd]:[\\/]a[\\/]/g, /\/__w\//g];
// Three bytes such as `A:\` also occur by chance in machine code. A drive-letter match counts as a path when at
// least 8 printable characters follow it; shorter matches are listed as ignored, so a reviewer can see them.
const DRIVE = /[A-Za-z]:[\\/]/.source;
const PATH_TAIL = /^[\x20-\x7e]{8}/;
const printable = text => text.replace(/[^\x20-\x7e]/g, '.');
let found = 0;
for (const file of process.argv.slice(2)) {
  const bytes = readFileSync(file);
  const views = [
    { encoding: 'latin1', start: 0, width: 1, text: bytes.toString('latin1') },
    { encoding: 'utf16le', start: 0, width: 2, text: bytes.subarray(0, bytes.length & ~1).toString('utf16le') },
    { encoding: 'utf16le', start: 1, width: 2, text: bytes.subarray(1, 1 + ((bytes.length - 1) & ~1)).toString('utf16le') },
  ];
  let fileFound = 0;
  for (const { encoding, start, width, text } of views) {
    for (const pattern of PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        const offset = start + match.index * width;
        const context = printable(text.slice(match.index, match.index + 96));
        const where = `${file}: offset ${offset} (0x${offset.toString(16)}, ${encoding}) matches ${pattern.source}`;
        if (pattern.source === DRIVE && !PATH_TAIL.test(text.slice(match.index + 3))) {
          console.log(`${where}: ignored, not followed by path text: ${context.slice(0, 16)}`);
          continue;
        }
        fileFound++;
        console.error(`${where}: ${context}`);
      }
    }
  }
  found += fileFound;
  if (fileFound === 0) console.log(`${file}: no absolute build paths (${bytes.length} bytes)`);
}
if (found > 0) {
  console.error(`Found ${found} absolute path match(es)`);
  process.exit(1);
}
