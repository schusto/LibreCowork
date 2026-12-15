'use strict';
/**
 * import-live-state.js — import the LIVE work-graph state into an MM store.
 *
 * Source of truth today: the live markdown ledger + page tree
 * (cowork-data/memory/work-graph-ledger.jsonl + work-graph/*.md). This CLI
 * replays them into the MM Mongo store (mm_ledger + mm_pages) for a given
 * userId, so the review UI has real data on first load and the nightly can
 * refresh incrementally.
 *
 * Idempotent by contract: ledger appendRow is idempotent by (userId, id),
 * pages upsert by (userId, slug). Re-running is free.
 *
 * Usage:
 *   MM_MONGO_DRIVER_PATH=/path/to/mongodb node import-live-state.js \
 *     --ledger <path> --pages <dir> --db <dbName> [--userId <id>] [--dry-run]
 *
 * Defaults: --db mm_memory_test, --userId default (single-user Product B).
 */

const fs = require('fs');
const path = require('path');

const MODULE_ROOT = path.resolve(__dirname, '..');
const { createStore } = require(path.join(MODULE_ROOT, 'product-b', 'store.js'));
const wiki = require(path.join(MODULE_ROOT, 'core', 'wiki-format.js'));

function parseArgs(argv) {
  const args = { db: 'mm_memory_test', userId: 'default', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ledger') args.ledger = argv[++i];
    else if (a === '--pages') args.pages = argv[++i];
    else if (a === '--db') args.db = argv[++i];
    else if (a === '--userId') args.userId = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') {
      args.help = true;
    }
  }
  return args;
}

function loadLedger(ledgerPath) {
  const rows = [];
  const text = fs.readFileSync(ledgerPath, 'utf8');
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      /* skip malformed */
    }
  }
  return rows;
}

/** Normalize a live date to RFC 3339 (the contract's bi-temporal field format).
 *  Live rows store bare ISO dates ("2026-11-28"); the contract requires a full
 *  timestamp. Dates become midnight UTC; values already carrying a time are kept.
 *  Unparseable values are dropped (the field is optional). */
function toRfc3339(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + 'T00:00:00Z';
  if (/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}/.test(s)) {
    // has a time; ensure a timezone suffix so it matches the pattern
    return /([Zz]|[+-]\d{2}:?\d{2})$/.test(s) ? s : s + 'Z';
  }
  return undefined;
}

/** Kinds the contract schema accepts (ledger-row.schema.json bookkeepingRow).
 *  MM-67 added 'alias' + 'alias_revoke' to the contract; they are legal now. */
const CONTRACT_KINDS = new Set([
  'supersede',
  'cooccur',
  'link',
  'link_reject',
  'fact_reject',
  'link_invalidate',
  'status-decision',
  'alias',
  'alias_revoke',
]);
/** Live kinds with no contract equivalent yet (none known; kept as a guard). */
const _NON_CONTRACT_KINDS = new Set();

/** True when a live row is a lesson row (no kind, has lesson). */
function isLessonRow(row) {
  return row && !row.kind && typeof row.lesson === 'string';
}

/** Map a live ledger row to a contract LedgerRow (lesson or bookkeeping). */
function toLedgerRow(row) {
  if (!row || !row.id) return null;
  if (row.kind) {
    // typed bookkeeping row
    if (!CONTRACT_KINDS.has(row.kind)) return null; // kind not in contract v1 (alias IS legal since MM-67)
    const out = { id: row.id, kind: row.kind };
    // date is optional in the contract; emit it ONLY when it is a bare ISO
    // date (the contract's isoDate pattern is ^YYYY-MM-DD$). Pass it through
    // raw: a bare undefined key fails BOTH oneOf branches (the validator
    // checks `key in value` before the type check), which would silently
    // drop rows missing a live date (e.g. cooccur rows). MM-69.
    if (typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) out.date = row.date;
    for (const k of [
      'a',
      'an',
      'b',
      'bn',
      'n',
      'conv',
      'why',
      'from',
      'to',
      'slug',
      'source',
      'old',
      'new',
      'reason',
    ]) {
      if (row[k] !== undefined) out[k] = row[k];
    }
    return out;
  }
  if (!isLessonRow(row)) return null;
  // Only fields the contract lessonRow schema declares. Live-only fields
  // (doc_anchor, doc_source, reject_reason, subject) are dropped: the contract
  // is the wire shape; contract v1 IGNORES unknown fields on the wire
  // (forward compatibility, mm-contract-v1.md §2) — producers must not emit them,
  // receivers ignore them. The store validates structure, not unknown-field absence.
  const out = { id: row.id, conv: row.conv, date: row.date, lesson: row.lesson };
  // entity is optional in the lessonRow required list; pass it through only when
  // it is contract-shaped (object with name/type/slug/scope). Live seed rows carry
  // a full entity object; malformed ones are dropped rather than mangled.
  const ent = row.entity;
  // Contract entity requires { name, type, slug, scope }; live rows carry
  // applies_when/keywords/key_files/see_also/supersedes and NO scope.
  // Drop the whole entity rather than emit a contract-invalid row: the
  // validator checks `key in value` before types, so an entity without
  // scope fails BOTH oneOf branches and the row is lost anyway.
  // Scope inference is a separate decision (MM follow-up). MM-69.
  if (ent && typeof ent === 'object' && ent.name && ent.type && ent.slug && ent.scope) {
    out.entity = ent;
  } else if (ent && typeof ent === 'object' && ent.slug) {
    // Mark the row unconvertible so toLedgerRow returns null and the CLI
    // counts it as skipped (no silent oneOf rejection at the store).
    return null;
  }
  if (row.attested !== undefined) out.attested = row.attested;
  if (row.attested_from !== undefined) out.attested_from = row.attested_from;
  // contract lifecycle enum: assumption | confirmed | tombstone | superseded.
  // Live rows also carry 'dismissed' (a rejected assumption); map it to
  // 'tombstone' (the contract's retired state) rather than drop the row.
  const LIFE_MAP = { dismissed: 'tombstone' };
  const lc = row.lifecycle === undefined ? undefined : LIFE_MAP[row.lifecycle] || row.lifecycle;
  if (lc !== undefined) out.lifecycle = lc;
  const vf = toRfc3339(row.valid_from);
  if (vf !== undefined) out.valid_from = vf;
  let ia = toRfc3339(row.invalid_at);
  // contract §5.1: a tombstone row must carry invalid_at. If a row retires
  // (lifecycle tombstone, or a live 'dismissed' mapped to it) without one,
  // stamp it with the row's date so the invariant holds.
  if (out.lifecycle === 'tombstone' && ia === undefined) {
    const d = toRfc3339(row.date);
    ia = d !== undefined ? d : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  if (ia !== undefined) out.invalid_at = ia;
  if (row.quote !== undefined) out.quote = row.quote;
  if (row.context !== undefined) out.context = row.context;
  if (row.strong !== undefined) out.strong = row.strong;
  if (row.tag !== undefined) out.tag = row.tag;
  if (row.title !== undefined) out.title = row.title;
  return out;
}

/** Map a live page (parsed) to a contract PageProjection. */
function toPageProjection(slug, p) {
  // contract facts items require { text }; the live retrospective bullets are the text
  const facts = (p.retrospective || []).filter(Boolean).map((text) => ({ text: String(text) }));
  const seeAlso = (p.seeAlso || []).map((l) => (typeof l === 'string' ? l : l.to)).filter(Boolean);
  // contract status enum is [active, tombstone]; the live lifecycle (assumption/
  // confirmed/tombstone/superseded) is carried in the lifecycle field instead.
  const status = p.lifecycle === 'tombstone' ? 'tombstone' : 'active';
  return {
    slug,
    name: p.name || slug,
    scope: p.scope || 'collaboration',
    facts,
    sources: p.sources || 0,
    fact_count: facts.length,
    front_matter: {
      type: p.type || '',
      updated: p.updated || '',
      status: p.lifecycle || '',
      applies_when: p.appliesWhen || '',
      keywords: p.keywords || [],
    },
    lifecycle: p.lifecycle || 'confirmed',
    status,
    see_also: seeAlso,
    type: p.type || undefined,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.ledger || !args.pages) {
    console.error(
      'usage: node import-live-state.js --ledger <file> --pages <dir> [--db <name>] [--userId <id>] [--dry-run]',
    );
    process.exit(args.help ? 0 : 2);
  }

  const rows = loadLedger(args.ledger);
  const pageFiles = fs.readdirSync(args.pages).filter((f) => f.endsWith('.md'));
  console.log(
    `import: ${rows.length} ledger rows, ${pageFiles.length} pages -> db "${args.db}" as userId "${args.userId}"${args.dryRun ? ' (DRY RUN)' : ''}`,
  );

  if (args.dryRun) {
    let lesson = 0,
      typed = 0,
      skipped = 0;
    for (const r of rows) {
      const mapped = toLedgerRow(r);
      if (!mapped) {
        skipped++;
        continue;
      }
      if (mapped.kind) typed++;
      else lesson++;
    }
    console.log(
      `dry-run: ${lesson} lesson rows, ${typed} typed bookkeeping rows, ${skipped} skipped (non-contract kinds / malformed)`,
    );
    return;
  }

  const store = createStore({
    connectionString: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017',
    dbName: args.db,
  });
  await store.connect();
  await store.init();

  let ledgerOk = 0,
    ledgerSkip = 0,
    pageOk = 0,
    pageSkip = 0;
  for (const r of rows) {
    const mapped = toLedgerRow(r);
    if (!mapped) {
      ledgerSkip++;
      continue;
    }
    try {
      await store.appendRow(args.userId, mapped);
      ledgerOk++;
    } catch (e) {
      ledgerSkip++;
      if (ledgerSkip <= 3) console.error(`  ledger skip ${r && r.id}: ${e.message}`);
    }
  }
  for (const f of pageFiles) {
    const slug = f.replace(/\.md$/, '');
    try {
      const content = fs.readFileSync(path.join(args.pages, f), 'utf8');
      const parsed = wiki.parsePage(content);
      await store.upsertPage(args.userId, toPageProjection(slug, parsed));
      pageOk++;
    } catch (e) {
      pageSkip++;
      if (pageSkip <= 3) console.error(`  page skip ${slug}: ${e.message}`);
    }
  }

  console.log(
    `import done: ledger ${ledgerOk} ok / ${ledgerSkip} skipped, pages ${pageOk} ok / ${pageSkip} skipped`,
  );
  await store.close();
}

if (require.main === module) {
  main().catch((e) => {
    console.error('import failed:', e.message);
    process.exit(1);
  });
}

module.exports = { toLedgerRow, toPageProjection, loadLedger };
