'use strict';
/**
 * digest.js — deterministic review digest (card B6).
 *
 * Generates a summary of the memory store state. No LLM call in its path.
 * Pure computation over store data: lifecycle counts, source counts,
 * staleness markers, assumption queue size.
 *
 * Usage:
 *   const { createDigest } = require('./digest');
 *   const digest = createDigest({ store });
 *   const summary = await digest.generate(userId);
 */

const STALE_DAYS_DEFAULT = 30;

function createDigest(opts) {
  const { store } = opts;
  if (!store || typeof store.listPages !== 'function' || typeof store.listRows !== 'function') {
    throw new Error('digest: a store (product-b store.js createStore) is required');
  }

  const staleDays = opts.staleDays || STALE_DAYS_DEFAULT;

  /**
   * Generate a digest for the given user.
   * @param {string} userId
   * @returns {object} digest summary
   */
  async function generate(userId) {
    if (!userId || typeof userId !== 'string') {
      throw new Error('digest: userId is mandatory');
    }

    const [pages, rows] = await Promise.all([
      store.listPages(userId, {}),
      store.listRows(userId, {}),
    ]);

    // Page lifecycle counts
    const lifecycleCounts = { assumption: 0, confirmed: 0, tombstone: 0, superseded: 0 };
    const statusCounts = { active: 0, tombstone: 0 };
    let totalFacts = 0;
    let totalSources = 0;
    const stalePages = [];
    const now = Date.now();
    const staleCutoff = now - staleDays * 24 * 60 * 60 * 1000;

    for (const p of pages) {
      const lc = p.lifecycle || 'confirmed';
      if (lifecycleCounts[lc] !== undefined) lifecycleCounts[lc]++;
      const st = p.status || 'active';
      if (statusCounts[st] !== undefined) statusCounts[st]++;
      totalFacts += Array.isArray(p.facts) ? p.facts.length : 0;
      totalSources += p.sources || 0;

      // Staleness: check front_matter.updated
      const updated = p.front_matter && p.front_matter.updated;
      if (updated) {
        const updatedMs = Date.parse(updated);
        if (!isNaN(updatedMs) && updatedMs < staleCutoff) {
          stalePages.push({ slug: p.slug, updated });
        }
      }
    }

    // Ledger row counts by kind
    const kindCounts = {};
    let lessonCount = 0;
    for (const r of rows) {
      if (r.kind) {
        kindCounts[r.kind] = (kindCounts[r.kind] || 0) + 1;
      } else {
        lessonCount++;
      }
    }

    // Assumptions awaiting review.
    // MM-154: two-source promotion is now automatic at ingestion, so pages
    // with sources >= 2 should already be lifecycle='confirmed' and excluded
    // from this bucket. two_source_ready is a legacy signal that will drop to
    // near-zero as the backfill promotes existing 2+ source groups. It stays
    // in the digest for one release as a migration indicator.
    const assumptions = pages.filter((p) => p.lifecycle === 'assumption');
    const twoSourceReady = assumptions.filter((p) => (p.sources || 0) >= 2);

    return {
      generated_at: new Date().toISOString(),
      pages: {
        total: pages.length,
        by_lifecycle: lifecycleCounts,
        by_status: statusCounts,
        total_facts: totalFacts,
        total_sources: totalSources,
      },
      ledger: {
        total: rows.length,
        lessons: lessonCount,
        by_kind: kindCounts,
      },
      assumptions: {
        awaiting_review: assumptions.length,
        two_source_ready: twoSourceReady.length,
      },
      staleness: {
        threshold_days: staleDays,
        stale_count: stalePages.length,
        stale_pages: stalePages.slice(0, 20), // cap the list
      },
    };
  }

  return { generate };
}

module.exports = { createDigest };
