import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { writeFileAtomic } from '../src/fsUtil.js';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fsutil-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('creates missing parent directories and writes UTF-8 content', async () => {
    const target = path.join(dir, 'nested', 'sub', 'state.json');
    await writeFileAtomic(target, '{"ok":true,"text":"café"}');
    assert.strictEqual(await fs.readFile(target, 'utf8'), '{"ok":true,"text":"café"}');
    const files = await fs.readdir(path.dirname(target));
    assert.deepStrictEqual(files, ['state.json']);
  });

  it('overwrites an existing file and leaves no temp files behind', async () => {
    const target = path.join(dir, 'data.json');
    await writeFileAtomic(target, 'first');
    await writeFileAtomic(target, 'second');
    assert.strictEqual(await fs.readFile(target, 'utf8'), 'second');
    assert.deepStrictEqual(await fs.readdir(dir), ['data.json']);
  });

  it('cleans up its temp file and rethrows when rename fails', async () => {
    // Renaming a file over an existing directory fails on POSIX (EISDIR/ENOTEMPTY).
    const targetDir = path.join(dir, 'existing-dir');
    await fs.mkdir(targetDir);
    await fs.writeFile(path.join(targetDir, 'keep.txt'), 'intact', 'utf8');

    await assert.rejects(() => writeFileAtomic(targetDir, 'overwrite'));
    assert.strictEqual(await fs.readFile(path.join(targetDir, 'keep.txt'), 'utf8'), 'intact');
    assert.deepStrictEqual(await fs.readdir(dir), ['existing-dir']);
  });

  it('handles concurrent writes to the same target without temp-file collisions', async () => {
    const target = path.join(dir, 'concurrent.json');
    const payloads = Array.from({ length: 10 }, (_, i) => JSON.stringify({ n: i }));
    await Promise.all(payloads.map(p => writeFileAtomic(target, p)));

    const final = await fs.readFile(target, 'utf8');
    assert.ok(payloads.includes(final), `unexpected content: ${final}`);
    assert.deepStrictEqual(await fs.readdir(dir), ['concurrent.json']);
  });
});
