#!/usr/bin/env node
'use strict';
/**
 * mm179-autoconfirm.js — retrospective sweep for Erik's ruling 2026-12-27
 * (card MM-179, verbatim): "Facts that are aligned with the seed knowledge
 * are confirmed. Facts that show up in at least two conversations are
 * confirmed."
 *
 * Why a sweep exists at all (measured gap, code-grounded): the nightly
 * two-source promotion MM-154 restored fires ONLY inside persistRow, at the
 * moment a NEWLY APPENDED row pushes its subject group to 2 distinct
 * conversations. Rows that existed BEFORE their group matured are never
 * revisited - so the live store carries assumption rows whose corroboration
 * arrived later. And nothing anywhere compares organic assumptions against
 * the charter seeds. This tool closes both gaps retrospectively.
 *
 * Rules implemented, semantics copied from production:
 *   RULE-2: lesson rows grouped by mm140SubjectKey (the loop's OWN exported
 *     key function); distinct REAL conversation ids >= 2 promotes every
 *     not-yet-confirmed row of the group. Synthetic namespaces (conv
 *     starting 'seed:') NEVER count as conversations here - otherwise the
 *     22 charter siblings would fake corroborate each other; charter
 *     corroboration is RULE-1's job, kept separable and auditable.
 *   RULE-1: an assumption-class row (organic OR a seeded charter projection
 *     itself) aligns with charter knowledge when token-containment >= 0.6
 *     in either direction against one of the 22 archive survivors (exact
 *     tokenizer of mm161-step3-sizing.py / the review-list tool).
 *
 * What promotion IS here (contract, per the same ruling):
 *   lifecycle -> 'confirmed', written through store.replaceLedgerRow, the
 *   sanctioned contract-checked gated surface. attested stays FALSE: the
 *   machine confirms, only the owner attests. Confirmed-and-unattested is a
 *   pre-existing legal state (baseline carried 35 such rows). Reject/correct
 *   through resolve_assumption still applies. Every flip emits a
 *   status-decision audit row naming the rule and evidence. Reversible.
 *
 * Subcommands: measure | apply
 * DATA SAFETY: append-only ledger except replaceLedgerRow state stamps;
 * refuse apply without same-day backup; old-mm_* read-only inputs.
 */
const crypto = require('crypto');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.MM_DB_NAME || 'mm_memory_test';
const USER_ID = '69c70b7181925eb70b6ad7aa';
const BACKUP_ROOT = '/Users/erik/proj/.backups';
const CONTAIN_BAR = 0.6;

const fs = require('fs');
const path = require('path');

// ── charter tokenizer (verbatim production-semantics copy) ─────────────────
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
  // len(qt & lt) / min(len qt, len lt), same denominator choice as sizing
  const inter = [...a].filter((x) => b.has(x)).length;
  const mn = Math.min(a.size, b.size);
  return mn === 0 ? 0 : inter / mn;
}

function auditId(rowId, rule) {
  return crypto.createHash('md5').update(`mm179_auto|${rule}|${rowId}`).digest('hex');
}

async function main(argv) {
  const cmd = argv[0];
  if (!['measure', 'apply'].includes(cmd)) {
    console.error('usage: mm179-autoconfirm.js measure | apply');
    process.exit(2);
  }
  if (cmd === 'apply') {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const hits = fs.readdirSync(BACKUP_ROOT).filter((n) => n.includes(DB_NAME) && n.includes(day));
    if (!hits.length)
      throw new Error(`apply refused: no same-day backup of ${DB_NAME} under ${BACKUP_ROOT}`);
    console.log(`backup gate: ${hits.sort().pop()}`);
  }

  const { MongoClient } = require(
    require.resolve('mongodb', { paths: [__dirname, path.join(__dirname, '..', '..')] }),
  );
  const { createStore } = require(path.join(__dirname, '..', 'product-b', 'store.js'));
  const { mm140SubjectKey } = require(path.join(__dirname, '..', 'product-b', 'ingest-loop.js'));
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  try {
    const survivors = await db
      .collection('old-mm_ledger')
      .find({ conv: 'seed:charter', kind: null, lifecycle: 'confirmed' })
      .toArray();
    if (survivors.length !== 22) throw new Error(`archive drifted: ${survivors.length} survivors`);
    const charterTok = survivors.map((s) => ({ id: s.id, t: toks(s.lesson) }));

    const all = await db.collection('mm_ledger').find({ userId: USER_ID }).toArray();
    const lessons = all.filter(
      (r) => r.kind === undefined && r.lesson !== undefined && r.lifecycle !== 'tombstone',
    );
    const live = lessons.filter((r) => r.lifecycle !== 'confirmed'); // assumption-class incl. legacy no-stamp

    // RULE-2 groups over ALL live+tombstone-filtered lessons (counting uses
    // every real conversation, promotion targets only assumption-class).
    const groups = new Map();
    for (const r of lessons) {
      let k;
      try {
        k = mm140SubjectKey(r);
      } catch (_) {
        continue;
      }
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    const rule2 = [];
    for (const [, rows] of groups) {
      const convs = new Set(
        rows.map((r) => r.conv).filter((c) => c && !String(c).startsWith('seed:')),
      );
      if (convs.size < 2) continue;
      for (const r of rows) {
        if (r.lifecycle !== 'confirmed') rule2.push({ row: r, convs: convs.size });
      }
    }

    // RULE-1: containment either direction >= bar.
    const rule1 = [];
    const rule2Ids = new Set(rule2.map((p) => String(p.row._id)));
    for (const r of live) {
      if (rule2Ids.has(String(r._id))) continue; // rule-2 wins, keep reasons exclusive
      const rt = toks(r.lesson);
      if (!rt.size) continue;
      let best = { score: 0, sid: null };
      for (const c of charterTok) {
        const s = Math.max(contain(rt, c.t), contain(c.t, rt));
        if (s > best.score) best = { score: s, sid: c.id };
      }
      if (best.score >= CONTAIN_BAR) rule1.push({ row: r, score: best.score, sid: best.sid });
    }

    console.log(
      `corpus: ${lessons.length} live lesson rows (${live.length} assumption-class) | rule-2 candidates=${rule2.length} | rule-1 candidates=${rule1.length}`,
    );
    const sample = (arr, n) =>
      arr
        .slice(0, n)
        .forEach((p) =>
          console.log(
            `   [${p.convs ? `R2 convs=${p.convs}` : `R1 contain=${p.score.toFixed(2)} seed=${p.sid}`}] ${String(p.row.lesson).slice(0, 90)}`,
          ),
        );
    sample(rule2, 8);
    sample(rule1, 8);

    if (cmd === 'measure') {
      console.log('measure done; nothing written.');
      return;
    }

    const store = createStore({ connectionString: URI, dbName: DB_NAME });
    if (typeof store.init === 'function') await store.init();
    const todayIso = new Date().toISOString().slice(0, 10);
    const touchedSlugs = new Set();
    let flips = 0;
    const emit = async (row, whyBase) => {
      const upd = Object.assign({}, row);
      delete upd._id;
      delete upd.userId;
      upd.lifecycle = 'confirmed';
      await store.replaceLedgerRow(USER_ID, upd);
      const audit = {
        id: auditId(row.id, whyBase.rule),
        kind: 'status-decision',
        fact_id: row.id,
        why: `MM-179 auto-confirm ${whyBase.text} (owner ruling 2026-12-27)`,
        source: 'mm179-sweep',
        slug: (row.entity && row.entity.slug) || null,
        date: todayIso,
        conv: 'auto:mm179',
      };
      await store.appendRow(USER_ID, audit);
      if (audit.slug) touchedSlugs.add(audit.slug);
      flips++;
    };
    for (const p of rule2.concat(rule1)) {
      const whyText = p.convs
        ? `rule-2 two-conversation corroboration across ${p.convs} distinct conversations`
        : `rule-1 charter alignment contain=${p.score.toFixed(2)} vs survivor ${p.sid}`;
      await emit(p.row, { rule: p.convs ? 'r2' : 'r1', text: whyText });
    }
    console.log(`promoted ${flips} rows to confirmed (attested untouched=false)`);

    // Republish touched pages once so page-level lifecycle stamps follow the
    // rows (republishPage derives the stamp from member rows). Embeddings
    // ride best-effort exactly like production.
    const { createSemanticLeg } = require(path.join(__dirname, '..', 'product-b', 'embeddings.js'));
    let embedder = null;
    try {
      const leg = createSemanticLeg({
        db: store.db(),
        appConfig: {
          memory: {
            mm: {
              enabled: true,
              connectionString: URI,
              dbName: DB_NAME,
              embeddings: { enabled: true, baseUrl: 'http://127.0.0.1:9000/v1' },
            },
          },
        },
      });
      embedder = leg ? leg.embedder : null;
    } catch (e) {
      console.error(`embedder unavailable, pages publish vectorless: ${e.message}`);
    }
    const { republishPage } = require(path.join(__dirname, '..', 'product-b', 'republish.js'));
    for (const slug of touchedSlugs) await republishPage(store, USER_ID, slug, embedder);
    console.log(`republished ${touchedSlugs.size} pages`);
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  });
}
module.exports = { contain, toks, auditId };
