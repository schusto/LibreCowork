#!/usr/bin/env node
'use strict';
// mm141-audit.js — MM-141 Layer 0: the read-only audit of the live MM store.
//
// DRY-RUN BY CONSTRUCTION: this script opens a MongoDB connection and issues
// ONLY find()/countDocuments()/distinct() queries. It never calls updateOne,
// insertOne, deleteOne, updateMany, deleteMany, replaceOne, bulkWrite,
// createIndexes, drop or any other write surface — on ANY database. The
// driver handle is closed at the end.
//
// Reports (card MM-141, handover 2026-12-18-mm-resolver-sink-handover.md):
//   (a) every see_also edge target slug across all page projections that has
//       no page projection of its own (count + list, capped at 50 printed);
//   (b) every page with >= 8 facts and its ledger row count (sink flag);
//   (c) assumption groups under exact-text grouping vs subject-key grouping
//       (how many groups would merge, how many sources each would gain);
//   (d) a sample (up to 20) of rows whose quote does not appear in their
//       conversation transcript (LibreChat messages, read-only). When the
//       transcript lookup is impractical the section reports what was tried
//       and skips honestly (no fabricated numbers).
//
// Usage:
//   node api/server/mm-memory/product-b/mm141-audit.js \
//     [--uri mongodb://127.0.0.1:27017] [--db mm_memory_test] \
//     [--librechat-db LibreChat] [--user default] [--json]
//
// Exit: 0 = audit completed, 1 = fatal error.

const path = require('path');

const PRODUCT_B_DIR = __dirname;
const CORE_DIR = path.resolve(PRODUCT_B_DIR, '..', 'core');
const { resolveSlug } = require(path.join(CORE_DIR, 'alias.js'));

// ── CLI ─────────────────────────────────────────────────────────────────────
function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const URI = arg('uri', process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017');
const DB = arg('db', process.env.MM_AUDIT_DB || 'mm_memory_test');
const LIBRECHAT_DB = arg('librechat-db', process.env.MM_LIBRECHAT_DB || 'LibreChat');
const USER = arg('user', null); // null = audit EVERY userId in the store
const AS_JSON = process.argv.includes('--json');

// ── semantics reused from the codebase (no duplication) ─────────────────────
// mm140SubjectKey: the provenance pattern (product-b/ingest-loop.js ~L255).
// Re-implemented here (the audit is standalone; ingest-loop.js pulls the
// whole ingestion stack) with a parity check against the live module below.
function subjectKey(row) {
  const e = (row && row.entity) || {};
  const subject = String(e.subject || '').trim();
  if (subject) return subject.toLowerCase();
  const name = String(e.name || '').trim();
  return name ? name.toLowerCase() : null;
}

// Visible text of a LibreChat message, same extraction as product-b/ingest.js
// messageText() (content[] text parts joined, falling back to `text`).
function messageText(m) {
  if (Array.isArray(m.content)) {
    const joined = m.content
      .filter((p) => p && p.type === 'text')
      .map((p) => (typeof p.text === 'string' ? p.text : String((p.text && p.text.value) || '')))
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  return (typeof m.text === 'string' ? m.text : '').trim();
}

// NFC-normalized containment check (the quote gate is NFC-based, MM-107).
function quoteInTranscript(quote, transcript) {
  const q = String(quote || '')
    .normalize('NFC')
    .trim();
  if (!q) return true; // no quote: nothing to verify
  return transcript.normalize('NFC').includes(q);
}

// Parity check: the local subjectKey must equal the live mm140SubjectKey
// semantics. ingest-loop.js does not export mm140SubjectKey, so parity is
// asserted behaviourally on a few synthetic rows (documented limitation).
function parityCheck() {
  const samples = [
    { entity: { subject: 'Erik', name: 'erik-schumann' } },
    { entity: { name: 'Johanna' } },
    { entity: {} },
    { entity: { subject: '  ', name: '  X  ' } },
  ];
  const expected = ['erik', 'johanna', null, 'x'];
  return samples.every((r, i) => subjectKey(r) === expected[i]);
}

async function main() {
  // Driver resolution: same candidate pattern as product-b/store.js
  // resolveDriverPath (env override, container NODE_PATH, repo installs).
  const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
  const { MongoClient } = require(storeMod.resolveDriverPath());
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB);
  const libDb = client.db(LIBRECHAT_DB);

  const report = {
    meta: {
      card: 'MM-141',
      generated: new Date().toISOString(),
      uri: URI.replace(/\/\/[^@]+@/, '//***@'), // never print credentials
      db: DB,
      librechat_db: LIBRECHAT_DB,
      user: USER,
      read_only: true,
      subject_key_parity_ok: parityCheck(),
    },
  };

  // One ledger read, reused by every section (same snapshot semantics as the
  // production projection paths: store.listRows(userId, {})).
  const userFilter = USER ? { userId: USER } : {};
  const rows = await db.collection('mm_ledger').find(userFilter).sort({ date: 1, id: 1 }).toArray();
  const pages = await db.collection('mm_pages').find(userFilter).sort({ slug: 1 }).toArray();
  const strip = (d) => {
    const o = Object.assign({}, d);
    delete o._id;
    return o;
  };
  const cleanRows = rows.map(strip);
  const cleanPages = pages.map(strip);
  report.meta.ledger_rows = cleanRows.length;
  report.meta.pages = cleanPages.length;
  if (!USER) {
    const byUser = {};
    for (const r of cleanRows) byUser[r.userId] = (byUser[r.userId] || 0) + 1;
    const pagesByUser = {};
    for (const p of cleanPages) pagesByUser[p.userId] = (pagesByUser[p.userId] || 0) + 1;
    report.meta.rows_by_user = byUser;
    report.meta.pages_by_user = pagesByUser;
  }

  // Slugs are per-user in this store (pages/rows are userId-scoped), so the
  // validity sets are keyed by userId.
  const pageSlugsByUser = new Map();
  for (const p of cleanPages) {
    if (!pageSlugsByUser.has(p.userId)) pageSlugsByUser.set(p.userId, new Set());
    pageSlugsByUser.get(p.userId).add(p.slug);
  }
  // "Live" ledger rows for a slug: any row (lesson OR edge) carrying the
  // slug, excluding tombstoned/forgotten/superseded rows (the projection
  // treats those as dead: republish.js live filter).
  const liveRowSlugsByUser = new Map();
  for (const r of cleanRows) {
    if (
      !r.entity ||
      !r.entity.slug ||
      r.lifecycle === 'tombstone' ||
      r.lifecycle === 'forgotten' ||
      r.lifecycle === 'superseded'
    )
      continue;
    if (!liveRowSlugsByUser.has(r.userId)) liveRowSlugsByUser.set(r.userId, new Set());
    liveRowSlugsByUser.get(r.userId).add(r.entity.slug);
  }

  // ── (a) dangling see_also edges ───────────────────────────────────────────
  {
    const dangling = []; // { fromSlug, type, to, why }
    let totalEdges = 0;
    for (const p of cleanPages) {
      for (const l of p.see_also || []) {
        if (!l || !l.to) continue;
        if (l.type !== 'related' && l.type !== 'cooccur') continue; // supersede edges are identity, not page links
        totalEdges++;
        // MM-67/MM-141 validity: the target resolves through live alias
        // verdicts, then needs a page projection OR live ledger rows, both
        // scoped to the edge's userId (the projection paths are per-user).
        const userRows = cleanRows.filter((r) => r.userId === p.userId);
        const canon = resolveSlug(userRows, l.to);
        const hasPage = (pageSlugsByUser.get(p.userId) || new Set()).has(canon);
        const hasLiveRows = (liveRowSlugsByUser.get(p.userId) || new Set()).has(canon);
        if (!hasPage && !hasLiveRows) {
          dangling.push({ from: p.slug, type: l.type, to: l.to, why: l.why || null });
        }
      }
    }
    const byTarget = {};
    for (const d of dangling) byTarget[d.to] = (byTarget[d.to] || 0) + 1;
    report.a_dangling_edges = {
      total_related_cooccur_edges: totalEdges,
      dangling_edge_count: dangling.length,
      distinct_dangling_targets: Object.keys(byTarget).length,
      targets: Object.entries(byTarget)
        .sort((x, y) => y[1] - x[1])
        .map(([slug, count]) => ({ slug, edges: count })),
      sample_edges_capped_50: dangling.slice(0, 50),
    };
  }

  // ── (b) sink pages: >= 8 facts ────────────────────────────────────────────
  {
    const sinks = [];
    for (const p of cleanPages) {
      const factCount = Array.isArray(p.facts) ? p.facts.length : 0;
      if (factCount < 8) continue;
      const slug = p.slug;
      const scopedRows = cleanRows.filter(
        (r) => r.userId === p.userId && r.entity && r.entity.slug === slug,
      );
      const liveScoped = scopedRows.filter(
        (r) =>
          r.kind === undefined &&
          r.lifecycle !== 'tombstone' &&
          r.lifecycle !== 'forgotten' &&
          r.lifecycle !== 'superseded',
      );
      const convs = new Set(liveScoped.map((r) => r.conv).filter(Boolean));
      sinks.push({
        slug,
        facts: factCount,
        ledger_rows: scopedRows.length,
        live_lesson_rows: liveScoped.length,
        distinct_convs: convs.size,
        lifecycle: p.lifecycle || null,
      });
    }
    sinks.sort((x, y) => y.facts - x.facts);
    report.b_sink_pages = { threshold: 8, count: sinks.length, pages: sinks };
  }

  // ── (c) assumption grouping: exact text vs subject key ────────────────────
  {
    // The MM-118/MM-120/MM-122 filters, in their current order (mcp-tools.js
    // listAssumptions): assumption classification (no lifecycle filter),
    // then slug filter (n/a here: whole store), then domain filter (n/a).
    const allAssumptionRows = cleanRows.filter((r) => {
      if (r.kind !== undefined || !r.lesson) return false;
      const lc = r.lifecycle;
      if (lc === 'confirmed' || lc === 'tombstone' || lc === 'superseded') return false;
      if (lc !== undefined && lc !== 'assumption') return false;
      return true;
    });
    // Grouping is per-user in production (listAssumptions is userId-scoped),
    // so groups never cross users; run the comparison per userId.
    const userIds = [...new Set(allAssumptionRows.map((r) => r.userId))].sort();
    const perUser = {};
    let totals = {
      assumption_rows: 0,
      exact_text_groups: 0,
      exact_groups_with_multiple_rows: 0,
      exact_groups_ready_two_source: 0,
      subject_key_groups: 0,
      subject_groups_with_multiple_rows: 0,
      subject_groups_ready_two_source: 0,
      groups_gained_from_merging: 0,
      newly_promotable_groups: 0,
    };
    const allMerges = [];
    for (const userId of userIds) {
      const assumptionRows = allAssumptionRows.filter((r) => r.userId === userId);

      const exactGroups = new Map(); // lowercased lesson -> { convs:Set }
      const subjectGroups = new Map(); // subject key -> { convs:Set, texts:Map }
      for (const r of assumptionRows) {
        const text = String(r.lesson).toLowerCase();
        if (!exactGroups.has(text)) exactGroups.set(text, { convs: new Set(), rows: 0 });
        const eg = exactGroups.get(text);
        eg.rows++;
        if (r.conv) eg.convs.add(r.conv);

        const key = subjectKey(r);
        if (!key) continue; // subjectless rows never merge (conservative)
        if (!subjectGroups.has(key))
          subjectGroups.set(key, { convs: new Set(), rows: 0, texts: new Map() });
        const sg = subjectGroups.get(key);
        sg.rows++;
        if (r.conv) sg.convs.add(r.conv);
        if (!sg.texts.has(text)) sg.texts.set(text, new Set());
        if (r.conv) sg.texts.get(text).add(r.conv);
      }

      // Multi-row exact groups (same text seen repeatedly): the current
      // two-source rule CAN fire on these.
      const exactMulti = [...exactGroups.values()].filter((g) => g.rows > 1);
      const exactPromotable = [...exactGroups.values()].filter((g) => g.convs.size >= 2).length;

      // Subject-key grouping: merges, and how sources change per merged group.
      const subjectMulti = [...subjectGroups.values()].filter((g) => g.rows > 1);
      const merges = subjectMulti
        .map((g) => ({
          subject_key: [...subjectGroups.entries()].find(([, v]) => v === g)[0],
          rows: g.rows,
          distinct_texts: g.texts.size,
          distinct_convs: g.convs.size,
          // sources gained vs the largest single exact-text subgroup
          conv_gain_vs_largest_text_group:
            g.convs.size - Math.max(...[...g.texts.values()].map((s) => s.size)),
        }))
        .sort((x, y) => y.rows - x.rows);
      const subjectPromotable = [...subjectGroups.values()].filter((g) => g.convs.size >= 2).length;

      for (const m of merges) allMerges.push({ user: userId, ...m });
      totals.assumption_rows += assumptionRows.length;
      totals.exact_text_groups += exactGroups.size;
      totals.exact_groups_with_multiple_rows += exactMulti.length;
      totals.exact_groups_ready_two_source += exactPromotable;
      totals.subject_key_groups += subjectGroups.size;
      totals.subject_groups_with_multiple_rows += subjectMulti.length;
      totals.subject_groups_ready_two_source += subjectPromotable;
      totals.groups_gained_from_merging += exactGroups.size - subjectGroups.size;
      totals.newly_promotable_groups += subjectPromotable - exactPromotable;
      perUser[userId] = {
        assumption_rows: assumptionRows.length,
        exact_text_groups: exactGroups.size,
        exact_groups_ready_two_source: exactPromotable,
        subject_key_groups: subjectGroups.size,
        subject_groups_ready_two_source: subjectPromotable,
        newly_promotable_groups: subjectPromotable - exactPromotable,
      };
    }
    allMerges.sort((x, y) => y.rows - x.rows);
    report.c_assumption_grouping = {
      ...totals,
      per_user: perUser,
      // The headline number: groups that are NOT two-source-ready under
      // exact text but WOULD be under subject-key grouping.
      top_merges_capped_50: allMerges.slice(0, 50),
    };
  }

  // ── (d) quote-vs-transcript sample ────────────────────────────────────────
  {
    const quoted = cleanRows.filter((r) => typeof r.quote === 'string' && r.quote.trim());
    const section = {
      rows_with_quotes: quoted.length,
      sampled: 0,
      quote_not_in_transcript: [],
      transcript_unavailable: 0,
      note: null,
    };
    // Deterministic sample: newest 200 quoted rows, check up to 20 misses.
    const sample = quoted.slice(-200);
    const convIds = [...new Set(sample.map((r) => r.conv).filter(Boolean))];
    let messages = [];
    try {
      messages = await libDb
        .collection('messages')
        .find({ conversationId: { $in: convIds } })
        .sort({ createdAt: 1 })
        .toArray();
    } catch (e) {
      section.note = `transcript lookup failed (${e.message}); section skipped honestly`;
      report.d_quote_verification = section;
      report.meta.read_only = true;
      finish(client, report);
      return;
    }
    const byConv = new Map();
    for (const m of messages) {
      if (!byConv.has(m.conversationId)) byConv.set(m.conversationId, []);
      const t = messageText(m);
      if (t) byConv.get(m.conversationId).push(t);
    }
    let checked = 0;
    for (const r of sample) {
      const turns = byConv.get(r.conv);
      if (!turns || !turns.length) {
        section.transcript_unavailable++;
        continue;
      }
      checked++;
      if (!quoteInTranscript(r.quote, turns.join('\n'))) {
        section.quote_not_in_transcript.push({
          row_id: r.id,
          conv: r.conv,
          date: r.date || null,
          slug: (r.entity || {}).slug || null,
          lesson: String(r.lesson || '').slice(0, 120),
          quote: String(r.quote).slice(0, 120),
        });
        if (section.quote_not_in_transcript.length >= 20) break;
      }
    }
    section.sampled = checked;
    section.sample_window = 'newest 200 quoted rows (by date,id); stop after 20 misses';
    report.d_quote_verification = section;
  }

  finish(client, report);
}

function finish(client, report) {
  if (AS_JSON) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report);
  }
  client.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
}

function printHuman(r) {
  const L = [];
  L.push(`MM-141 Layer 0 audit — ${r.meta.generated}`);
  L.push(
    `db=${r.meta.db} librechat=${r.meta.librechat_db} user=${r.meta.user} rows=${r.meta.ledger_rows} pages=${r.meta.pages} subjectKeyParity=${r.meta.subject_key_parity_ok}`,
  );
  const a = r.a_dangling_edges;
  L.push('');
  L.push(`(a) DANGLING see_also EDGES`);
  L.push(`  related/cooccur edges total: ${a.total_related_cooccur_edges}`);
  L.push(`  dangling edge count: ${a.dangling_edge_count}`);
  L.push(`  distinct dangling targets: ${a.distinct_dangling_targets}`);
  for (const t of a.targets.slice(0, 50)) L.push(`    ${t.slug}  (edges: ${t.edges})`);
  if (a.targets.length > 50) L.push(`    ... ${a.targets.length - 50} more targets`);
  const b = r.b_sink_pages;
  L.push('');
  L.push(`(b) SINK PAGES (>= ${b.threshold} facts): ${b.count}`);
  for (const p of b.pages)
    L.push(
      `    ${p.slug}  facts=${p.facts} ledger_rows=${p.ledger_rows} live=${p.live_lesson_rows} convs=${p.distinct_convs} lifecycle=${p.lifecycle}`,
    );
  const c = r.c_assumption_grouping;
  L.push('');
  L.push(`(c) ASSUMPTION GROUPING`);
  L.push(`  assumption rows: ${c.assumption_rows}`);
  L.push(
    `  exact-text groups: ${c.exact_text_groups} (multi-row: ${c.exact_groups_with_multiple_rows}, two-source-ready: ${c.exact_groups_ready_two_source})`,
  );
  L.push(
    `  subject-key groups: ${c.subject_key_groups} (multi-row: ${c.subject_groups_with_multiple_rows}, two-source-ready: ${c.subject_groups_ready_two_source})`,
  );
  L.push(`  groups merged away by subject-key grouping: ${c.groups_gained_from_merging}`);
  L.push(`  NEWLY two-source-ready under subject-key grouping: ${c.newly_promotable_groups}`);
  L.push(`  top merges (capped 50):`);
  for (const m of c.top_merges_capped_50)
    L.push(
      `    ${m.subject_key}  rows=${m.rows} texts=${m.distinct_texts} convs=${m.distinct_convs} conv_gain_vs_largest_text_group=${m.conv_gain_vs_largest_text_group}`,
    );
  const d = r.d_quote_verification;
  L.push('');
  L.push(`(d) QUOTE VERIFICATION`);
  L.push(
    `  rows with quotes: ${d.rows_with_quotes}; sampled: ${d.sampled}; transcript-unavailable: ${d.transcript_unavailable}`,
  );
  if (d.note) L.push(`  NOTE: ${d.note}`);
  L.push(`  quote NOT in transcript (sample, capped 20): ${d.quote_not_in_transcript.length}`);
  for (const m of d.quote_not_in_transcript)
    L.push(
      `    row=${m.row_id} conv=${m.conv} slug=${m.slug} lesson="${m.lesson}" quote="${m.quote}"`,
    );
  console.log(L.join('\n'));
}

main().catch((e) => {
  console.error('mm141-audit fatal:', e.message);
  process.exit(1);
});
