'use strict';
/**
 * product-b/autoconfirm.js — MM-179 automatic confirmation sweep, THE ONE
 * IMPLEMENTATION (Erik ruling on card MM-179, 2026-12-27: "This must be part
 * of every ingestion, rebuild or nightly run").
 *
 * Owner ruling executed verbatim (2026-12-27):
 *   "Facts that are aligned with the seed knowledge are confirmed. Facts
 *    that show up in at least two conversations are confirmed."
 *
 * Rules (semantics identical wherever they run — nightly runPass, admin
 * rebuild, operator CLI scripts/mm179-autoconfirm.js):
 *   RULE-2 two-conversation corroboration: lesson rows grouped by the shared
 *     subject key (core/subject-key.js, the SAME function persistRow's
 *     MM-154 forward promotion uses); distinct REAL conversation ids >= 2
 *     promotes every not-yet-confirmed member of the group. Synthetic
 *     namespaces (conv starting 'seed:') NEVER count as sources - otherwise
 *     seeded charter siblings fake-corroborate each other; charter
 *     corroboration is RULE-1's job. The two rules stay separable and
 *     auditable.
 *   RULE-1 charter alignment: token-containment >= CONTAIN_BAR either
 *     direction against the frozen charter survivors ({conv:'seed:charter',
 *     kind:null, lifecycle:'confirmed'} in old-mm_ledger). Tokenizer is the
 *     production-semantics copy of mm161-step3-sizing.py. Missing archive =>
 *     rule 1 skips with a reason; rule 2 still runs (honest degradation).
 *
 * Promotion IS (MM-154 semantics carried forward): lifecycle -> 'confirmed'
 * through store.replaceLedgerRow (contract-checked gated surface); ATTESTED
 * STAYS FALSE - the machine confirms, only the owner attests. Confirmed-and-
 * unattested is a legal, distinguishable state; reject/correct still apply
 * through resolve_assumption. Every flip emits one status-decision audit row
 * naming rule + evidence; deterministic audit ids make replays idempotent.
 * Touched pages republish once at the end (page lifecycle stamp follows the
 * rows); embedder optional, best-effort exactly like production.
 */

const crypto = require('crypto');
const path = require('path');

const CHARTER_QUERY = { conv: 'seed:charter', kind: null, lifecycle: 'confirmed' };
const ARCHIVE_LEDGER = 'old-mm_ledger';
const CONTAIN_BAR = 0.6;
const AUTO_CONV = 'auto:mm179'; // audit-row namespace (greppable)

// ── tokenizer (production-semantics copy; see header) ───────────────────────
function norm(t) {
  return String(t == null ? '' : t)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
function toks(t) {
  const out = new Set();
  const re = /[^\W_]{4,}/gu;
  let m;
  const s = norm(t);
  while ((m = re.exec(s)) !== null) out.add(m[0]);
  return out;
}
function contain(a, b) {
  const inter = [...a].filter((x) => b.has(x)).length;
  const mn = Math.min(a.size, b.size);
  return mn === 0 ? 0 : inter / mn;
}

function auditId(rowId, rule) {
  return crypto.createHash('md5').update(`mm179_auto|${rule}|${rowId}`).digest('hex');
}

/** Pure candidate computation over an in-memory row set (exported for tests). */
function computeCandidates(rows, survivors, subjectKeyFn, bar = CONTAIN_BAR) {
  const lessons = rows.filter(
    (r) => r.kind === undefined && r.lesson !== undefined && r.lifecycle !== 'tombstone',
  );
  const live = lessons.filter((r) => r.lifecycle !== 'confirmed');
  const groups = new Map();
  for (const r of lessons) {
    let k;
    try {
      k = subjectKeyFn(r);
    } catch (_) {
      continue;
    }
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const rule2 = [];
  const rule2Ids = new Set();
  for (const [, group] of groups) {
    const convs = new Set(
      group.map((r) => r.conv).filter((c) => c && !String(c).startsWith('seed:')),
    );
    if (convs.size < 2) continue;
    for (const r of group) {
      if (r.lifecycle !== 'confirmed') {
        rule2.push({ row: r, convs: convs.size });
        rule2Ids.add(String(r._id || r.id));
      }
    }
  }
  const rule1 = [];
  let charterSkipped = null;
  if (!survivors || !survivors.length) {
    charterSkipped = 'no-charter-archive (rule 2 unaffected)';
  } else {
    const ct = survivors.map((s) => ({ id: s.id, t: toks(s.lesson) }));
    for (const r of live) {
      if (rule2Ids.has(String(r._id || r.id))) continue; // rule-2 wins; exclusive reasons
      const rt = toks(r.lesson);
      if (!rt.size) continue;
      let best = { score: 0, sid: null };
      for (const c of ct) {
        const s = Math.max(contain(rt, c.t), contain(c.t, rt));
        if (s > best.score) best = { score: s, sid: c.id };
      }
      if (best.score >= bar) rule1.push({ row: r, score: best.score, sid: best.sid });
    }
  }
  return { rule2, rule1, charterSkipped };
}

/**
 * runAutoConfirmSweep(store, userId, { embedder?, dryRun? }) -> summary
 * Loads the user's ledger through the store (never raw collections), computes
 * candidates, applies flips + audits + page republish. Throws ONLY on store
 * errors - callers record and swallow (pass discipline: a failing auxiliary
 * pass never fails the run).
 */
async function runAutoConfirmSweep(store, userId, opts = {}) {
  const { embedder = null, dryRun = false } = opts;
  // Canonical source, NOT the ingest-loop re-export: the loop calls THIS
  // module at run-pass end, so requiring back through it would close a
  // dependency cycle (static-checks circular-deps caught exactly this).
  const subjectKeyFn = require(path.resolve(__dirname, '..', 'core', 'subject-key.js')).subjectKey;
  const db = typeof store.db === 'function' ? store.db() : null;
  let survivors = [];
  let charterSkipped = null;
  if (db) {
    try {
      survivors = await db.collection(ARCHIVE_LEDGER).find(CHARTER_QUERY).toArray();
    } catch (e) {
      charterSkipped = `archive-read-failed: ${e.message}`;
    }
  } else {
    charterSkipped = 'store has no db() hatch';
  }
  const rows = await store.listRows(userId, {});
  const { rule2, rule1 } = computeCandidates(rows, survivors, subjectKeyFn);
  if (rule1.length === 0 && survivors.length === 0 && !charterSkipped) {
    charterSkipped = 'no-charter-survivors';
  }
  const candidates = rule2.concat(rule1);
  const summary = {
    userId,
    scanned: rows.filter((r) => r.kind === undefined && r.lesson !== undefined).length,
    rule2: rule2.length,
    rule1: rule1.length,
    promoted: 0,
    audits: 0,
    republished: [],
    ...(charterSkipped ? { charterSkipped } : {}),
    dryRun,
  };
  if (dryRun || !candidates.length) return summary;

  const todayIso = new Date().toISOString().slice(0, 10);
  const touchedSlugs = new Set();
  for (const p of candidates) {
    const row = Object.assign({}, p.row);
    delete row._id;
    delete row.userId;
    row.lifecycle = 'confirmed'; // attested deliberately untouched
    const whyText = p.convs
      ? `rule-2 two-conversation corroboration across ${p.convs} distinct conversations`
      : `rule-1 charter alignment contain=${p.score.toFixed(2)} vs survivor ${p.sid}`;
    const rule = p.convs ? 'r2' : 'r1';
    await store.replaceLedgerRow(userId, row);
    const audit = {
      id: auditId(row.id, rule),
      kind: 'status-decision',
      fact_id: row.id,
      why: `MM-179 auto-confirm ${whyText} (owner ruling 2026-12-27)`,
      source: 'mm179-sweep',
      slug: (row.entity && row.entity.slug) || null,
      date: todayIso,
      conv: AUTO_CONV,
    };
    try {
      await store.appendRow(userId, audit);
      summary.audits++;
    } catch (_) {
      /* deterministic audit id dedups replays; absence never blocks the flip */
    }
    if (audit.slug) touchedSlugs.add(audit.slug);
    summary.promoted++;
  }
  if (touchedSlugs.size) {
    const { republishPage } = require('./republish.js');
    for (const slug of touchedSlugs) {
      try {
        await republishPage(store, userId, slug, embedder);
        summary.republished.push(slug);
      } catch (_) {
        /* projection repair is best-effort; the nightly sweep backfills */
      }
    }
  }
  return summary;
}

module.exports = {
  runAutoConfirmSweep,
  computeCandidates,
  contain,
  toks,
  auditId,
  CONTAIN_BAR,
  CHARTER_QUERY,
  AUTO_CONV,
};
