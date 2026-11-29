import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadHistory, addToHistory } from '../src/history.js';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function deal(n) {
  return {
    id: `d-${n}`,
    title: `Deal ${n}`,
    link: `https://example.com/${n}`,
    category: 'Computing',
    price: `$${n}`,
    store: 'Shop',
    source: 'ozbargain',
    extraField: 'should-not-be-saved',
  };
}

describe('loadHistory', () => {
  it('returns an empty array when the file is missing, corrupt, or non-array', async () => {
    assert.deepStrictEqual(await loadHistory(dir), []);

    await fs.writeFile(path.join(dir, 'history.json'), 'bad-json', 'utf8');
    assert.deepStrictEqual(await loadHistory(dir), []);

    await fs.writeFile(path.join(dir, 'history.json'), '{"a":1}', 'utf8');
    assert.deepStrictEqual(await loadHistory(dir), []);
  });
});

describe('addToHistory', () => {
  it('is a no-op for an empty batch', async () => {
    await addToHistory(dir, []);
    await assert.rejects(() => fs.stat(path.join(dir, 'history.json')), { code: 'ENOENT' });
  });

  it('prepends single deals and batches newest-first with only the expected fields', async () => {
    await addToHistory(dir, deal(1));
    await addToHistory(dir, [deal(2), deal(3)]);

    const list = await loadHistory(dir);
    assert.deepStrictEqual(list.map(d => d.title), ['Deal 3', 'Deal 2', 'Deal 1']);
    assert.deepStrictEqual(Object.keys(list[0]).sort(), [
      'category', 'link', 'notifiedAt', 'price', 'source', 'store', 'title',
    ]);
    assert.ok(!Number.isNaN(Date.parse(list[0].notifiedAt)));
  });

  it('caps history at 50 entries, dropping the oldest', async () => {
    const batch = Array.from({ length: 60 }, (_, i) => deal(i + 1));
    await addToHistory(dir, batch);

    const list = await loadHistory(dir);
    assert.strictEqual(list.length, 50);
    assert.strictEqual(list[0].title, 'Deal 60');
    assert.strictEqual(list[49].title, 'Deal 11');
  });

  it('logs and does not throw when saving fails', async () => {
    // A regular file cannot be used as a parent directory.
    const blocker = path.join(dir, 'not-a-dir');
    await fs.writeFile(blocker, 'x', 'utf8');
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      await addToHistory(blocker, deal(1));
    } finally {
      console.error = origError;
    }
    assert.ok(errors.some(m => m.includes('Failed to save history')));
  });
});
