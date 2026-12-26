#!/usr/bin/env node
'use strict';
// mm161-step3-reapply.js — MM-161 STEP 3 operator CLI: quote-carried
// attestation remap onto the converged stock (owner rulings S-R1..S-R4,
// Gate G0 2026-12-26: sequence flip CONFIRMED - this runs AFTER the MM-175
// judged convergence; carrier S-R2 = agent-channel confirm carrying the OLD
// verbatim quote, resolved through product-b/resolve.js transcript
// verification; S-R3 D-tier DROP-ALL (report only); S-R4 E-tier EXCLUDED
// (card MM-178 owns charter seeding)).
//
// WHAT IT DOES, per archived attested statement (old-mm_ledger, kind-null,
// attested=true, lesson present; seed:charter EXCLUDED):
//   1. Classify against the LIVE store with the SAME conservative math as
//      scripts/mm161-step3-sizing.py (lowercased-whitespace norm, token sets
//      of unicode letter/digit runs >= 4, containment = shared/min-side):
//      near = best token-containment over live lesson rows;
//      quote_ok = normalized old quote appears verbatim in the BEST-LIVE
//      row's OWN conversation (what resolve will check - fail-closed reader
//      through verifyResolveQuote, never a local approximation at EXECUTE
//      time; the planning copy below mirrors it for tiering/reporting).
//      Tiers: A near>=0.9 & quote_ok | B near>=0.9 & !quote_ok | C
//      near<0.9 & quote_ok | D neither. (Exact-text remap is 0/0/358 -
//      measured twice; the classifier keeps exact hits folded into A.)
//   2. Plan: A -> direct quote-transfer through resolve; C -> judged identity
//      confirmation FIRST (the recurrence judge's OWN prompt/parser over the
//      old-vs-live statement pair; a refusal ends the item), then
//      quote-transfer; B -> REPORT ONLY (owner's manual list); D -> written
//      drop per ruling; E -> excluded counter. Nothing else exists.
//   3. Execute (apply mode only) THROUGH THE EXISTING LIFECYCLE PATH:
//      createResolveTools(...).resolve_assumption({userId,id,decision:
//      'confirm',quote:<OLD verbatim quote>,channel:'agent'}). resolve's
//      buildAttestation re-verifies the quote against LibreChat USER-visible
//      turns AT WRITE TIME; a mismatch lands quote-mismatch => the core
//      refuses promotion for single-source rows => NOTHING attests on
//      planning luck. Already-(confirmed&&attested) targets skip (idempotent).
//      Every SUCCESS appends a step3 audit row: kind 'status-decision',
//      source 'step3-attestation-transfer', content-derived id (replay-safe),
//      why names the verbatim-match path + the old archived id. Attributed
//      ledger-wise because the row itself persists only provenance
//      {type:'attested'} + the carried quote (code-verified shape; verifier
//      string is not persisted by resolve - documented deviation from the
//      handover's DoD wording, closed HERE instead of editing shared
//      lifecycle code mid-mission).
//
// HARD RULES honored: no UI-channel spoofing EVER (channel fixed 'agent');
// no fabricated attestation (verification decides, fail-closed); append-only
// (no deletes; drops are REPORTS, tombstones untouched); volume gate: >100
// executed transfers STOP for the owner (standing ruling); judge/operator CLI
// only, never nightly; embedder absent => republish token-free (end-of-run
// sweep owned separately, per MM-147 discipline).
//
// Subcommands:
//   dry-run --user <userId> [--json] [--out <path>] [--tiers a,c]
//       READ-ONLY planning: classify + plan + export. Zero writes anywhere.
//   apply --user <userId> [--json] [--out <path>] [--tiers a,c]
//       Executes the plan (C items consult the live judge first).
//
// Config/bootstrap mirrors mm145-recurrence.js (same production yaml, same
// store builder, same route-bootstrapped model layer for the C-tier judge).
// Host-side venue needs MM_EXTRACTION_BASE_URL=http://127.0.0.1:1235/v1 and
// MM_MONGO_DRIVER_PATH (container venue needs neither). Never prints api keys.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

// ── bootstrap trio (mm145-recurrence.js pattern) ────────────────────────────
function loadYaml() {
  try {
    return require('js-yaml');
  } catch (_e) {
    return require(process.env.MM_YAML_MODULE || '/app/node_modules/js-yaml');
  }
}

function resolveConfig(opts = {}) {
  const warnings = [];
  const configPath = opts.configPath || process.env.MM_ADMIN_CONFIG || '/app/librechat.yaml';
  let appConfig = {};
  let yamlOk = false;
  try {
    const parsed = loadYaml().load(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      appConfig = parsed;
      yamlOk = true;
    }
  } catch (e) {
    warnings.push(`WARNING: could not read config ${configPath} (${e.message}); env fallback.`);
  }
  const mm = yamlOk && appConfig.memory && appConfig.memory.mm ? appConfig.memory.mm : null;
  if (!mm) {
    for (const w of warnings) console.error(w + ' (source: env - may DIFFER from production)');
    return { mm: {}, appConfig: yamlOk ? appConfig : {}, source: 'env', warnings };
  }
  return { mm, appConfig, source: 'yaml', warnings };
}

function loadRoute() {
  const stub = { requireJwtAuth: () => {}, configMiddleware: () => {} };
  const capStub = { hasCapability: async () => false };
  const stubbedIds = new Set([
    '~/server/middleware',
    '~/server/middleware/roles/capabilities',
    '@librechat/data-schemas',
    path.resolve(__dirname, '..', '..', 'middleware.js'),
  ]);
  const stubExports = {
    '~/server/middleware': stub,
    '~/server/middleware/roles/capabilities': capStub,
    '@librechat/data-schemas': { SystemCapabilities: { ACCESS_ADMIN: 'access:admin' } },
  };
  for (const id of stubbedIds) {
    const m = new Module();
    m.id = m.filename = id;
    m.loaded = true;
    m.exports = stubExports[id] || stub;
    require.cache[id] = m;
  }
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (stubbedIds.has(request)) return request;
    return origResolve.call(this, request, ...rest);
  };
  return require('../../routes/mm-memory.js');
}

function resolveConn(mm) {
  let conn = (mm && mm.connectionString) || process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/');
  return conn;
}

async function buildStores(mm) {
  const { createStore } = require('../product-b/store.js');
  const store = createStore({
    connectionString: resolveConn(mm) || undefined,
    dbName: (mm && mm.dbName) || 'mm_memory',
  });
  await store.connect();
  // Host db (LibreChat) handle for quote verification - READ-ONLY usage only.
  const { MongoClient } = require(require('../product-b/store.js').resolveDriverPath());
  const mc = new MongoClient(resolveConn(mm) || 'mongodb://127.0.0.1:27017');
  await mc.connect();
  const libClient = mc;
  const libDbName = (mm && mm.hostDbName) || process.env.MM_HOST_DB_NAME || 'LibreChat';
  const libDb = () => Promise.resolve(libClient.db(libDbName));
  // The SAME client reaches the memory db directly for ARCHIVE reads only
  // (old-mm_*); the live ledger still flows exclusively through the store.
  libDb.rawDb = (name) => libClient.db(name);
  return { store, libClient, libDb };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const name = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    }
  }
  return flags;
}

// ── planning math (PORT OF mm161-step3-sizing.py, byte-faithful semantics) ──
// Kept LOCAL and identical to the python harness so tier counts reproduce the
// accepted sizing measurement instead of drifting through a different JS
// tokenizer. Deliberate fixture-parity, stated with reason (hard rule).
function norm(t) {
  return String(t == null ? '' : t)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
function toks(t) {
  const found = norm(t).match(/[\p{L}\p{N}]{4,}/gu) || [];
  return new Set(found);
}
function containment(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / Math.min(a.size, b.size);
}
const NEAR_BAR = 0.9;

function step3TransferId(oldId, liveId) {
  return crypto
    .createHash('md5')
    .update(`step3_transfer|${oldId}|${liveId}`)
    .digest('hex')
    .slice(0, 24);
}

// Planning mirror of verifyResolveQuote's TEXT rule (whitespace-normalized
// substring over the conversation's VISIBLE turns). Execution NEVER trusts
// this: resolve re-verifies fail-closed at write time through the real
// reader. Exported tiers are therefore advisory labels on a hard gate.
async function planQuoteCheck(libDb, userId, conv, quote) {
  try {
    if (!conv || /^seed:/.test(conv)) return false;
    const qq = String(quote || '')
      .replace(/\s+/g, ' ')
      .trim()
      .normalize('NFC');
    if (!qq) return false;
    const dbHandle = await libDb();
    const convo = await dbHandle
      .collection('conversations')
      .findOne({ conversationId: conv, user: userId });
    if (!convo) return false;
    const msgs = await dbHandle
      .collection('messages')
      .find({ conversationId: conv })
      .sort({ createdAt: 1 })
      .toArray();
    const parts = [];
    for (const m of msgs) {
      if (m.sender === 'Tool') continue;
      let text = '';
      if (Array.isArray(m.content)) {
        text = m.content
          .filter((p) => p && p.type === 'text')
          .map((p) => (typeof p.text === 'string' ? p.text : ''))
          .join('\n')
          .trim();
      }
      if (!text && typeof m.text === 'string') text = m.text.trim();
      if (text) parts.push(text);
    }
    return parts.join('\n').replace(/\s+/g, ' ').trim().normalize('NFC').includes(qq);
  } catch (_) {
    return false;
  }
}

// Flat tier decisions (nested ternaries are banned by eslint and unreadable
// anyway). Tier -> counts key; tier -> planned action.
const TIER_COUNT_KEY = {
  A: 'A_direct',
  B: 'B_manual_report',
  C: 'C_judged_then_transfer',
  D: 'D_drop_per_ruling',
};

function planActionFor(tier, tiersWanted) {
  if (tier === 'D') return 'drop-per-ruling';
  if (tier === 'B') return 'report-for-owner-manual';
  if (!tiersWanted.has(tier.toLowerCase())) return 'tier-not-requested';
  if (tier === 'A') return 'quote-transfer-direct';
  return 'judge-identity-then-quote-transfer'; // tier C
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0];
  if (mode !== 'dry-run' && mode !== 'apply') {
    console.error(
      'usage: mm161-step3-reapply.js dry-run|apply --user <userId> [--json] [--out <path>] [--tiers a,c]',
    );
    process.exit(2);
  }
  const flags = parseFlags(argv.slice(1));
  const userId = flags.user;
  if (typeof userId !== 'string' || !userId) {
    console.error('error: --user <userId> is required');
    process.exit(2);
  }
  const tiersWanted = new Set(
    (typeof flags.tiers === 'string' ? flags.tiers : 'a,c')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const cfg = resolveConfig();
  const { store, libClient, libDb } = await buildStores(cfg.mm);
  let judgeLayer = null;
  if (tiersWanted.has('c')) {
    const route = loadRoute();
    judgeLayer = route.buildModelLayer(cfg.mm, cfg.appConfig);
  }
  const dryRun = mode === 'dry-run';
  try {
    const rj = require('../product-b/recurrence-judge.js');
    const { createResolveTools } = require('../product-b/mcp-tools.js');
    const tools = createResolveTools({ store, libDb });

    // Archived attested statements straight from the archived collection
    // (the store API serves the LIVE ledger by construction). Same connection
    // as the host-db reader: one client, two databases, both read paths.
    const mmdbHandle = libDb.rawDb((cfg.mm && cfg.mm.dbName) || 'mm_memory');
    const oldAttested = await mmdbHandle
      .collection('old-mm_ledger')
      .find({ userId, kind: null, attested: true, lesson: { $exists: true, $ne: null } })
      .sort({ id: 1 })
      .toArray();

    const all = await store.listRows(userId, {});
    const live = all.filter(
      (r) =>
        r.kind === undefined &&
        r.lesson &&
        r.lifecycle !== 'tombstone' &&
        r.lifecycle !== 'forgotten' &&
        r.lifecycle !== 'superseded',
    );
    const liveTok = live.map((r) => ({ r, t: toks(r.lesson) }));

    const report = {
      mode,
      dryRun,
      tiersRequested: [...tiersWanted],
      counts: {
        old_attested_total: oldAttested.length,
        E_excluded_charter: 0,
        A_direct: 0,
        B_manual_report: 0,
        C_judged_then_transfer: 0,
        D_drop_per_ruling: 0,
        skipped_already_attested_target: 0,
      },
      items: [],
      executed: {
        transfers: 0,
        judgeConfirmed: 0,
        judgeRefused: 0,
        degraded: 0,
        refusedByResolve: 0,
        errors: [],
      },
      notes: [
        'carrier: agent-channel confirm + OLD verbatim quote through resolve.js buildAttestation (fail-closed re-verification at write time)',
        'audit rows: kind=status-decision source=step3-attestation-transfer id=md5(step3_transfer|old|live) (replay-safe)',
        'D-tier: dropped per owner ruling S-R3 drop-all (REPORT ONLY - zero mutations); recurring method truths regenerate organically',
        'E-tier: excluded per ruling S-R4; card MM-178 owns deliberate charter seeding',
      ],
    };

    for (const o of oldAttested) {
      if (o.conv === 'seed:charter') {
        report.counts.E_excluded_charter++;
        continue;
      }
      const ot = toks(o.lesson);
      let best = null;
      for (const c of liveTok) {
        const sc = containment(ot, c.t);
        if (!best || sc > best.sc) best = { r: c.r, sc };
      }
      const near = best ? best.sc : 0;
      const quoteOk = best ? await planQuoteCheck(libDb, userId, best.r.conv, o.quote) : false;
      let tier;
      if (near >= NEAR_BAR && quoteOk) tier = 'A';
      else if (near >= NEAR_BAR) tier = 'B';
      else if (quoteOk) tier = 'C';
      else tier = 'D';
      const entry = {
        old_id: o.id,
        statement: String(o.lesson).slice(0, 140),
        old_quote_present: Boolean(o.quote),
        tier,
        best_live: best
          ? {
              id: best.r.id,
              slug: (best.r.entity || {}).slug || null,
              conv: best.r.conv,
              score: Math.round(near * 1000) / 1000,
              lifecycle: best.r.lifecycle,
              attested: best.r.attested === true,
            }
          : null,
        action: planActionFor(tier, tiersWanted),
      };
      if (entry.action === 'quote-transfer-direct' && best && best.r.attested === true) {
        entry.action = 'skip-target-already-attested';
        report.counts.skipped_already_attested_target++;
      }
      report.counts[TIER_COUNT_KEY[tier]]++;
      report.items.push(entry);
    }

    // Standing volume gate: >100 EXECUTABLE transfers stop for the owner.
    const executable = report.items.filter((x) =>
      ['quote-transfer-direct', 'judge-identity-then-quote-transfer'].includes(x.action),
    );
    report.gate = {
      executableTransfers: executable.length,
      limit: 100,
      exceeded: executable.length > 100,
    };

    if (!dryRun) {
      if (report.gate.exceeded) {
        report.notes.push(
          'GATE FIRED: refusing to execute (> 100 transfers). Owner ruling required.',
        );
      } else {
        const today = new Date().toISOString().slice(0, 10);
        for (const e of executable) {
          const old = oldAttested.find((x) => x.id === e.old_id);
          const target = e.best_live;
          if (e.action === 'judge-identity-then-quote-transfer') {
            // C-tier identity gate: the recurrence judge's OWN prompt/parser
            // over the archived statement vs the live statement. A refusal or
            // any degradation ENDS the item (degrade-not-confirm, MM-145
            // doctrine). Audit rides the transfer row, not a second one.
            const { input, promptText } = rj.judgePrompt(target.slug || 'step3-identity', [
              { id: e.old_id, lesson: old.lesson },
              {
                id: target.id,
                lesson: (live.find((r) => r.id === target.id) || { lesson: '' }).lesson,
              },
            ]);
            let verdict = null;
            try {
              const res = await judgeLayer.call('recurrence', {
                input,
                promptText,
                messages: [
                  { role: 'system', content: promptText },
                  { role: 'user', content: input },
                ],
                userId,
              });
              const v = res && res.verdict;
              if (v && !v.disabled && !v.skipped) verdict = rj.parseVerdict(v.text);
            } catch (err) {
              report.executed.errors.push({ old_id: e.old_id, where: 'judge', error: err.message });
            }
            if (!verdict) {
              report.executed.degraded++;
              e.result = 'judge-degraded-no-action';
              continue;
            }
            e.judge = { confirm: verdict.confirm, reason: verdict.reason };
            if (!verdict.confirm) {
              report.executed.judgeRefused++;
              e.result = 'judge-refused-no-action';
              continue;
            }
            report.executed.judgeConfirmed++;
          }
          try {
            const res = await tools.resolve_assumption({
              userId,
              id: target.id,
              decision: 'confirm',
              quote: String(old.quote || ''),
              channel: 'agent',
            });
            const out = res && res.outcome;
            if (out && out.promoted === true) {
              // Identical-text siblings ride the decision by pre-existing
              // resolve doctrine (the statement is the fact; its occurrences
              // share its verdict). With a VERIFIED quote every riding sibling
              // becomes attested too - faithful to the owner's original act.
              if (Array.isArray(out.promoted_ids) && out.promoted_ids.length > 1)
                e.sibling_attestations = out.promoted_ids.filter((i) => i !== target.id);
              const rowsAfter = await store.listRows(userId, {});
              const rowNow = rowsAfter.find((r) => r.id === target.id);
              if (rowNow && rowNow.attested === true) {
                await store.appendRow(userId, {
                  id: step3TransferId(e.old_id, target.id),
                  kind: 'status-decision',
                  source: 'step3-attestation-transfer',
                  fact_id: target.id,
                  slug: target.slug || '',
                  a: `${target.conv}`,
                  why: `step 3 quote transfer: archived statement ${e.old_id} verified verbatim in the target conversation (verbatim-match path; carrier resolve agent-channel)`,
                  date: today,
                });
                report.executed.transfers++;
                e.result = 'transferred-attested';
              } else {
                report.executed.refusedByResolve++;
                e.result = 'promoted-but-NOT-attested-check-log';
              }
            } else {
              report.executed.refusedByResolve++;
              e.result = 'refused-by-lifecycle: ' + ((out && out.reason) || 'unknown');
            }
          } catch (err) {
            report.executed.errors.push({ old_id: e.old_id, where: 'resolve', error: err.message });
            e.result = 'error';
          }
        }
      }
      // Post-execution integrity line.
      const rowsFinal = await store.listRows(userId, {});
      report.post = {
        attested_rows: rowsFinal.filter((r) => r.kind === undefined && r.attested === true).length,
        step3_audit_rows: rowsFinal.filter(
          (r) => r.kind === 'status-decision' && r.source === 'step3-attestation-transfer',
        ).length,
      };
    }

    if (flags.json === true) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`MM-161 step 3 (${mode}) counts:`);
      for (const [k, v] of Object.entries(report.counts)) console.log(`  ${k}: ${v}`);
      console.log(
        `  executable: ${report.gate.executableTransfers}${report.gate.exceeded ? ' *** GATE EXCEEDED ***' : ''}`,
      );
      if (!dryRun) {
        console.log(
          `executed: ${JSON.stringify(report.executed.transfers)} transferred, judge ${report.executed.judgeConfirmed}/${report.executed.judgeConfirmed + report.executed.judgeRefused} ok, degraded ${report.executed.degraded}, refused ${report.executed.refusedByResolve}, errors ${report.executed.errors.length}`,
        );
        console.log(`post-state: ${JSON.stringify(report.post)}`);
      }
    }
    if (typeof flags.out === 'string' && flags.out) {
      fs.writeFileSync(flags.out, JSON.stringify(report, null, 2));
      console.error(`[step3] report written to ${flags.out}`);
    }
  } finally {
    await store.close().catch(() => {});
    await libClient.close().catch(() => {});
  }
}

// Pure planning math + id formula exported for tests (counter-proof suite);
// the run itself starts only as a program (spawned subcommands), never on
// require.
module.exports = { norm, toks, containment, step3TransferId, planQuoteCheck, NEAR_BAR };

if (require.main === module) {
  main().catch((e) => {
    console.error('step3 fatal:', e.message);
    process.exit(1);
  });
}
