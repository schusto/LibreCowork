#!/usr/bin/env node
'use strict';
/**
 * mm179-autoconfirm.js — operator front-end for the MM-179 auto-confirm
 * sweep. Since the owner ruling "This must be part of every ingestion,
 * rebuild or nightly run" (2026-12-27) the RULES LIVE IN PRODUCT
 * (product-b/autoconfirm.js, wired into the runPass end-block + the rebuild
 * runner); this CLI remains for one-off manual runs and dry measurement. It
 * calls the SAME module - no duplicated logic by design (one implementation,
 * reachable). The original standalone implementation is preserved in git
 * history at commit f6adf2254.
 *
 * Subcommands: measure | apply
 *   measure  candidate counts + samples, writes nothing
 *   apply    flips through the shared sweep (same-day store backup required)
 *
 * Ruling executed verbatim: "Facts that are aligned with the seed knowledge
 * are confirmed. Facts that show up in at least two conversations are
 * confirmed." Rule semantics, exclusions (seed:* namespaces never count as
 * sources), attested-stays-false contract, deterministic audit ids: all in
 * product-b/autoconfirm.js.
 */
const fs = require('fs');
const path = require('path');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.MM_DB_NAME || 'mm_memory_test';
const USER_ID = '69c70b7181925eb70b6ad7aa';
const BACKUP_ROOT = '/Users/erik/proj/.backups';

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
  const { computeCandidates, runAutoConfirmSweep } = require(
    path.join(__dirname, '..', 'product-b', 'autoconfirm.js'),
  );
  const { mm140SubjectKey } = require(path.join(__dirname, '..', 'product-b', 'ingest-loop.js'));

  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  try {
    const store = createStore({ connectionString: URI, dbName: DB_NAME });
    if (typeof store.init === 'function') await store.init();

    if (cmd === 'measure') {
      const survivors = await db
        .collection('old-mm_ledger')
        .find({ conv: 'seed:charter', kind: null, lifecycle: 'confirmed' })
        .toArray();
      const rows = await store.listRows(USER_ID, {});
      const { rule2, rule1, charterSkipped } = computeCandidates(rows, survivors, mm140SubjectKey);
      console.log(
        `corpus: ${rows.filter((r) => r.kind === undefined && r.lesson !== undefined && r.lifecycle !== 'tombstone').length} live lesson rows | rule-2 candidates=${rule2.length} | rule-1 candidates=${rule1.length}${charterSkipped ? ` | charter skipped (${charterSkipped})` : ''}`,
      );
      const sample = (arr, n, fmt) =>
        arr
          .slice(0, n)
          .forEach((p) => console.log(`   [${fmt(p)}] ${String(p.row.lesson).slice(0, 90)}`));
      sample(rule2, 8, (p) => `R2 convs=${p.convs}`);
      sample(rule1, 8, (p) => `R1 contain=${p.score.toFixed(2)} seed=${p.sid}`);
      console.log('measure done; nothing written.');
      return;
    }

    // apply: embedder best-effort, identical posture to the nightly wiring.
    let embedder = null;
    try {
      const { createSemanticLeg } = require(
        path.join(__dirname, '..', 'product-b', 'embeddings.js'),
      );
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
    const r = await runAutoConfirmSweep(store, USER_ID, { embedder });
    console.log(
      `promoted=${r.promoted} audits=${r.audits} republished=${r.republished.length}${r.charterSkipped ? ` charterSkipped=${r.charterSkipped}` : ''}`,
    );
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
