// Validates the typedstream decoder against ground truth: for messages that have
// BOTH a `text` column and an `attributedBody`, decoding the blob must reproduce
// the `text` value. Reports match-rate and shows mismatches for inspection.
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { parseAttributedBody } from '../src/lib/typedstream.js';

const dbPath = process.argv[2] || path.join(os.homedir(), 'Library/Messages/chat.db');
const LIMIT = Number(process.argv[3] || 20000);

const db = new DatabaseSync(dbPath, { readOnly: true });

// Normalize for comparison: Messages stores attachment placeholders as U+FFFC in
// both `text` and `attributedBody`; trailing whitespace can differ harmlessly.
function norm(s) {
  return (s ?? '')
    .replace(/￼/g, '')
    .replace(/�/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const rows = db
  .prepare(
    `SELECT ROWID as rowid, text, attributedBody
     FROM message
     WHERE text IS NOT NULL AND text != '' AND attributedBody IS NOT NULL
     ORDER BY ROWID DESC LIMIT ?`
  )
  .all(LIMIT);

let ok = 0;
let mismatch = 0;
let nulled = 0;
const samples = [];

for (const r of rows) {
  const blob = r.attributedBody; // Uint8Array
  const parsed = parseAttributedBody(Buffer.from(blob));
  if (!parsed) {
    nulled++;
    continue;
  }
  const got = norm(parsed.text);
  const want = norm(r.text);
  if (got === want) {
    ok++;
  } else {
    mismatch++;
    if (samples.length < 12) {
      samples.push({
        rowid: r.rowid,
        wantLen: want.length,
        gotLen: got.length,
        want: want.slice(0, 70),
        got: got.slice(0, 70),
      });
    }
  }
}

const total = rows.length;
console.log(`\nTypedstream decode validation`);
console.log(`  DB:        ${dbPath}`);
console.log(`  Compared:  ${total} messages (text + attributedBody both present)`);
console.log(`  Match:     ${ok} (${((ok / total) * 100).toFixed(3)}%)`);
console.log(`  Mismatch:  ${mismatch}`);
console.log(`  Undecoded: ${nulled}`);
if (samples.length) {
  console.log(`\n  Sample mismatches (normalized, truncated):`);
  for (const s of samples) {
    console.log(`   #${s.rowid}  want[${s.wantLen}]=${JSON.stringify(s.want)}`);
    console.log(`          got[${s.gotLen}]=${JSON.stringify(s.got)}`);
  }
}
db.close();
