import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { runOnce, dedupeBatch, nextFlushTarget, MAX_SEND_ATTEMPTS, __setTestDeps, __resetState,
  startMonitor, startPollLoop, stopPollLoop, __digestTimerIds, __waitForIdle } from '../src/monitor.js';
import { loadDealLog } from '../src/dealLog.js';

function deal(overrides = {}) {
  return {
    id: 'ozb-1', title: 'Cheap Thing $10 @ Store', link: 'https://example.com/1',
    category: 'Computing', price: '$10', votes: 5, source: 'ozbargain', store: 'Store',
    description: '', ...overrides,
  };
}

let dataDir;
let sent;
let feed;
let sendOk;

function config() {
  return {
    profiles: [{
      id: 'a', name: 'A', appriseUrls: ['json://example'], categories: [], keywords: [], minVotes: 0,
      schedule: { timezone: 'UTC', mode: 'realtime', quietHours: [], digestAt: '08:00' },
    }],
    dataDir,
    maxSeenDeals: 500,
    pollIntervalMs: 60_000,
    gamingSources: {},
  };
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mon-'));
  process.env.HEALTH_FILE = path.join(dataDir, 'health');
  sent = [];
  feed = [];
  sendOk = () => true;
  __resetState({ seededSources: ['ozbargain', 'gamerpower', 'gamerpower-games'] });
  __setTestDeps({
    fetchAllDeals: async () => feed,
    sendDealNotification: async (d) => { sent.push(d.id); return { ok: sendOk(d) }; },
    sendDigest: async () => ({ ok: true }),
    sleep: async () => {},
  });
});

afterEach(async () => {
  stopPollLoop();
  await __waitForIdle();
  delete process.env.HEALTH_FILE;
  __resetState();
  __setTestDeps(null);
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('dedupeBatch', () => {
  it('drops repeated ids, identical content and cross-source copies', () => {
    const out = dedupeBatch([
      deal({ id: 'gamerpower:1', title: 'Free Game', price: 'Free', source: 'gamerpower' }),
      deal({ id: 'gamerpower:1', title: 'Free Game', price: 'Free', source: 'gamerpower-games' }),
      deal({ id: 'ozb-2', title: 'Another Deal', price: '$5' }),
      deal({ id: 'epic-9', title: 'ANOTHER deal!', price: '$5', source: 'epicbundle' }),
    ]);
    assert.deepStrictEqual(out.map(d => d.id), ['gamerpower:1', 'ozb-2']);
  });
});

describe('runOnce', () => {
  it('notifies a deal returned by two gaming feeds only once', async () => {
    feed = [
      deal({ id: 'gamerpower:7', title: 'Free Game', price: 'Free', source: 'gamerpower' }),
      deal({ id: 'gamerpower:7', title: 'Free Game', price: 'Free', source: 'gamerpower-games' }),
    ];
    assert.strictEqual(await runOnce(config()), 1);
    assert.deepStrictEqual(sent, ['gamerpower:7']);
  });

  it('does not let a filtered-out copy suppress a matching cross-source copy', async () => {
    const cfg = config();
    cfg.profiles[0].minVotes = 50;
    feed = [
      deal({ id: 'ozb-9', title: 'Free Game X', price: 'Free', votes: 1 }),
      deal({ id: 'gamerpower:9', title: 'Free Game X', price: 'Free', votes: 0, source: 'gamerpower' }),
    ];
    assert.strictEqual(await runOnce(cfg), 1);
    assert.deepStrictEqual(sent, ['gamerpower:9']);
  });

  it('sends a cross-source deal once when both copies match', async () => {
    feed = [
      deal({ id: 'ozb-9', title: 'Free Game X', price: 'Free' }),
      deal({ id: 'gamerpower:9', title: 'Free Game X', price: 'Free', source: 'gamerpower' }),
    ];
    assert.strictEqual(await runOnce(config()), 1);
    assert.deepStrictEqual(sent, ['ozb-9']);
  });

  it('does not re-notify on the next poll', async () => {
    feed = [deal()];
    await runOnce(config());
    await runOnce(config());
    assert.deepStrictEqual(sent, ['ozb-1']);
  });

  it('serialises concurrent polls so a deal is sent once', async () => {
    feed = [deal()];
    await Promise.all([runOnce(config()), runOnce(config())]);
    assert.deepStrictEqual(sent, ['ozb-1']);
  });

  it('retries a failed send on the next poll', async () => {
    feed = [deal()];
    sendOk = () => false;
    assert.strictEqual(await runOnce(config()), 0);
    sendOk = () => true;
    assert.strictEqual(await runOnce(config()), 1);
    await runOnce(config());
    assert.deepStrictEqual(sent, ['ozb-1', 'ozb-1']);
  });

  it('retries only the destinations that failed', async () => {
    const cfg = config();
    cfg.profiles[0].appriseUrls = ['discord://1/good', 'discord://2/bad'];
    const calls = [];
    let badUp = false;
    __setTestDeps({
      fetchAllDeals: async () => feed,
      sendDealNotification: async (d, urls) => {
        calls.push([...urls]);
        const results = urls.map(u => ({ target: u, ok: u.includes('good') || badUp }));
        return { ok: results.every(r => r.ok), results };
      },
      sleep: async () => {},
    });
    feed = [deal()];
    assert.strictEqual(await runOnce(cfg), 1, 'a partial success still counts as notified');
    badUp = true;
    await runOnce(cfg);
    await runOnce(cfg);
    assert.deepStrictEqual(calls, [['discord://1/good', 'discord://2/bad'], ['discord://2/bad']]);
    const history = JSON.parse(await fs.readFile(path.join(dataDir, 'history.json'), 'utf8'));
    assert.strictEqual(history.length, 1, 'the retry must not add a second history entry');
  });

  it('drops retry targets that were removed from the profile', async () => {
    const cfg = config();
    cfg.profiles[0].appriseUrls = ['discord://1/good', 'discord://2/bad'];
    const calls = [];
    __setTestDeps({
      fetchAllDeals: async () => feed,
      sendDealNotification: async (d, urls) => {
        calls.push([...urls]);
        const results = urls.map(u => ({ target: u, ok: u.includes('good') }));
        return { ok: results.every(r => r.ok), results };
      },
      sleep: async () => {},
    });
    feed = [deal()];
    await runOnce(cfg);
    cfg.profiles[0].appriseUrls = ['discord://1/good'];
    await runOnce(cfg);
    assert.deepStrictEqual(calls, [['discord://1/good', 'discord://2/bad']]);
  });

  it(`gives up after ${MAX_SEND_ATTEMPTS} failed attempts`, async () => {
    feed = [deal()];
    sendOk = () => false;
    for (let i = 0; i < MAX_SEND_ATTEMPTS + 2; i++) await runOnce(config());
    assert.strictEqual(sent.length, MAX_SEND_ATTEMPTS);
  });

  it('labels a failed send as "notification failed" in the deal log', async () => {
    feed = [deal()];
    sendOk = () => false;
    await runOnce(config());
    const [entry] = await loadDealLog(dataDir);
    assert.strictEqual(entry.filterReason, 'notification failed');
    assert.strictEqual(entry.wasNotified, false);
  });

  it('seeds a source silently the first time it returns deals', async () => {
    __resetState({ seededSources: [] });
    feed = [deal(), deal({ id: 'ozb-2', title: 'Other $3', price: '$3' })];
    assert.strictEqual(await runOnce(config()), 0);
    feed = [...feed, deal({ id: 'ozb-3', title: 'New one $1', price: '$1' })];
    assert.strictEqual(await runOnce(config()), 1);
    assert.deepStrictEqual(sent, ['ozb-3']);
  });

  it('queues deals for digest profiles instead of sending', async () => {
    const cfg = config();
    cfg.profiles[0].schedule = { timezone: 'UTC', mode: 'digest', quietHours: [], digestAt: '08:00' };
    feed = [deal()];
    assert.strictEqual(await runOnce(cfg), 0);
    assert.deepStrictEqual(sent, []);
    const queue = JSON.parse(await fs.readFile(path.join(dataDir, 'pending-digest.json'), 'utf8'));
    assert.strictEqual(queue.a.length, 1);
  });
});

describe('nextFlushTarget', () => {
  const profile = {
    id: 'd',
    schedule: { timezone: 'UTC', mode: 'digest', quietHours: [{ from: '22:00', to: '07:00' }], digestAt: '06:00' },
  };

  it('after a restart mid-quiet-window, flushes a held digest when quiet ends (not tomorrow)', () => {
    assert.strictEqual(nextFlushTarget(profile, Date.parse('2026-11-15T06:30:00Z')), Date.parse('2026-11-15T07:00:00Z'));
  });

  it('otherwise targets the next digestAt', () => {
    assert.strictEqual(nextFlushTarget(profile, Date.parse('2026-11-15T05:00:00Z')), Date.parse('2026-11-15T06:00:00Z'));
    assert.strictEqual(nextFlushTarget(profile, Date.parse('2026-11-15T12:00:00Z')), Date.parse('2026-11-16T06:00:00Z'));
  });
});

describe('health file', () => {
  it('is written after a successful poll (file-based container healthchecks rely on it)', async () => {
    feed = [deal()];
    const before = Date.now();
    await runOnce(config());
    const stat = await fs.stat(process.env.HEALTH_FILE);
    assert.ok(stat.mtimeMs >= before - 1000);
    const written = Number(await fs.readFile(process.env.HEALTH_FILE, 'utf8'));
    assert.ok(written >= before);
  });

  it('is not written when every source failed (nothing fetched)', async () => {
    feed = [];
    await runOnce(config());
    await assert.rejects(() => fs.stat(process.env.HEALTH_FILE), { code: 'ENOENT' });
  });

  it('does not fail the poll and logs a warning if the file cannot be written', async () => {
    process.env.HEALTH_FILE = path.join(dataDir, 'missing-dir', 'health');
    feed = [deal()];
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      assert.strictEqual(await runOnce(config()), 1);
    } finally {
      console.warn = origWarn;
    }
    assert.ok(warns.some(m => m.includes('Could not update health file')));
  });
});

function gamingConfig(gamerpower) {
  return {
    ...config(),
    gamingSources: { gamerpower, gamerpowerGames: false, gamerpowerLoot: false, epicbundle: false },
  };
}

function giveaway(i) {
  return deal({ id: `gamerpower:${i}`, title: `Free Game ${i}`, link: `https://example.com/g${i}`, price: 'Free', source: 'gamerpower', category: 'Gaming', votes: 0 });
}

/** A promise plus its resolver, for holding a fetch open mid-poll. */
function gate() {
  let open;
  const promise = new Promise(r => { open = r; });
  return { promise, open };
}

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

describe('re-enabling a gaming source', () => {
  it('seeds its feed silently again instead of sending items already seen', async () => {
    __resetState({ seededSources: ['ozbargain', 'gamerpower'] });
    const giveaways = Array.from({ length: 5 }, (_, i) => giveaway(i));
    feed = [deal(), ...giveaways];
    await runOnce(gamingConfig(true));          // everything sent once
    sent = [];

    // Source switched off; OzBargain churn trims the giveaways from the store.
    const cfgOff = { ...gamingConfig(false), maxSeenDeals: 10 };
    feed = Array.from({ length: 10 }, (_, i) => deal({ id: `ozb-n${i}`, title: `New ${i}`, link: `https://example.com/n${i}`, price: `$${i}` }));
    await runOnce(cfgOff);
    sent = [];

    feed = [...giveaways];
    assert.strictEqual(await runOnce(gamingConfig(true)), 0);
    assert.deepStrictEqual(sent, []);

    // ...and a genuinely new giveaway after that is still sent.
    feed = [...giveaways, giveaway(99)];
    await runOnce(gamingConfig(true));
    assert.deepStrictEqual(sent, ['gamerpower:99']);
  });
});

describe('deal log', () => {
  it('keeps a deal marked as notified on later polls', async () => {
    feed = [deal()];
    await runOnce(config());
    await runOnce(config());
    const [entry] = await loadDealLog(dataDir);
    assert.strictEqual(entry.wasNotified, true);
    assert.strictEqual(entry.filterReason, null);
    assert.deepStrictEqual(entry.profiles, ['a']);
  });

  it('clears "notification failed" once a retry succeeds', async () => {
    feed = [deal()];
    sendOk = () => false;
    await runOnce(config());
    sendOk = () => true;
    await runOnce(config());
    const [entry] = await loadDealLog(dataDir);
    assert.strictEqual(entry.wasNotified, true);
    assert.strictEqual(entry.filterReason, null);
  });

  it('logs deals whose publish date is more than 24h old, timed by when they were fetched', async () => {
    const pubDate = new Date(Date.now() - 30 * 3600_000).toUTCString();
    feed = [deal({ pubDate })];
    const before = Date.now();
    assert.strictEqual(await runOnce(config()), 1);
    const [entry] = await loadDealLog(dataDir);
    assert.ok(entry, 'deal missing from log');
    assert.ok(Date.parse(entry.fetchedAt) >= before - 1000);
  });

  it('logs same-poll content and cross-source duplicates as duplicates instead of filtered', async () => {
    feed = [
      deal({ id: 'ozb-1', title: 'Free Game X', link: 'https://example.com/x', price: 'Free' }),
      deal({ id: 'ozb-2', title: 'Free Game X', link: 'https://example.com/x', price: 'Free' }),
      deal({ id: 'gamerpower:9', title: 'FREE GAME X!', link: 'https://gamerpower.com/x', price: 'Free', source: 'gamerpower' }),
    ];
    assert.strictEqual(await runOnce(config()), 1);
    const byId = new Map((await loadDealLog(dataDir)).map(e => [e.id, e]));
    assert.strictEqual(byId.get('ozb-1').wasNotified, true);
    assert.strictEqual(byId.get('ozb-1').filterReason, null);
    assert.strictEqual(byId.get('ozb-2').filterReason, 'content duplicate');
    assert.strictEqual(byId.get('gamerpower:9').filterReason, 'cross-source duplicate');
  });

  it('logs a cross-source copy as notified when another profile rejects the OzBargain copy', async () => {
    const cfg = config();
    cfg.profiles = [
      { ...cfg.profiles[0], id: 'all', minVotes: 0 },
      { ...cfg.profiles[0], id: 'high', minVotes: 50 },
    ];
    feed = [
      deal({ id: 'ozb-9', title: 'Free Game Y', link: 'https://example.com/y', price: 'Free', votes: 1 }),
      deal({ id: 'gamerpower:9', title: 'Free Game Y', link: 'https://gamerpower.com/y', price: 'Free', votes: 0, source: 'gamerpower' }),
    ];
    assert.strictEqual(await runOnce(cfg), 2);
    const byId = new Map((await loadDealLog(dataDir)).map(e => [e.id, e]));
    assert.strictEqual(byId.get('ozb-9').wasNotified, true);
    assert.deepStrictEqual(byId.get('ozb-9').profiles, ['all']);
    assert.strictEqual(byId.get('gamerpower:9').wasNotified, true);
    assert.deepStrictEqual(byId.get('gamerpower:9').profiles, ['high']);
  });
});

describe('seen store smaller than the feed', () => {
  it('does not re-send live deals when MAX_SEEN_DEALS is below the feed size', async () => {
    const cfg = { ...config(), maxSeenDeals: 10 };
    feed = Array.from({ length: 30 }, (_, i) => deal({ id: `ozb-${i}`, title: `Deal ${i}`, link: `https://example.com/${i}`, price: `$${i}` }));
    assert.strictEqual(await runOnce(cfg), 30);
    assert.strictEqual(await runOnce(cfg), 0);
    assert.strictEqual(await runOnce(cfg), 0);
  });
});

describe('settings saved mid-poll', () => {
  function digestConfig(id) {
    const cfg = config();
    cfg.profiles = [{ ...cfg.profiles[0], id, schedule: { timezone: 'UTC', mode: 'digest', quietHours: [], digestAt: '08:00' } }];
    return cfg;
  }

  it('does not let the in-flight poll re-arm digest timers from the old config', async () => {
    const oldCfg = digestConfig('old');
    const newCfg = digestConfig('new');
    startPollLoop(oldCfg);
    const g = gate();
    __setTestDeps({ fetchAllDeals: async () => { await g.promise; return [deal()]; }, sendDealNotification: async () => ({ ok: true }), sendDigest: async () => ({ ok: true }), sleep: async () => {} });
    const poll = runOnce(oldCfg);
    await tick();
    startPollLoop(newCfg);                      // settings saved while the poll runs
    g.open();
    await poll;
    assert.deepStrictEqual(__digestTimerIds(), ['new']);
    stopPollLoop();
  });

  it('skips a queued tick whose config was replaced while it waited', async () => {
    const oldCfg = { ...config(), pollIntervalMs: 1 };
    const newCfg = { ...config(), pollIntervalMs: 60_000 };
    const seen = [];
    const g = gate();
    __setTestDeps({ fetchAllDeals: async (c) => { seen.push(c); if (seen.length === 1) await g.promise; return []; }, sendDealNotification: async () => ({ ok: true }), sendDigest: async () => ({ ok: true }), sleep: async () => {} });
    const holding = runOnce(newCfg);           // holds the lock
    await tick();
    startPollLoop(oldCfg);                     // its first tick queues behind the lock
    await tick();
    startPollLoop(newCfg);
    g.open();
    await holding;
    await tick();
    assert.ok(!seen.includes(oldCfg), 'stale config was polled');
    stopPollLoop();
  });

  it('keeps settings saved during startup seeding', async () => {
    const startCfg = { ...config(), pollIntervalMs: 60_000, startupNotification: false };
    const savedCfg = { ...config(), pollIntervalMs: 15, startupNotification: false };
    const seen = [];
    const g = gate();
    const polled = gate();
    __setTestDeps({
      fetchAllDeals: async (c) => {
        seen.push(c);
        if (seen.length === 1) await g.promise;
        else { stopPollLoop(); polled.open(); }
        return [];
      },
      sendDealNotification: async () => ({ ok: true }),
      sendDigest: async () => ({ ok: true }),
      sleep: async () => {},
    });
    const starting = startMonitor(startCfg);
    await tick();
    startPollLoop(savedCfg);                   // saved from the web UI mid-startup
    g.open();
    await starting;
    let timer;
    await Promise.race([polled.promise, new Promise(r => { timer = setTimeout(r, 200); })]);
    clearTimeout(timer);
    stopPollLoop();
    await __waitForIdle();
    assert.ok(seen.slice(1).includes(savedCfg), 'poll loop lost the saved settings');
  });
});
