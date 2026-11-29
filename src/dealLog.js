import fs from 'fs/promises';
import path from 'path';
import { createLogger } from './logger.js';
import { matchesCategories, meetsMinVotes, matchesKeywords } from './filter.js';
import { contentHash, fuzzyHash } from './store.js';
import { writeFileAtomic } from './fsUtil.js';

const log = createLogger('deallog');

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Loads the deal log from disk.
 */
export async function loadDealLog(dataDir) {
  const filePath = path.join(dataDir, 'deal-log.json');
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return arr;
  } catch {
    // File missing or corrupt — start fresh
  }
  return [];
}

async function saveDealLog(dataDir, deals) {
  const cutoff = Date.now() - MAX_AGE_MS;
  const pruned = deals.filter(d => new Date(d.fetchedAt).getTime() > cutoff);

  const filePath = path.join(dataDir, 'deal-log.json');
  try {
    await writeFileAtomic(filePath, JSON.stringify(pruned));
  } catch (err) {
    log.error(`Failed to save deal log: ${err.message}`);
  }
}

/**
 * Logs all deals from a poll cycle, annotating each with filter/notify/queue status
 * and recording which profiles matched.
 *
 * @param {string} dataDir
 * @param {Array} allDeals       - All fetched deals
 * @param {Array} filteredDeals  - Deals that passed at least one profile's filters
 * @param {Set<string>} seenIds  - Previously seen deal IDs (before this cycle)
 * @param {Map<string, number>} hashes - Content hash → seen timestamp
 * @param {Map<string, number>} fuzzies - Fuzzy hash → seen timestamp
 * @param {Set<string>} notifiedIds - Deals where realtime notification fired
 * @param {Map<string, string[]>} profileMatches - dealId → list of profile ids that matched
 * @param {Set<string>} queuedIds - Deals enqueued for digest delivery
 * @param {Object} config        - App config (profiles[], gamingSources)
 */
export async function logDeals(dataDir, allDeals, filteredDeals, seenIds, hashes, fuzzies, notifiedIds, profileMatches, queuedIds, config) {
  const now = Date.now();
  const filteredSet = new Set(filteredDeals.map(d => d.id));
  const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

  const existing = await loadDealLog(dataDir);
  const cutoff = now - MAX_AGE_MS;
  const recent = existing.filter(d => new Date(d.fetchedAt).getTime() > cutoff);
  const existingMap = new Map(recent.map(e => [e.id, e]));

  // Build a "any profile" view of categories/keywords/minVotes for the
  // human-readable filterReason. Use the union for category/keyword and the
  // lowest minVotes across profiles so we don't lie about "category mismatch"
  // when one profile would have accepted it.
  const profiles = Array.isArray(config?.profiles) ? config.profiles : [];
  const allCategories = profiles.flatMap(p => p.categories ?? []);
  const allKeywords   = profiles.flatMap(p => p.keywords ?? []);
  const minMinVotes   = profiles.length > 0 ? Math.min(...profiles.map(p => p.minVotes ?? 0)) : 0;

  const batchHashes  = new Set();
  const batchFuzzies = new Set();

  const entries = allDeals.map(deal => {
    let filterReason = null;
    let matched = profileMatches.get(deal.id) ?? [];
    const prev = existingMap.get(deal.id);
    let carried = null; // status from an earlier cycle, for deals seen before this one
    const ch = contentHash(deal);
    const fh = fuzzyHash(deal);

    if (!filteredSet.has(deal.id)) {
      if (allCategories.length > 0 && !matchesCategories(deal, allCategories)) {
        filterReason = 'category mismatch';
      } else if (allKeywords.length > 0 && !matchesKeywords(deal, allKeywords)) {
        filterReason = 'keyword mismatch';
      } else if (!meetsMinVotes(deal, minMinVotes)) {
        filterReason = `below min votes: ${deal.votes} < ${minMinVotes}`;
      } else {
        filterReason = 'filtered';
      }
    } else if (seenIds.has(deal.id)) {
      // Seen in an earlier cycle: keep what happened then (notified, queued,
      // which profiles) rather than overwriting it with "already seen".
      filterReason = 'already seen';
      if (prev) {
        carried = prev;
        filterReason = prev.filterReason ?? null;
        if (matched.length === 0) matched = prev.profiles ?? [];
      }
      batchHashes.add(ch);
      batchFuzzies.add(fh);
    } else {
      const hashSeenAt  = hashes.get(ch);
      const fuzzySeenAt = fuzzies.get(fh);
      const wasKeptThisCycle = notifiedIds.has(deal.id) || queuedIds.has(deal.id) || matched.length > 0;
      if (hashSeenAt && (now - hashSeenAt) < DEDUP_WINDOW_MS) {
        filterReason = 'content duplicate';
      } else if (fuzzySeenAt && (now - fuzzySeenAt) < DEDUP_WINDOW_MS) {
        filterReason = 'cross-source duplicate';
      } else if (!wasKeptThisCycle && batchHashes.has(ch)) {
        filterReason = 'content duplicate';
      } else if (!wasKeptThisCycle && batchFuzzies.has(fh)) {
        filterReason = 'cross-source duplicate';
      } else {
        batchHashes.add(ch);
        batchFuzzies.add(fh);
      }
    }

    const wasNotified = notifiedIds.has(deal.id) || Boolean(carried?.wasNotified);
    const wasQueued   = queuedIds.has(deal.id)   || Boolean(carried?.wasQueued);

    // A retry that succeeded this cycle clears an earlier "notification failed".
    if (carried && (wasNotified || wasQueued)) filterReason = null;

    if (!filterReason && !wasNotified && !wasQueued && !seenIds.has(deal.id)) {
      filterReason = 'notification failed';
    }

    // When dealmaster first saw the deal — not its publish date, which can be
    // days old (GamerPower giveaways) and would be pruned as soon as it's saved.
    const fetchedAt = prev?.fetchedAt ?? new Date(now).toISOString();

    return {
      id:          deal.id,
      title:       deal.title ?? 'Unknown Deal',
      link:        deal.link ?? '',
      category:    deal.category ?? '',
      price:       deal.price ?? null,
      store:       deal.store ?? null,
      source:      deal.source,
      votes:       deal.votes ?? 0,
      type:        deal.type ?? null,
      fetchedAt,
      wasNotified,
      wasQueued,
      profiles:    matched,
      filterReason,
    };
  });

  const merged = [...entries, ...recent];

  const seen = new Set();
  const deduped = merged.filter(e => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });

  await saveDealLog(dataDir, deduped);
}
