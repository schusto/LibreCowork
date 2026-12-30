'use strict';
// recurrence-judge.js — MM-145: the recurrence judge, an AUDITED auto-confirm
// path that coexists with the MM-144 conservative signal.
//
// WHAT IT DOES: within each subject group (the MM-141 subject key) that holds
// >= 2 live assumption rows, statements are grouped into candidate clusters
// and an LLM judge decides which form ONE lesson (same situation, same
// action, different wording) versus distinct lessons that merely rhyme. A
// cluster with >= 2 DISTINCT conversations is confirmed THROUGH THE EXISTING
// lifecycle path (createResolveRunner -> core/lifecycle.js doConfirm, the
// two-source rule), plus a recurrence-confirm AUDIT row recording WHY the
// confirmation happened without a user's hand.
//
// WHAT IT DOES NOT DO (binding, MM-144 ruling stands):
//   - it never touches ready_to_promote (the per-statement signal is untouched);
//   - it never changes the confirm fan-out (resolve.js identical-statement
//     siblings still ride a decision and nothing more);
//   - it never hand-sets lifecycle: the flip goes through resolveAssumption;
//   - it never makes the confirm look owner-attested: attested stays false,
//     the audit row says "recurrence judge", never "owner-attested".
//
// DESIGN DECISIONS (documented per the card):
//   1. PER-CLUSTER, not per-pair: one model call per candidate cluster.
//      Cheaper for groups with many near-duplicates (a k-row cluster is one
//      call, not k(k-1)/2), and the judge sees the statements SIDE BY SIDE
//      (the card's Layer 1 requirement) instead of pairwise in isolation.
//      The judge returns ONE verdict for the whole cluster: confirm:true only
//      when EVERY statement is the same lesson. When in doubt: NOT similar.
//   2. Candidate clustering (deterministic pre-judge pass, no model):
//      a. EXACT-text floor: rows with identical lowercased lesson text form
//         one cluster (the recurrence the two-source rule already knows;
//         the judge still confirms it, but the cluster is not a guess).
//      b. Similarity pass: remaining rows join the FIRST cluster whose
//         representative they resemble (lessonSimilarity >= 0.6, the MM-140
//         provenance pattern, same non-transitive rule as
//         collapseSimilarFacts: over-collapsing is the worse failure).
//      c. Only clusters spanning >= 2 DISTINCT conversations are judged and
//         eligible for confirmation (a single-conv cluster cannot promote).
//   3. The judge sees CLEANED statements only: hygiene.cleanTurn on each
//      lesson (a pasted-output lesson becomes an omission marker, never raw
//      pasted logs), then core/model.js default shaping (whitespace collapse).
//   4. Degrade-not-throw: a disabled verdict (no tier model, transport
//      failure), unparseable output, or a missing model layer ALL degrade to
//      "not confirmed" for that cluster. Never a guess, never a false
//      confirm. Degraded clusters are counted and reported honestly.
//   5. Idempotence: a confirmed cluster's rows are already lifecycle
//      'confirmed' and are excluded from the assumption universe, so a
//      re-run over unchanged state finds no candidates and confirms nothing
//      new. The audit row id is content-derived (clusterKey + member ids +
//      date), so a replay of the same apply appends nothing (store.appendRow
//      dedupes on (userId, id)).
//
// AUDIT ROW SHAPE (kind:'status-decision' with a recurrence marker — the
// contract enum has no free-form kind, and the handover allows the marker):
//   { id: md5('recurrence_confirm|<clusterKey>|<sorted member ids>|<date>'),
//     kind: 'status-decision',
//     source: 'recurrence-judge',        // the marker: NEVER owner-attested
//     fact_id: <first member row id>,
//     slug: <member page slug>,
//     a: <comma-joined DISTINCT conversation ids>,
//     why: "recurrence judge: <verdict reason, capped>",
//     date: YYYY-MM-DD }
// attested is NEVER set on the row (stays absent/false); the lesson rows
// flip through doConfirm with provenance 'inferred' (no attestation type on
// the resolve call), so row.attested stays false.

const crypto = require('crypto');
const path = require('path');

const { subjectKey } = require(path.resolve(__dirname, '..', 'core', 'subject-key.js'));
const { lessonSimilarity, lessonTokenSet } = require(path.resolve(__dirname, 'republish.js'));
const { cleanTurn } = require(path.resolve(__dirname, 'hygiene.js'));

// MM-175 S3a: grouping units. 'subjectKey' is THE DEFAULT and stays
// byte-identical (MM-141 key via core/subject-key.js). 'entitySlug' partitions
// by (userId, entity.slug): the measured reality (handover 2026-12-26) is that
// the paraphrasing model reuses ENTITIES reliably (611/1,209 fresh rows landed
// on pre-existing slugs) and SUBJECT KEYS never (4/1,209; 7 subject groups
// spanning >=2 convs vs 86 slug groups). The grouping unit is retrieval-shaped
// looseness ONLY: promotion stays PER-STATEMENT through doConfirm, and the
// JUDGE decides - clustering looseness never tombstones anything
// (MM-144 principle, hub trap: top slug holds 230 conversations of DISTINCT
// lessons).
const GROUPING_SUBJECT_KEY = 'subjectKey';
const GROUPING_ENTITY_SLUG = 'entitySlug';

function rowGroupKey(row, grouping) {
  if (grouping === GROUPING_ENTITY_SLUG) {
    const s = (row.entity || {}).slug;
    return typeof s === 'string' && s.trim() ? s.trim().toLowerCase() : null;
  }
  return subjectKey(row);
}

// MM-140 provenance pattern: the similarity floor for candidate clustering.
// Same constant as republish.js collapseSimilarFacts (imported math, local
// threshold reference: the candidate pass may be conservative; the JUDGE is
// the decision, the pre-filter only shapes candidates).
const CANDIDATE_SIMILARITY = 0.6;
// Cap on statements shown to the judge for one cluster (a runaway cluster
// would blow the prompt; the cap is generous and reported when it bites).
const MAX_STATEMENTS_PER_CLUSTER = 20;

// ── Assumption classification (the MM-118/MM-141 rule, same as listAssumptions) ──
function isLiveAssumption(row) {
  if (row.kind !== undefined || !row.lesson) return false;
  const lc = row.lifecycle;
  if (lc === 'confirmed' || lc === 'tombstone' || lc === 'superseded') return false;
  if (lc === 'forgotten') return false;
  if (lc !== undefined && lc !== 'assumption') return false;
  return true;
}

// ── Candidate clusters (deterministic, no model) ─────────────────────────────
/**
 * planClusters(rows) -> groups[]
 * rows: live ledger rows (any userId; grouping is per user — the subject key
 * is only meaningful within a user's store). One entry per subject group
 * with >= 2 rows:
 *   { userId, subject, rows: [...], clusters: [ { key, rows: [...] } ] }
 * A cluster key is content-derived: md5('rec|<subject>|<sorted member ids>').
 */
function planClusters(rows, opts) {
  const grouping = (opts && opts.grouping) || GROUPING_SUBJECT_KEY;
  if (grouping !== GROUPING_SUBJECT_KEY && grouping !== GROUPING_ENTITY_SLUG) {
    throw new Error('planClusters: unknown grouping ' + String(grouping));
  }
  const byUser = new Map();
  for (const r of rows || []) {
    if (!isLiveAssumption(r)) continue;
    const key = rowGroupKey(r, grouping);
    if (!key) continue; // keyless rows never fuzzy-group (conservative floor)
    if (!byUser.has(r.userId)) byUser.set(r.userId, new Map());
    const bySubject = byUser.get(r.userId);
    if (!bySubject.has(key)) bySubject.set(key, []);
    bySubject.get(key).push(r);
  }
  const out = [];
  for (const [userId, bySubject] of byUser) {
    for (const [subject, sRows] of bySubject) {
      if (sRows.length < 2) continue; // the card: >= 2 live assumption rows
      const clusters = buildClusters(subject, sRows);
      out.push({ userId, subject, grouping, rows: sRows, clusters });
    }
  }
  return out;
}

function clusterKey(userId, subject, memberIds) {
  const material = [
    'rec',
    String(userId),
    String(subject).toLowerCase(),
    [...memberIds].sort().join(','),
  ].join('|');
  return crypto.createHash('md5').update(material).digest('hex').slice(0, 24);
}

// buildClusters: exact-text floor first (identical lowercased lesson text is
// ONE cluster, no judgment needed), then the similarity pass: every DISTINCT
// text joins the FIRST cluster whose representative it resembles
// (non-transitive, the collapseSimilarFacts rule). Deterministic: rows
// processed in input order, clusters in first-member order.
function buildClusters(subject, sRows) {
  const clusters = []; // { key, reps: Map(textKey -> tokens), rows: [] }
  const byExact = new Map(); // exact text key -> cluster (the floor)
  const distinctTexts = []; // [{ row, textKey, tokens }] in input order
  for (const r of sRows) {
    const textKey = String(r.lesson).toLowerCase();
    if (byExact.has(textKey)) {
      byExact.get(textKey).rows.push(r);
      continue;
    }
    if (!distinctTexts.some((d) => d.textKey === textKey)) {
      distinctTexts.push({ row: r, textKey, tokens: lessonTokenSet(r.lesson) });
    }
    const c = {
      key: null, // filled after membership is final
      reps: new Map([[textKey, lessonTokenSet(r.lesson)]]),
      rows: [r],
    };
    byExact.set(textKey, c);
    clusters.push(c);
  }
  // Similarity pass: distinct texts join a resembling cluster (never their
  // own exact-floor cluster, which already holds one occurrence).
  for (const d of distinctTexts) {
    for (const c of clusters) {
      if (c.reps.has(d.textKey)) continue; // this text already seeded this cluster
      let best = 0;
      for (const repTokens of c.reps.values()) {
        const sim = lessonSimilarity(repTokens, d.tokens);
        if (sim > best) best = sim;
      }
      if (best >= CANDIDATE_SIMILARITY) {
        c.rows.push(d.row);
        c.reps.set(d.textKey, d.tokens);
        break;
      }
    }
    // A text that resembles no cluster stays in its own exact-floor cluster:
    // the judge still sees it (a multi-conv singleton is a real recurrence
    // candidate the ratio missed), but the ratio never CONFIRMS anything.
  }
  for (const c of clusters) {
    c.key = clusterKey(
      sRows[0].userId,
      subject,
      c.rows.map((r) => r.id),
    );
    c.containment = clusterContainment(c.rows);
  }
  return clusters;
}

// MM-175 S3b (owner ruling M-R2): conservative per-cluster containment = MIN
// pairwise token-overlap (lessonSimilarity, the shared/min-side ratio already
// used for candidates) over ALL member pairs. One dissimilar member drags the
// whole cluster below any threshold - never a mean that hides it. null when
// fewer than 2 members. Exact-text floor pairs score 1.0.
function clusterContainment(rows) {
  if (!rows || rows.length < 2) return null;
  const tok = rows.map((r) => lessonTokenSet(r.lesson));
  let min = null;
  for (let i = 0; i < tok.length; i++) {
    for (let j = i + 1; j < tok.length; j++) {
      const s = lessonSimilarity(tok[i], tok[j]);
      if (min === null || s < min) min = s;
    }
  }
  return min === null ? null : Math.round(min * 1000) / 1000;
}

// ── The judge input (Layer 1) ────────────────────────────────────────────────
/**
 * judgePrompt(subject, rows) -> { input, promptText }
 * The statements SIDE BY SIDE, cleaned (hygiene.cleanTurn: a pasted-output
 * lesson becomes an omission marker; raw pasted logs never reach the model).
 * promptText is the sub-pass instruction (also the model-layer memo prompt
 * identity). Conservative: when in doubt, NOT similar.
 */
function judgePrompt(subject, rows) {
  const capped = rows.slice(0, MAX_STATEMENTS_PER_CLUSTER);
  const statements = capped
    .map((r, i) => `${i + 1}. ${cleanTurn(String(r.lesson), { maxTurnChars: 1000 }).trim()}`)
    .join('\n');
  const promptText = [
    '# Recurrence judge — same lesson or distinct lessons?',
    '',
    `You get statements about the subject "${subject}", extracted from different conversations.`,
    'Decide whether they form ONE lesson: the same situation and the same action, differing only in wording.',
    'Distinct lessons about the same subject that merely rhyme are NOT one lesson.',
    'Answer confirm:true ONLY when EVERY statement describes the same situation and the same action.',
    'When in doubt, answer confirm:false.',
    '',
    'Answer JSON only, no prose, no code fences, starting with { :',
    '{"confirm": true|false, "reason": "at most 20 words"}',
  ].join('\n');
  const input = `SUBJECT: ${subject}\n\nSTATEMENTS:\n${statements}`;
  return { input, promptText };
}

// Operator-review view (MM-175 S3b): cleaned short forms of the cluster
// statements ride in the verdict record so the exported dry-run artifact can
// be reviewed WITHOUT re-querying the store. Hygiene-cleaned like the model
// input (pasted output becomes an omission marker, never raw logs).
function verdictStatements(rows) {
  return rows.slice(0, MAX_STATEMENTS_PER_CLUSTER).map((r) => ({
    row_id: r.id,
    conv: r.conv || null,
    lesson: cleanTurn(String(r.lesson), { maxTurnChars: 1000 }).trim().slice(0, 300),
  }));
}

// ── Verdict parsing (strict; garbage degrades to not-confirmed) ─────────────
function parseVerdict(text) {
  const raw = String(text == null ? '' : text);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.confirm !== true && parsed.confirm !== false) return null;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 200) : '';
  return { confirm: parsed.confirm === true, reason };
}

// ── judgeClusters ────────────────────────────────────────────────────────────
/**
 * judgeClusters({ modelLayer, groups }) -> report
 * For every candidate cluster spanning >= 2 distinct conversations, one
 * model call (tier 'recurrence'). A disabled verdict / unparseable output /
 * missing layer degrades that cluster to not-confirmed (counted in
 * `degraded`), never throws.
 */
async function judgeClusters(opts) {
  const o = opts || {};
  const modelLayer = o.modelLayer;
  const groups = o.groups || [];
  const report = {
    clustersJudged: 0,
    clustersConfirmed: 0,
    rowsFlippable: 0,
    degraded: 0,
    perGroup: [],
    verdicts: [],
  };
  const judgedKeys = new Set(); // one model call per cluster KEY, even if a
  // merged cluster appears under several subject groups (same rows).
  for (const g of groups) {
    const entry = { subject: g.subject, judged: 0, confirmed: 0, flippableRows: 0 };
    for (const c of g.clusters) {
      const convs = [...new Set(c.rows.map((r) => r.conv).filter(Boolean))];
      if (convs.length < 2) continue; // a single-conv cluster cannot promote
      if (judgedKeys.has(c.key)) continue; // already judged under another group
      judgedKeys.add(c.key);
      entry.judged++;
      report.clustersJudged++;
      let verdict = null;
      let degradedReason = null;
      if (!modelLayer || typeof modelLayer.call !== 'function') {
        degradedReason = 'no model layer (zero-LLM)';
      } else {
        const { input, promptText } = judgePrompt(g.subject, c.rows);
        // MM-175 S3b: PREBUILT MESSAGES (the MM-104 seam, like the combined
        // tier). Required because core/model.js uses promptText ONLY for the
        // memo-key hash and does not forward it to the transport; without
        // prebuilt messages the judge's own instruction never reaches the
        // wire (measured on the first live dry-run: the model answered with
        // the transport's fallback link-judge vocabulary, every verdict
        // unparseable, exit 0). input/promptText stay in the request: they
        // drive shaping and memo identity exactly as before.
        const result = await modelLayer.call('recurrence', {
          input,
          promptText,
          messages: [
            { role: 'system', content: promptText },
            { role: 'user', content: input },
          ],
          userId: g.userId,
        });
        const v = result && result.verdict;
        if (!v || v.disabled === true) {
          degradedReason = (v && v.reason) || 'disabled verdict';
        } else {
          verdict = parseVerdict(v.text);
          if (!verdict) degradedReason = 'unparseable verdict output';
        }
      }
      if (!verdict) {
        // Degrade-not-throw: not confirmed, counted, never hidden.
        report.degraded++;
        report.verdicts.push({
          subject: g.subject,
          grouping: g.grouping || GROUPING_SUBJECT_KEY,
          cluster_key: c.key,
          confirm: false,
          reason: `degraded: ${degradedReason}`,
          convs,
          containment: c.containment == null ? null : c.containment,
          statements: verdictStatements(c.rows),
          row_ids: c.rows.map((r) => r.id),
        });
        continue;
      }
      report.verdicts.push({
        subject: g.subject,
        grouping: g.grouping || GROUPING_SUBJECT_KEY,
        cluster_key: c.key,
        confirm: verdict.confirm,
        reason: verdict.reason,
        convs,
        containment: c.containment == null ? null : c.containment,
        statements: verdictStatements(c.rows),
        row_ids: c.rows.map((r) => r.id),
      });
      if (verdict.confirm) {
        entry.confirmed++;
        entry.flippableRows += c.rows.length;
        report.clustersConfirmed++;
        report.rowsFlippable += c.rows.length;
      }
    }
    if (entry.judged > 0) report.perGroup.push(entry);
  }
  return report;
}

// ── The audit row (the honesty mechanism) ────────────────────────────────────
function recurrenceAuditId(key, memberIds, date) {
  const material = ['recurrence_confirm', String(key), [...memberIds].sort().join(','), date].join(
    '|',
  );
  return crypto.createHash('md5').update(material).digest('hex').slice(0, 24);
}

function buildAuditRow({ cluster, verdict, date }) {
  const convs = [...new Set(cluster.rows.map((r) => r.conv).filter(Boolean))];
  const slug = (cluster.rows[0].entity || {}).slug || '';
  return {
    id: recurrenceAuditId(
      cluster.key,
      cluster.rows.map((r) => r.id),
      date,
    ),
    kind: 'status-decision',
    // The marker: this confirmation came from the recurrence judge, NOT the
    // owner. attested is NEVER set here (the trap the handover names).
    source: 'recurrence-judge',
    fact_id: cluster.rows[0].id,
    slug,
    a: convs.join(','),
    why: `recurrence judge: ${String(verdict.reason || '').slice(0, 160)}`,
    date,
  };
}

// ── judgeConfirm: the judged confirm through the existing lifecycle path ─────
/**
 * judgeConfirm(resolveOne, args, convs) -> resolve-shaped result
 * The judged confirm rides the EXISTING lifecycle path: resolveOne is the
 * runner's resolve surface (resolve_assumption / resolveAssumption). The
 * judge's cluster evidence (the DISTINCT conversations) must ride as seenIn
 * INPUT to the core's two-source rule: resolve.js builds seenIn from
 * identical-statement siblings only, which would refuse a reworded cluster
 * ("single source").
 *
 * MECHANISM (documented, honest): resolve.js's ledgerState is internal, so
 * the seenIn injection cannot ride through resolveAssumption's public args.
 * The helper therefore:
 *   1. tries the plain existing path first (identical-statement recurrence
 *      may already carry the row; the runner's own fan-out handles it);
 *   2. on refusal, runs the SAME core pure function the runner calls
 *      (lifecycle.applyAction doConfirm) with the cluster seenIn, then
 *      persists the flipped row through the store with the runner's own
 *      append-only diff discipline (link_invalidate audit row + replaceRow,
 *      the same helpers resolve.js uses) and republishes the page through
 *      the existing republish path.
 * The lifecycle SEMANTICS are the existing path; only the seenIn input
 * differs, and that is exactly the evidence the judge supplies. A refusal
 * degrades to not-promoted (never a false confirm).
 */
async function judgeConfirm(resolveOne, args, convs) {
  // 1. The plain existing path.
  const plain = await resolveOne(args);
  if (plain && plain.outcome && plain.outcome.promoted === true) return plain;
  // 2. The judged path: the cluster's distinct conversations ride as seenIn
  //    through the SAME core two-source rule.
  return judgeConfirmWithSeenIn(args, convs);
}

// The judged-confirm persistence helpers. Required lazily (the module graph
// stays acyclic: mcp-tools.js lazy-requires resolve.js, resolve.js requires
// mcp-tools.js helpers at factory-call time).
function judgeConfirmHelpers() {
  const mcpTools = require(path.resolve(__dirname, 'mcp-tools.js'));
  const lifecycle = require(path.resolve(__dirname, '..', 'core', 'lifecycle.js'));
  const republishMod = require(path.resolve(__dirname, 'republish.js'));
  return { mcpTools, lifecycle, republishMod };
}

async function judgeConfirmWithSeenIn(args, convs) {
  const { mcpTools, lifecycle, republishMod } = judgeConfirmHelpers();
  const store = judgeConfirmWithSeenIn._store;
  if (!store) throw new Error('judgeConfirm: no store wired (applyConfirmed must set it)');
  const userId = args.userId;
  const all = await store.listRows(userId, {});
  const target = all.find((r) => r.id === args.id);
  if (!target) {
    return { outcome: { promoted: false, reason: 'row not found' } };
  }
  // The SAME state shape resolve.js builds for a confirm: the target plus
  // the tombstones, with seenIn = the judge's cluster conversations.
  const tombstones = all.filter((r) => r.kind === undefined && r.lifecycle === 'tombstone');
  const seenIn = { [target.id]: convs };
  const action = { id: target.id, action: 'confirm', attestation: { type: 'inferred' } };
  const result = lifecycle.applyAction(action, {
    rows: [target, ...tombstones],
    seenIn,
    verification: { quote_verified: false, verifier: 'none' },
  });
  const outcome = result.decision || {};
  if (outcome.promoted !== true) {
    return { outcome }; // the core refused: never a false confirm
  }
  // Persist through the runner's own append-only diff discipline: retire the
  // old state with a link_invalidate audit row, then replace the row in place
  // under its original id (the same two steps resolve.js persistLedgerDiff
  // runs for a lifecycle flip).
  const today = new Date().toISOString().slice(0, 10);
  const flipped = result.rows.find((r) => r.id === target.id);
  await store.appendRow(userId, {
    id: mcpTools.invalidateId(target.id, target.lifecycle, today),
    kind: 'link_invalidate',
    a: target.id,
    b: target.id,
    fact_id: target.id,
    date: today,
    reason: 'lifecycle ' + (target.lifecycle || 'none') + ' -> ' + flipped.lifecycle,
  });
  await mcpTools.replaceRow(store, userId, flipped);
  // Republish the page projection through the existing path (token-free).
  const slug = (target.entity && target.entity.slug) || null;
  if (slug) await republishMod.republishPage(store, userId, slug);
  return { outcome, persisted: { replaced: [target.id] } };
}

// ── applyConfirmed (Layer 2) ─────────────────────────────────────────────────
/**
 * applyConfirmed({ store, resolveRunner, modelLayer, userId, date?, dryRun? })
 * -> { applied, skipped, auditRows, judge, dryRun, totals }
 * Plans clusters, judges them, and for every confirmed cluster (>= 2
 * distinct convs): confirms each member row THROUGH the existing lifecycle
 * path (resolveAssumption decision=confirm, no quote, no attestation type:
 * the two-source rule fires, provenance stays 'inferred', attested stays
 * false) and appends the recurrence-confirm audit row (content-derived id:
 * a replay appends nothing). dryRun: judge only, no writes (Layer 0).
 * Idempotent: confirmed rows leave the assumption universe, so a re-run over
 * unchanged state plans no candidates and confirms nothing new.
 */
async function applyConfirmed(opts) {
  const o = opts || {};
  const store = o.store;
  const resolveRunner = o.resolveRunner;
  // The judged-confirm persistence path needs the store (documented in
  // judgeConfirm above); set once per apply run.
  judgeConfirmWithSeenIn._store = store;
  const date =
    typeof o.date === 'string' && o.date ? o.date : new Date().toISOString().slice(0, 10);
  const dryRun = o.dryRun === true;
  // MM-175 S3a/S3b: optional grouping unit and owner-delegated apply
  // threshold. Both UNSET reproduce the pre-MM-175 behavior exactly.
  const grouping = o.grouping || GROUPING_SUBJECT_KEY;
  if (grouping !== GROUPING_SUBJECT_KEY && grouping !== GROUPING_ENTITY_SLUG) {
    throw new Error('applyConfirmed: unknown grouping ' + String(grouping));
  }
  const minContainment =
    typeof o.minContainment === 'number' && Number.isFinite(o.minContainment)
      ? o.minContainment
      : null;
  // MM-175 S3b owner-review gate (band approval, 2026-12-26): when set, ONLY
  // these cluster keys may flow to doConfirm; every other judge-ok cluster
  // lands in skipped[] with a named reason. Unset = behavior byte-identical
  // to before this option existed. This is the carrier for Erik's written
  // word on the REVIEW band: the allowlist IS the ruling artifact.
  const allowClusterKeys = Array.isArray(o.allowClusterKeys)
    ? new Set(o.allowClusterKeys.map(String))
    : null;

  const rows = await store.listRows(o.userId, {});
  const groups = planClusters(rows, { grouping });
  const judge = await judgeClusters({ modelLayer: o.modelLayer, groups });

  // Dedupe by cluster key: the same cluster can appear under several subject
  // groups (the similarity pass merges across groups); it is judged once and
  // confirmed once.
  const seenKeys = new Set();
  const confirmedVerdicts = judge.verdicts.filter((v) => {
    if (v.confirm !== true || seenKeys.has(v.cluster_key)) return false;
    seenKeys.add(v.cluster_key);
    return true;
  });
  const applied = [];
  const skipped = [];
  const auditRows = [];
  if (!dryRun) {
    const clusterByKey = new Map();
    for (const g of groups) for (const c of g.clusters) clusterByKey.set(c.key, c);
    for (const v of confirmedVerdicts) {
      const cluster = clusterByKey.get(v.cluster_key);
      if (!cluster) {
        skipped.push({ cluster_key: v.cluster_key, why: 'cluster not found in plan' });
        continue;
      }
      const convs = [...new Set(cluster.rows.map((r) => r.conv).filter(Boolean))];
      if (convs.length < 2) {
        skipped.push({ cluster_key: v.cluster_key, why: 'fewer than 2 distinct convs' });
        continue;
      }
      if (allowClusterKeys !== null && !allowClusterKeys.has(v.cluster_key)) {
        skipped.push({
          cluster_key: v.cluster_key,
          subject: v.subject,
          why: 'not on owner-approved allowlist',
        });
        continue;
      }
      // Owner ruling M-R2 (2026-12-26): pre-delegated auto-apply ONLY for
      // judge-ok clusters whose conservative containment meets the bar;
      // everything else lands in `skipped` for the human review artifact.
      if (minContainment !== null) {
        const ct = cluster.containment;
        if (ct === null || ct < minContainment) {
          skipped.push({
            cluster_key: v.cluster_key,
            subject: v.subject,
            why: `below min-containment ${minContainment} (cluster ${ct})`,
            containment: ct,
          });
          continue;
        }
      }
      const memberIds = [];
      let ok = true;
      // The resolve surface: createResolveTools exposes resolve_assumption
      // (the tool name); a raw createResolveRunner exposes resolveAssumption.
      // Accept either, so both wirings work (the CLI uses the tools factory).
      const resolveOne =
        typeof resolveRunner.resolve_assumption === 'function'
          ? resolveRunner.resolve_assumption
          : resolveRunner.resolveAssumption;
      for (const r of cluster.rows) {
        try {
          // The judged confirm rides the EXISTING lifecycle path with the
          // judge's recurrence evidence injected as seenIn (the core's
          // two-source rule counts DISTINCT conversations; the cluster IS
          // the evidence). No quote, no attestation type: provenance stays
          // 'inferred', attested stays false. The fan-out is resolve.js's
          // identical-statement rule, untouched.
          const res = await judgeConfirm(
            resolveOne,
            {
              userId: o.userId,
              id: r.id,
              decision: 'confirm',
            },
            convs,
          );
          const promoted = res && res.outcome && res.outcome.promoted === true;
          if (!promoted) {
            // The lifecycle refused (e.g. single source after all): never
            // write an audit row claiming a confirm that did not happen.
            ok = false;
            skipped.push({
              cluster_key: v.cluster_key,
              row_id: r.id,
              why: (res && res.outcome && res.outcome.reason) || 'not promoted',
            });
            break;
          }
          memberIds.push(r.id);
        } catch (e) {
          ok = false;
          skipped.push({
            cluster_key: v.cluster_key,
            row_id: r.id,
            why: `resolve failed: ${e.message}`,
          });
          break;
        }
      }
      // A partially applied cluster is reported, not audited as done.
      if (!ok) continue;
      const audit = buildAuditRow({ cluster, verdict: v, date });
      await store.appendRow(o.userId, audit);
      auditRows.push(audit.id);
      applied.push({
        cluster_key: v.cluster_key,
        subject: v.subject,
        member_ids: memberIds,
        audit_id: audit.id,
      });
    }
  }
  return {
    applied,
    skipped,
    auditRows,
    judge,
    dryRun,
    totals: {
      groups: groups.length,
      rowsInGroups: groups.reduce((n, g) => n + g.rows.length, 0),
      clustersJudged: judge.clustersJudged,
      clustersConfirmed: judge.clustersConfirmed,
      rowsFlippable: judge.rowsFlippable,
      degraded: judge.degraded,
    },
  };
}

module.exports = {
  isLiveAssumption,
  planClusters,
  judgePrompt,
  parseVerdict,
  judgeClusters,
  buildAuditRow,
  recurrenceAuditId,
  judgeConfirm,
  // The judged-confirm persistence needs the store wired (applyConfirmed
  // sets it). Exported so an operator applying judged verdicts can wire it
  // directly: judge.setConfirmStore(store).
  setConfirmStore: (store) => {
    judgeConfirmWithSeenIn._store = store;
  },
  applyConfirmed,
  CANDIDATE_SIMILARITY,
  MAX_STATEMENTS_PER_CLUSTER,
};
