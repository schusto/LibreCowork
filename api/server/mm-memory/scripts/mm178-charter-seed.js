#!/usr/bin/env node
'use strict';
/**
 * mm178-charter-seed.js — Route B scripted charter seeding (card MM-178).
 *
 * Appends owner-dispositioned charter statements as CONTRACT-VALID lesson
 * rows into the live store, then surgically republishes their pages WITH
 * embeddings (one pass per touched slug at the end, per the standing rule).
 *
 * HONESTY CONTRACT (card-binding, enforced structurally below):
 *   lifecycle 'assumption' + attested:false ALWAYS. This tool cannot attest:
 *   resolve.js verifies quotes against LibreChat user turns of the row's own
 *   conv, and 'seed:mm178' has no transcript - by design. Owner elevation
 *   happens ONLY through the real review UI. The test suite pins this:
 *   a variant that stamps attestation fails the named assertion
 *   SEEDER-NEVER-ATTESTS.
 *   provenance {type:'user', name:'charter seed <date>'} is honest here
 *   because the owner chose seeding explicitly per row (owner ruling
 *   2026-12-26: "All of these are confirmed truths. They should be part of
 *   the mm system, but not be skipped." + rest-default=seed-all).
 *
 * Subcommands:
 *   dry-run                     print the plan, write nothing
 *   apply --ids all|id1,id2     append + republish (short ids from the
 *                               review list = survivor .id field)
 *
 * DATA SAFETY: append-only (no delete/update path exists in this file);
 * refuses to run unless a same-day store backup exists under
 * /Users/erik/proj/.backups (tool: scripts/mm-store-backup.py).
 * Archive collections (old-mm_*) are read-only inputs, never written.
 */

const crypto = require('crypto');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.MM_DB_NAME || 'mm_memory_test';
const USER_ID = '69c70b7181925eb70b6ad7aa';
const ARCHIVE_COL = 'old-mm_ledger';
const CONV_NS = 'seed:mm178'; // distinct greppable namespace (handover spec)
const OP_DATE = '2026-12-26'; // owner disposition date, stamped into provenance
const BACKUP_ROOT = '/Users/erik/proj/.backups';

const fs = require('fs');
const path = require('path');

// ── pure builders (exported; the test suite runs these without any db) ──────

function seedRowId(oldId) {
  return crypto.createHash('md5').update(`charter_seed|${oldId}`).digest('hex');
}
function auditRowId(oldId) {
  return crypto.createHash('md5').update(`charter_seed_audit|${oldId}`).digest('hex');
}

/** Copy the survivor entity minus hash-noise / stale fields; contract shape. */
function cleanEntity(entity) {
  const e = entity && typeof entity === 'object' ? { ...entity } : {};
  delete e.supersedes; // archive-lineage noise: the live resolver owns lineage
  if (!e.slug) throw new Error('cleanEntity: survivor carries no slug');
  // Contract has NO entity.type enum and no consumer branches on its value
  // (measured: mcp-tools only reads LINK types). Copying the survivor value
  // verbatim is the faithful projection; blank gets the neutral fallback
  // because the field is required.
  const out = {
    name: String(e.name || '').slice(0, 200),
    type: typeof e.type === 'string' && e.type.trim() ? e.type : 'topic',
    slug: e.slug,
    scope: e.scope || 'person',
  };
  if (e.subject) out.subject = String(e.subject).slice(0, 200);
  if (Array.isArray(e.keywords) && e.keywords.length) {
    out.keywords = e.keywords.map(String).slice(0, 8);
  }
  return out;
}

/**
 * survivor -> seed lesson row. HARD RULE: the literals below are the only
 * lifecycle/attestation values this function can produce. A future edit that
 * lets either depend on input trips SEEDER-NEVER-ATTESTS in
 * tests/test-mm178-charter-seed.js.
 */
function buildSeedRow(survivor, todayIso) {
  if (!survivor || typeof survivor.lesson !== 'string' || !survivor.id) {
    throw new Error('buildSeedRow: survivor needs { id, lesson }');
  }
  return {
    id: seedRowId(survivor.id),
    conv: CONV_NS,
    date: todayIso,
    entity: cleanEntity(survivor.entity),
    lesson: survivor.lesson,
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'user', name: `charter seed ${OP_DATE}` },
    domain: 'personal', // contract enum; matches all 22 survivors' own value.
    // domain_provenance deliberately ABSENT: its enum admits only
    // scope-inferred / llm-classified (both mean "inferred by a machine"),
    // and every one of the live lesson rows leaves it off. These rows are
    // not inferred at all - owner attribution lives in provenance.name plus
    // the audit row's why.
    valid_from: `${todayIso}T00:00:00Z`,
  };
}

/** Per-seed bookkeeping audit row (MM-178 disposition trail). */
function buildAuditRow(survivor, seedId, todayIso) {
  return {
    id: auditRowId(survivor.id),
    kind: 'status-decision',
    fact_id: seedId,
    why: `MM-178 deliberate charter seed from old-mm_ledger ${survivor.id}`,
    source: 'charter-seed-op',
    slug: cleanEntity(survivor.entity).slug,
    date: todayIso,
    conv: CONV_NS,
  };
}

// ── runner ───────────────────────────────────────────────────────────────────

async function loadSurvivors(db) {
  return db
    .collection(ARCHIVE_COL)
    .find({ conv: 'seed:charter', kind: null, lifecycle: 'confirmed' })
    .toArray();
}

function assertBackupFresh() {
  // Same-day snapshot naming convention of mm-store-backup.py.
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const hits = fs.readdirSync(BACKUP_ROOT).filter((n) => n.includes(DB_NAME) && n.includes(day));
  if (!hits.length) {
    throw new Error(
      `apply refused: no same-day backup of ${DB_NAME} under ${BACKUP_ROOT}. Run scripts/mm-store-backup.py backup first (data-safety gate).`,
    );
  }
  return hits.sort().pop();
}

async function main(argv) {
  const cmd = argv[0];
  if (!['dry-run', 'apply'].includes(cmd)) {
    console.error('usage: mm178-charter-seed.js dry-run | apply --ids all|<csv>');
    process.exit(2);
  }
  const idsFlag = argv.indexOf('--ids');
  let wanted = null;
  if (cmd === 'apply') {
    if (idsFlag < 0 || !argv[idsFlag + 1]) {
      console.error('apply requires --ids all or --ids <short-id-csv>');
      process.exit(2);
    }
    wanted = argv[idsFlag + 1] === 'all' ? 'all' : argv[idsFlag + 1].split(',');
  }
  // Data-safety gate binds the WRITE path; a dry-run touches nothing and is
  // deliberately allowed without a fresh snapshot (so you can inspect plan
  // and clash lines before making the backup).
  if (cmd === 'apply') {
    const backupName = assertBackupFresh();
    console.log(`backup gate: found same-day snapshot ${backupName}`);
  }

  const { MongoClient } = require(
    require.resolve('mongodb', { paths: [__dirname, __dirname + '/../..'] }),
  );
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  try {
    const survivors = await loadSurvivors(db);
    if (survivors.length !== 22)
      throw new Error(`archive drifted: expected 22 survivors, got ${survivors.length}`);
    const pick =
      !wanted || wanted === 'all' ? survivors : survivors.filter((s) => wanted.includes(s.id));
    if (!pick.length) throw new Error('no survivors matched the given short ids');
    const ledger = db.collection('mm_ledger');
    const existingSeeds = await ledger.countDocuments({ conv: CONV_NS });
    if (existingSeeds > 0 && cmd === 'apply') {
      console.error(
        `NOTE: ${existingSeeds} rows already exist under ${CONV_NS}; appendRow dedups by id, replays are safe.`,
      );
    }
    const todayIso = new Date().toISOString().slice(0, 10);
    const plan = [];
    for (const s of pick) {
      const row = buildSeedRow(s, todayIso);
      const audit = buildAuditRow(s, row.id, todayIso);
      const clash = await ledger.findOne({ $or: [{ id: row.id }, { lesson: row.lesson }] });
      plan.push({
        survivor: s.id,
        seedId: row.id,
        slug: row.entity.slug,
        lessonChars: row.lesson.length,
        clash: clash ? `${clash.kind ? 'bookkeeping' : clash.lifecycle}:${clash.id}` : null,
        row,
        audit,
      });
    }
    console.log(
      `${cmd}: ${plan.length} seed row(s), ${new Set(plan.map((p) => p.slug)).size} distinct slug(s)`,
    );
    for (const p of plan) {
      console.log(
        `  ${p.survivor} -> ${p.seedId.slice(0, 12)}… slug=${p.slug}${p.clash ? ` CLASH(live row ${p.clash})` : ''}`,
      );
    }
    if (cmd === 'dry-run') {
      console.log('dry-run done; nothing written.');
      return;
    }

    // Apply: store module enforces contract validation when strict (default).
    const { createStore } = require(path.join(__dirname, '..', 'product-b', 'store.js'));
    const store = createStore({ connectionString: URI, dbName: DB_NAME });
    if (typeof store.init === 'function') await store.init();
    let appended = 0;
    for (const p of plan) {
      await store.appendRow(USER_ID, p.row);
      await store.appendRow(USER_ID, p.audit);
      appended++;
      console.log(`appended ${p.seedId.slice(0, 12)} (+audit)`);
    }

    // Republish every touched slug once, WITH embeddings (mirrors the loop's
    // ensureMmEmbedder posture; embed failures degrade non-fatally inside
    // republishPage, same as production).
    const { createSemanticLeg } = require(path.join(__dirname, '..', 'product-b', 'embeddings.js'));
    const mmCfg = {
      enabled: true,
      connectionString: URI,
      dbName: DB_NAME,
      embeddings: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:9000/v1', // host view of the same endpoint the container reaches via host.docker.internal
      },
    };
    let embedder = null;
    try {
      const leg = createSemanticLeg({ db: store.db(), appConfig: { memory: { mm: mmCfg } } });
      embedder = leg ? leg.embedder : null;
    } catch (e) {
      console.error(
        `semantic leg failed, pages publish WITHOUT vectors (nightly sweep repairs): ${e.message}`,
      );
    }
    const { republishPage } = require(path.join(__dirname, '..', 'product-b', 'republish.js'));
    const slugs = [...new Set(plan.map((p) => p.slug))];
    for (const slug of slugs) {
      const r = await republishPage(store, USER_ID, slug, embedder);
      console.log(
        `republished ${slug}: ${r && r.fact_count != null ? `${r.fact_count} facts` : JSON.stringify(r && r.status)}`,
      );
    }

    // Post-check: chain equality over the seeded slugs (pages == embeddings).
    const pageCount = await db
      .collection('mm_pages')
      .countDocuments({ userId: USER_ID, slug: { $in: slugs } });
    const embCount = await db
      .collection('mm_embeddings')
      .countDocuments({ userId: USER_ID, slug: { $in: slugs } });
    console.log(
      `post-check seeded slugs: pages=${pageCount}/${slugs.length} embeddings=${embCount}/${slugs.length}`,
    );
    console.log(
      `APPLIED ${appended} seed row(s). Next step (OWNER, sanctioned only): elevate in the review UI.`,
    );
  } finally {
    await client.close();
  }
}

module.exports = { seedRowId, auditRowId, cleanEntity, buildSeedRow, buildAuditRow, CONV_NS };

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  });
}
