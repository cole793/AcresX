// Targeted re-scores: build-index.mjs --ids-file and the index-build.yml `ids_file` input.
// Offline: reads committed files only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseArgs, parseIdsText, readIdsFile, IDS_MAX, ID_PATTERN } from '../pipeline/build-index.mjs';

test('ids files: one id per line, comments and blanks ignored, duplicates once', () => {
  assert.deepEqual(parseIdsText('# a comment\n53331.9018\n\n  22344.0102  \r\n53331.9018\nC72150030040\n'), ['53331.9018', '22344.0102', 'C72150030040']);
});

test('ids files are strict: anything but a parcel id, an empty file or too many ids is refused', () => {
  for (const bad of ['53331.9018; rm -rf /', '$(id)', '`id`', "1' OR '1'='1", '53331 9018', '../etc', '.hidden', 'a'.repeat(41), '53331.9018,22344.0102']) {
    assert.throws(() => parseIdsText(`53331.9018\n${bad}\n`), /line 2: not a parcel id/, bad);
  }
  assert.throws(() => parseIdsText('# only a comment\n'), /no parcel ids/);
  const many = Array.from({ length: IDS_MAX + 1 }, (_, i) => `1${String(i).padStart(4, '0')}.0001`).join('\n');
  assert.throws(() => parseIdsText(many), /more than 5000/);
  assert.equal(IDS_MAX, 5000);
});

test('the run 48392678761 repair list: 3,557 Spokane ids, and --ids-file reads it', () => {
  const file = 'pipeline/repair/spokane-run-48392678761.txt';
  const ids = readIdsFile(new URL(`../${file}`, import.meta.url));
  assert.equal(ids.length, 3557);
  assert.ok(ids.every(id => /^\d{5}\.\d{4}$/.test(id)), 'Spokane PIDs');
  assert.ok(!ids.includes('53331.9018'), 'not scored by run 1 (past where it stopped)');
  const args = parseArgs(['--county', 'spokane', '--ids-file', new URL(`../${file}`, import.meta.url).pathname, '--force']);
  assert.equal(args.ids.length, 3557);
  assert.equal(args.force, true);
  for (const name of readdirSync(new URL('../pipeline/repair/', import.meta.url))) assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._-]*\.txt$/);
});

test('index-build.yml: ids_file goes through an env var, is checked, and runs with --force', () => {
  const yml = readFileSync(new URL('../.github/workflows/index-build.yml', import.meta.url), 'utf8');
  assert.match(yml, /\n {6}ids_file:\n/);
  // The input is only ever read from the environment, never interpolated into a script.
  const uses = yml.match(/\$\{\{\s*inputs\.ids_file\s*\}\}/g) || [];
  assert.equal(uses.length, 2);
  assert.equal((yml.match(/\n\s+IDS_FILE: \$\{\{ inputs\.ids_file \}\}/g) || []).length, 2);
  assert.match(yml, /\^pipeline\/repair\/\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\*\\\.txt\$/);
  assert.ok(yml.includes(`grep -Evq '${ID_PATTERN.source}'`), 'the workflow checks the same id pattern as the job');
  assert.match(yml, /-gt 5000/);
  assert.ok(yml.includes('args+=(--ids-file "$IDS_FILE" --force)'));
});
