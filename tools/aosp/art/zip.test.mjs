// node --test tools/aosp/art/zip.test.mjs (unzip, from Info-ZIP, checks the archive)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, storedZip } from './zip.mjs';

test('crc32 of a known string', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('a stored, aligned entry that unzip reads back', () => {
  const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff));
  const zip = storedZip([{ name: 'primary.vdex', data }], { align: 16 });
  const at = zip.indexOf(data);
  assert.equal(at % 16, 0);
  const dir = mkdtempSync(join(tmpdir(), 'zip-test-'));
  try {
    writeFileSync(join(dir, 'a.dm'), zip);
    execFileSync('unzip', ['-tq', join(dir, 'a.dm')]);
    execFileSync('unzip', ['-q', join(dir, 'a.dm'), '-d', join(dir, 'out')]);
    assert.deepEqual(readFileSync(join(dir, 'out', 'primary.vdex')), data);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
