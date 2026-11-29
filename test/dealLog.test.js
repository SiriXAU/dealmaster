import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadDealLog, logDeals } from '../src/dealLog.js';
import { contentHash, fuzzyHash } from '../src/store.js';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deallog-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function deal(overrides = {}) {
  return {
    id: 'ozb-1',
    title: 'Widget $20 @ Shop',
    link: 'https://example.com/1',
    category: 'Computing',
    price: '$20',
    store: 'Shop',
    source: 'ozbargain',
    votes: 10,
    type: null,
    description: '',
    ...overrides,
  };
}

function cfg(profiles = [{ id: 'a', categories: [], keywords: [], minVotes: 0 }]) {
  return { profiles };
}

describe('loadDealLog', () => {
  it('returns an empty array when the file is missing, corrupt, or not an array', async () => {
    assert.deepStrictEqual(await loadDealLog(dir), []);

    await fs.writeFile(path.join(dir, 'deal-log.json'), '{not-json', 'utf8');
    assert.deepStrictEqual(await loadDealLog(dir), []);

    await fs.writeFile(path.join(dir, 'deal-log.json'), '{"not":"array"}', 'utf8');
    assert.deepStrictEqual(await loadDealLog(dir), []);
  });
});

describe('logDeals', () => {
  it('records notified, queued, and notification-failed states', async () => {
    const d1 = deal({ id: 'd-1', title: 'Notified $10', link: 'https://example.com/1' });
    const d2 = deal({ id: 'd-2', title: 'Queued $20', link: 'https://example.com/2' });
    const d3 = deal({ id: 'd-3', title: 'Failed $30', link: 'https://example.com/3' });
    const all = [d1, d2, d3];

    await logDeals(
      dir,
      all,
      all,
      new Set(),
      new Map(),
      new Map(),
      new Set(['d-1']),
      new Map([['d-1', ['a']], ['d-2', ['b']], ['d-3', ['a']]]),
      new Set(['d-2']),
      cfg(),
    );

    const log = await loadDealLog(dir);
    const byId = new Map(log.map(e => [e.id, e]));

    assert.strictEqual(byId.get('d-1').wasNotified, true);
    assert.strictEqual(byId.get('d-1').wasQueued, false);
    assert.strictEqual(byId.get('d-1').filterReason, null);
    assert.deepStrictEqual(byId.get('d-1').profiles, ['a']);

    assert.strictEqual(byId.get('d-2').wasNotified, false);
    assert.strictEqual(byId.get('d-2').wasQueued, true);
    assert.strictEqual(byId.get('d-2').filterReason, null);
    assert.deepStrictEqual(byId.get('d-2').profiles, ['b']);

    assert.strictEqual(byId.get('d-3').wasNotified, false);
    assert.strictEqual(byId.get('d-3').filterReason, 'notification failed');
  });

  it('records specific filter reasons for excluded deals', async () => {
    const badCat = deal({ id: 'cat', category: 'Travel', title: 'Flight Steam', votes: 20 });
    const badKw  = deal({ id: 'kw', category: 'Gaming', title: 'Board Game', votes: 20 });
    const lowVote = deal({ id: 'votes', category: 'Gaming', title: 'Steam Deck', votes: 2 });
    // Passes the union of categories/keywords/minVotes across two profiles,
    // yet neither individual profile accepts it — falls back to generic "filtered".
    const disjoint = deal({ id: 'disjoint', category: 'Gaming', title: 'GPU Deal', votes: 20 });

    const twoProfiles = cfg([
      { id: 'p1', categories: ['Gaming'], keywords: ['Steam'], minVotes: 10 },
      { id: 'p2', categories: ['Computing'], keywords: ['GPU'], minVotes: 10 },
    ]);

    await logDeals(
      dir,
      [badCat, badKw, lowVote, disjoint],
      [],
      new Set(),
      new Map(),
      new Map(),
      new Set(),
      new Map(),
      new Set(),
      twoProfiles,
    );

    const byId = new Map((await loadDealLog(dir)).map(e => [e.id, e]));
    assert.strictEqual(byId.get('cat').filterReason, 'category mismatch');
    assert.strictEqual(byId.get('kw').filterReason, 'keyword mismatch');
    assert.strictEqual(byId.get('votes').filterReason, 'below min votes: 2 < 10');
    assert.strictEqual(byId.get('disjoint').filterReason, 'filtered');
  });

  it('preserves notified/queued status on later polls and clears failed status on retry', async () => {
    const d1 = deal({ id: 'd-1', title: 'Sent' });
    const d2 = deal({ id: 'd-2', title: 'Queued' });
    const d3 = deal({ id: 'd-3', title: 'Retried' });
    const all = [d1, d2, d3];

    await logDeals(
      dir, all, all, new Set(), new Map(), new Map(),
      new Set(['d-1']),
      new Map([['d-1', ['a']], ['d-2', ['b']], ['d-3', ['a']]]),
      new Set(['d-2']),
      cfg(),
    );

    // Next poll: all three are already seen; d-3 succeeds on retry.
    const seen = new Set(['d-1', 'd-2', 'd-3']);
    const d4 = deal({ id: 'd-4', title: 'Pre-seeded seen' });
    seen.add('d-4');

    await logDeals(
      dir, [...all, d4], [...all, d4], seen, new Map(), new Map(),
      new Set(['d-3']),
      new Map(),
      new Set(),
      cfg(),
    );

    const byId = new Map((await loadDealLog(dir)).map(e => [e.id, e]));
    assert.strictEqual(byId.get('d-1').wasNotified, true);
    assert.strictEqual(byId.get('d-1').filterReason, null);
    assert.deepStrictEqual(byId.get('d-1').profiles, ['a']);

    assert.strictEqual(byId.get('d-2').wasQueued, true);
    assert.strictEqual(byId.get('d-2').filterReason, null);
    assert.deepStrictEqual(byId.get('d-2').profiles, ['b']);

    assert.strictEqual(byId.get('d-3').wasNotified, true);
    assert.strictEqual(byId.get('d-3').filterReason, null);
    assert.deepStrictEqual(byId.get('d-3').profiles, ['a']);

    assert.strictEqual(byId.get('d-4').wasNotified, false);
    assert.strictEqual(byId.get('d-4').filterReason, 'already seen');
  });

  it('labels prior-cycle content and cross-source duplicates within 24h', async () => {
    const now = Date.now();
    const contentDup = deal({ id: 'c-dup', title: 'Same Deal', link: 'https://example.com/same', price: '$10' });
    const crossDup   = deal({ id: 'f-dup', title: 'Cross Deal!', link: 'https://other.example/x', price: 'Free', source: 'gamerpower' });
    const expiredDup = deal({ id: 'exp-dup', title: 'Old Hash Deal', link: 'https://example.com/old', price: '$5' });

    const hashes  = new Map([
      [contentHash(contentDup), now - 60_000],
      [contentHash(expiredDup), now - 25 * 3600_000],
    ]);
    const fuzzies = new Map([[fuzzyHash(crossDup), now - 60_000]]);

    const all = [contentDup, crossDup, expiredDup];
    await logDeals(
      dir, all, all, new Set(), hashes, fuzzies,
      new Set(['exp-dup']),
      new Map([['exp-dup', ['a']]]),
      new Set(),
      cfg(),
    );

    const byId = new Map((await loadDealLog(dir)).map(e => [e.id, e]));
    assert.strictEqual(byId.get('c-dup').filterReason, 'content duplicate');
    assert.strictEqual(byId.get('f-dup').filterReason, 'cross-source duplicate');
    assert.strictEqual(byId.get('exp-dup').wasNotified, true);
    assert.strictEqual(byId.get('exp-dup').filterReason, null);
  });

  it('labels in-batch content and cross-source duplicates accurately', async () => {
    const primary   = deal({ id: 'ozb-1', title: 'Free Game X', link: 'https://example.com/x', price: 'Free' });
    const exactCopy = deal({ id: 'ozb-2', title: 'Free Game X', link: 'https://example.com/x', price: 'Free' });
    const crossCopy = deal({ id: 'gp-1',  title: 'FREE GAME X!', link: 'https://gamerpower.com/x', price: 'Free', source: 'gamerpower' });
    const all = [primary, exactCopy, crossCopy];

    await logDeals(
      dir, all, all, new Set(), new Map(), new Map(),
      new Set(['ozb-1']),
      new Map([['ozb-1', ['a']]]),
      new Set(),
      cfg(),
    );

    const byId = new Map((await loadDealLog(dir)).map(e => [e.id, e]));
    assert.strictEqual(byId.get('ozb-1').wasNotified, true);
    assert.strictEqual(byId.get('ozb-1').filterReason, null);
    assert.strictEqual(byId.get('ozb-2').filterReason, 'content duplicate');
    assert.strictEqual(byId.get('gp-1').filterReason, 'cross-source duplicate');
  });

  it('prunes entries older than 24h by fetchedAt and preserves fetchedAt on updates', async () => {
    const staleAt  = new Date(Date.now() - 25 * 3600_000).toISOString();
    const recentAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    await fs.writeFile(path.join(dir, 'deal-log.json'), JSON.stringify([
      { id: 'stale', title: 'Old', fetchedAt: staleAt, wasNotified: true, wasQueued: false, profiles: ['a'], filterReason: null },
      { id: 'keep',  title: 'Recent', fetchedAt: recentAt, wasNotified: true, wasQueued: false, profiles: ['a'], filterReason: null },
      { id: 'd-1',   title: 'Re-seen', fetchedAt: recentAt, wasNotified: true, wasQueued: false, profiles: ['a'], filterReason: null },
    ]), 'utf8');

    const d1 = deal({ id: 'd-1', pubDate: staleAt });
    await logDeals(
      dir, [d1], [d1], new Set(['d-1']), new Map(), new Map(),
      new Set(), new Map(), new Set(), cfg(),
    );

    const log = await loadDealLog(dir);
    assert.deepStrictEqual(log.map(e => e.id), ['d-1', 'keep']);
    assert.strictEqual(log[0].fetchedAt, recentAt);
  });
});
