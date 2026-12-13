'use strict';
// CORE wiki-format module (MM C3): work-graph PAGE FORMAT layer — slugs,
// frontmatter (de)parsing, page parsing, typed links, retrieval cards, caps.
//
// This file lives in standalone-memory/core/ and is the SINGLE AUTHORITATIVE
// copy. The live consumer (mcp/memory/lib/wiki-format.js) is a thin re-export
// of this file and adds the personalization overlay there (see its header).
//
// Neutrality rule (mm-epic-core.md §2): no personal strings, no product
// imports, no hardcoded user paths. Install-specific vocabulary (extra page
// types etc.) arrives via the MEMORY_WIKI_FORMAT_CONFIG env var: a JSON file
// whose keys are merged over the neutral defaults. Without it, defaults are
// fully generic. Pure functions; requires only fs and path. DO NOT
// reimplement frontmatter or link parsing anywhere else: work-graph.js
// delegates here and the browser imports this file (via the live re-export).
// One parser, one truth.
//
// Page layout documentation lives above renderPage() in work-graph.js (writer
// half); the frontmatter-subset contract this parser implements is documented
// inline below splitFrontmatter.

const fs   = require("fs");
const path = require("path");

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

function pageFile(dir, slug) {
  return path.join(dir, `${slug}.md`);
}

function readWikiPage(dir, slug) {
  try { return fs.readFileSync(pageFile(dir, slug), "utf8").trim(); } catch (_) { return null; }
}

// ── YAML frontmatter ──────────────────────────────────────────────────────────
// 2026-11: one syntax across work-graph, memory and rag. A page starts with
//   ---
//   key: value
//   ---
//   # Title
// matching the rag pipeline's style: lowercase-hyphenated scalar keys, comma
// lists, "|" block scalars. Parsed by hand (stdlib-only, no YAML dependency):
// only that flat subset exists here. splitFrontmatter is shared so the summary
// slice starts AFTER the block — an agent's first 500 chars are the title and
// lessons, never raw metadata.

// Block sequences (2026-11-18): typed links live in frontmatter as
//   links:
//     - type: related
//       to: other-page
//       why: short reason
// The hand-rolled parser used to understand only flat "key: value" scalars, so a
// sequence like this parsed to NOTHING and the next renderPage pass silently
// deleted every link. One depth of "- key: value" items is supported, which is all
// the graph needs; deeper nesting stays out of scope by design. meta[key] becomes
// an array of small objects; scalar keys keep returning strings unchanged.
function parseBlockSequence(lines, start) {
  const items = [];
  let i = start;
  while (i < lines.length && /^\s+-\s/.test(lines[i])) {
    const item = {};
    let first = lines[i].match(/^\s+-\s+([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (first) { item[first[1].toLowerCase()] = first[2].trim(); i++; }
    else {
      // A bare "-" opener with the keys on following lines; tolerate it.
      i++;
      first = null;
    }
    while (i < lines.length && /^\s{3,}\S/.test(lines[i]) && !/^\s+-\s/.test(lines[i])) {
      const f = lines[i].match(/^\s+([A-Za-z][\w-]*)\s*:\s*(.*)$/);
      if (f) item[f[1].toLowerCase()] = f[2].trim();
      i++;
    }
    if (Object.keys(item).length) items.push(item);
  }
  return { items, next: i };
}

function splitFrontmatter(content) {
  const m = String(content || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: content || "" };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if (val === "") {                       // possible block sequence follows
      const seq = parseBlockSequence(lines, i + 1);
      if (seq.items.length) { meta[kv[1].toLowerCase()] = seq.items; i = seq.next - 1; continue; }
    }
    if (val === "|" || val === ">") {
      const block = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      val = block.join(" ");
    }
    if (/^["'].*["']$/.test(val)) val = val.slice(1, -1);
    meta[kv[1].toLowerCase()] = val;
  }
  return { meta, body: content.slice(m[0].length) };
}

/** The page as an agent should see it: title and lessons, frontmatter stripped. */
function pageForSummary(content) {
  return splitFrontmatter(content).body.trim();
}

function parsePage(content) {
  if (!content) {
    return { name: "", type: "", updated: "", sources: 0, scope: "collaboration", lifecycle: "", attested: false, attestedFrom: "", validFrom: "", invalidAt: "", subject: "", conversation: "", appliesWhen: "", keywords: [], retrospective: [], dead_ends: [], user_improvements: [], seeAlso: [], key_files: [], supersedes: [], supersededBy: "", cooccur: [] };
  }

  const { meta, body } = splitFrontmatter(content);
  // Evidence lines (an indented '> "quote" — title, date' under a bullet, 2026-11)
  // attach to the bullet above them and land in quoteSide, NOT in the bullet list:
  // bullets stay plain strings for every other consumer (validatePage, pageBrief,
  // distill, skill-promotion). quoteOf is the side-map renderPage writes from.
  const quoteSide = {};
  const getBody = (label) => {
    const m = body.match(new RegExp(`## ${label}\\n([\\s\\S]*?)(?=\\n## |$)`));
    if (!m) return [];
    const out = [];
    for (const raw of m[1].split("\n")) {
      const qm = raw.match(/^\s+>\s*\u201c*"?([^"\u201d]+)"?\u201d*(?:\s+\u2014\s*(.+?))?\s*$/) ||
                 raw.match(/^\s+>\s*"([^"]*)"(?:\s+[—–]\s*(.+?))?\s*$/);
      if (qm && out.length) {
        (quoteSide[label] || (quoteSide[label] = {}))[out[out.length - 1]] =
          { quote: qm[1].trim(), provenance: (qm[2] || "").trim() };
        continue;
      }
      const t = raw.trim().replace(/^-\s*/, "").trim();
      if (t) out.push(t);
    }
    return out;
  };
  // YAML frontmatter wins; the underscore lines remain a fallback so pages written
  // before the migration parse unchanged until the next rebuild regenerates them.
  const under = (re) => (content.match(re) || [])[1];
  const truthy = (v) => v !== undefined && v !== "" && !/^(no|false)$/i.test(v);
  const kwMeta = (meta.keywords || "").split(",").map((k) => k.trim()).filter(Boolean);
  return {
    name:              meta.title || (body.match(/^# (.+)/m) || [])[1]?.trim() || "",
    type:              meta.type   || under(/_Type: (.+?)_/)   || "",
    updated:           meta.updated || under(/_Updated: (.+?)_/) || "",
    sources:           parseInt(meta.sources || under(/_Sources: (\d+)_/) || "0", 10),
    appliesWhen:       meta.applies_when || (under(/^_Applies when: (.+)_\s*$/m) || "").trim(),
    keywords:          kwMeta.length ? kwMeta : (under(/^_Keywords: (.+)_\s*$/m) || "").split(",").map((k) => k.trim()).filter(Boolean),
    // scope: collaboration (method graph) | person (facts about the owner) | context
    // (facts about a situation with an end). Old pages: collaboration.
    scope:             meta.scope  || (under(/^_Scope: (.+?)_/m) || "").trim() || "collaboration",
    lifecycle:         meta.status || (under(/^_Lifecycle: (.+?)_/m) || "").trim() || "",
    // subject: the noun phrase naming WHAT a person/context fact is about
    // ("Amsterdamresan juli 2026"). The owner's 2026-11 review: fragments like
    // "therefore I am still investigating" were unreadable cold — the subject was
    // never stored. Required by the person prompt; optional elsewhere.
    subject:           meta.subject || "",
    // conversation: the source conversation's title — the trace the owner needs when a
    // subject is too thin ("Tidsplan för presentationen"): the title names the event.
    conversation:      meta.conversation || "", 
    attested:          truthy(meta.attested) || /^_Attested:/m.test(content),
    attestedFrom:      (meta.attested && !/^(yes|true)$/i.test(meta.attested) ? meta.attested
                      : (under(/^_Attested: from (.+?)_/m) || "").trim()) || "",
    validFrom:         meta.valid_from || (under(/^_Valid from: (.+?)_/m) || "").trim() || "",
    invalidAt:         meta.invalid_at || (under(/^_Invalid at: (.+?)_/m) || "").trim() || "",
    // WP-C usage scalars (page-level mirrors of usage_agg, written ONLY by the
    // nightly mirror through renderPage). Round-trip requirement: without parsing
    // them back, any parse -> render cycle (relink, heal, distill) would silently
    // erase the telemetry mirror. Absent stays absent — untouched pages keep their
    // exact pre-WP-C bytes through a rewrite.
    lastUsed:          (meta.last_used || "").trim(),
    ...(meta.use_count_30d !== undefined && meta.use_count_30d !== "" && !Number.isNaN(parseInt(meta.use_count_30d, 10))
        ? { useCount30d: parseInt(meta.use_count_30d, 10) } : {}),
    // Round-trip of the single-source marker renderPage writes as `confidence:`.
    single_source:     /single source/i.test(meta.confidence || ""),
    // Round-trip of the fact count person clusters write as `facts:` — without it a
    // parse -> edit -> render cycle silently dropped the key.
    ...(meta.facts !== undefined && meta.facts !== "" && !Number.isNaN(parseInt(meta.facts, 10))
        ? { facts: parseInt(meta.facts, 10) } : {}),
    // Supersede edges (2026-11): typed page-level links between a correcting page and
    // the pages it replaces. `supersedes` is a slug list on the winner; `superseded_by`
    // is the single winner slug on the loser. Comma lists like `keywords`, so absent
    // keys parse to [] / "" and every legacy page keeps parsing byte-for-byte unchanged.
    // These are SLUGS. Do not confuse them with row.entity.supersedes, which holds
    // lesson TEXT for applySupersedes — a different mechanism with a shared name.
    // Typed links (2026-11-18): ONE frontmatter block carries every edge kind, so
    // reviewing the graph means reading one place instead of two sections plus an
    // inference. Shape: links: [ { type, to, why }, ... ] with type in
    // related | supersedes | superseded_by | cooccur. linksFromMeta() is applied LAST
    // in this object (see below) and OMITS keys it has no data for, so a legacy page
    // keeps the comma-list and "## See also" values parsed here, byte-for-byte.
    retrospective:     getBody("Retrospective on learnings"),
    // Superseded section (2026-12-11): plain strings, no quote side-map (the
    // section never carries evidence lines). Absent on legacy pages -> [].
    // NB: the label carries regex metacharacters (parens, colon); getBody
    // builds `new RegExp("## " + label + ...)`, so it must arrive escaped.
    supersededFacts:   getBody("Superseded facts \\(kept: true when stated, replaced on this page\\)"),
    // Side-map { lessonText: { quote, provenance } } recovered from evidence lines.
    // Only the Retrospective section carries quotes; absent for pages without them,
    // so legacy pages keep parsing byte-for-byte unchanged.
    quoteOf:           quoteSide["Retrospective on learnings"] || {},
    dead_ends:         getBody("Dead ends"),
    user_improvements: getBody("Improvements the user pointed out"),
    seeAlso:           getBody("See also").flatMap((l) => {
      const m = l.match(/^\[([^\]]+)\]\(\.\/([^)]+?)\.md\)\s*:?\s*(.*)$/);
      return m ? [{ name: m[1], slug: m[2], why: m[3].trim() }] : [];
    }),
    key_files:         getBody("Key files"),
    // Applied LAST on purpose (comment above): the block replaces seeAlso entirely
    // when it carries related entries, and never invents one when it does not.
    ...linksFromMeta(meta),
  };
}

// ── Bitemporal edge fields (WP-B, 2026-11-24 contract) ────────────────────────
// A typed link entry may carry up to four date fields beside type/to/why:
//   valid_from   the edge became true in the world (new state's birth)
//   valid_until  it stopped being true (old state's death)
//   known_from   the graph first saw it — the originating ledger row's date
//   attested_at  believed: owner attestation or documented recurrence, dated
// NEVER fabricated: an absent field is an omitted key, a malformed value is
// dropped here, and renderPage omits the line — so a page without temporal
// information renders byte-identically to before WP-B (the standing guarantee).
const EDGE_TIME_FIELDS = ["valid_from", "valid_until", "known_from", "attested_at"];
const EDGE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isValidEdgeDate = (v) => EDGE_DATE_RE.test(String(v == null ? "" : v));

/** First well-formed ISO date among candidates; "" when none is. Never invented. */
function firstEdgeDate(candidates) {
  for (const v of candidates) if (isValidEdgeDate(v)) return String(v).trim();
  return "";
}

/**
 * The loser-state window phrase, built from PRESENT fields only:
 * "(state valid X – Y)" when both ends are known, "(state valid X – present)"
 * when only the birth is, and the empty string when the birth is unknown. An
 * open end is shown as "present", never as a fabricated today's date.
 */
function stateWindowText(vf, vu) {
  const a = firstEdgeDate([vf]);
  if (!a) return "";
  const b = firstEdgeDate([vu]);
  return `(state valid ${a} \u2013 ${b || "present"})`;
}

/**
 * Validity suffix for ONE shadow/loser retrieval line (WP-B). Source priority:
 * the typed superseded_by entry's own temporal fields (written by
 * applySupersedeEdges through the production render path) first, then the page's
 * own truth-window scalars (valid_from/invalid_at), which describe exactly this
 * state for person/context pages. No usable birth date => empty string => the
 * line renders byte-identically to before WP-B.
 */
function shadowValidityText(ent, winnerSlug) {
  const e = ent || {};
  const t = (e.linkTimes && typeof e.linkTimes === "object")
    ? e.linkTimes[`superseded_by|${String(winnerSlug || "")}`] : null;
  const tf = t && typeof t === "object" ? t : {};
  return stateWindowText(firstEdgeDate([tf.valid_from, e.validFrom]),
                        firstEdgeDate([tf.valid_until, e.invalidAt]));
}

/**
 * Frontmatter -> link fields, one code path for both formats.
 * New format wins: a `links:` block sequence of {type,to,why} items, where type is
 * related | supersedes | superseded_by | cooccur. With no block, falls back to the
 * pre-2026-11-18 scalars (`supersedes: a, b`, `superseded_by: x`) so every existing
 * page parses unchanged until its next rewrite emits the block.
 * Returns supersedes/supersededBy/cooccur ALWAYS (defaults [], "", []) because those
 * keys now exist nowhere else in parsePage; seeAlso ONLY when the block supplies
 * related links, or the caller keeps the body-section value (legacy pages).
 */
function linksFromMeta(meta) {
  const out = { supersedes: [], supersededBy: "", cooccur: [] };
  const block = Array.isArray(meta.links) ? meta.links : null;
  if (!block) {
    out.supersedes   = (typeof meta.supersedes === "string" ? meta.supersedes : "").split(",").map((s) => s.trim()).filter(Boolean);
    out.supersededBy = typeof meta.superseded_by === "string" ? meta.superseded_by : "";
    return out;
  }
  const rel = [];
  for (const it of block) {
    const ty = String((it && it.type) || "").trim().toLowerCase();
    const to = String((it && it.to) || "").trim();
    if (!to) continue;
    const why = String((it && it.why) || "").trim();
    // Bitemporal fields (WP-B): only well-formed ISO dates survive; junk is
    // dropped rather than carried, because every downstream consumer trusts the
    // value enough to print it. Stored under "type|to" in page.linkTimes, the
    // render-side mirror of this parse — linksBlock reads the SAME key shape.
    const tm = {};
    for (const f of EDGE_TIME_FIELDS) {
      const v = String((it && it[f]) || "").trim();
      if (isValidEdgeDate(v)) tm[f] = v;
    }
    if (Object.keys(tm).length) {
      (out.linkTimes || (out.linkTimes = {}))[`${ty || "related"}|${to}`] = tm;
    }
    if (ty === "superseded_by")      out.supersededBy = out.supersededBy || to;
    else if (ty === "supersedes")  { if (!out.supersedes.includes(to)) out.supersedes.push(to); }
    else if (ty === "cooccur")       out.cooccur.push({ slug: to, ...(why ? { note: why } : {}) });
    else                             rel.push({ name: to, slug: to, ...(why ? { why } : {}) });
  }
  if (rel.length) out.seeAlso = rel.slice(0, MAX_SEE_ALSO);
  return out;
}
// splitFrontmatter stays pure and format-only; this helper owns field mapping so
// renderPage and parsePage agree on exactly one shape.

// ── Retrieval cards (2026-11-18) ──────────────────────────────────────────────
//
// Doctrine shift, owner review request: an agent deciding whether a page is worth
// opening does not need half its prose. The old reply pushed payload.summary, a
// 500-char slice of body text: measured on the production wiki, 83 of 122 pages were
// cut mid-content with no indication anything was missing, while status, sources,
// keywords and link types (the actual decision fields) never appeared at all. A card
// built from indexed metadata answers "do I need this?" in fewer tokens AND ends the
// silent-truncation problem, because the footer states exactly how much is behind the
// door and read_wiki_page opens it. Pure function over ONE payload object: no disk,
// no network, deterministic — which is what makes t37 possible.
//
// Legacy tolerance is deliberate and lossless: points indexed before these fields
// existed carry none of them. Unknown values render as "?" and the lesson-count hint
// disappears rather than inventing numbers; such a card is strictly better than the
// blind prose slice it replaces, and every point gains the real fields on its next
// publish (or immediately via revectorize-cli --all).

/** Slug whitelist for the read_wiki_page door: slugify() output only. */
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const isSafeSlug = (s) => typeof s === "string" && SAFE_SLUG_RE.test(s);

// ── Usage staleness (WP-C, 2026-11-24 contract) ───────────────────────────────
// A confirmed page whose telemetry shows no agent has seen it surface recently is
// a lesson awaiting re-test, not a law. Promotion/demotion stays human-only;
// this only MARKS. Data arrives as payload fields (last_used from usage_agg via
// the nightly mirror); absent fields behave exactly like pre-WP-C points: no
// marker unless USE_TRACKING feeds them, and cards stay byte-unchanged.
// Lives here because cardFromPayload is its consumer and this leaf must stay
// dependency-free (mirrors the WP-B display helpers above).

/** True when a CONFIRMED page deserves the stale marker: last_used older than
 *  `days`, or never observed at all (null/"" — per contract, unobserved since
 *  import counts as stale). Non-confirmed statuses never mark: an assumption
 *  awaits corroboration, which is a different wait. `today` injectable so t43
 *  pins boundaries without touching the clock. */
function isStale({ status, last_used: lu, days, today } = {}) {
  if (status !== "confirmed") return false;
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 0) return false;
  if (lu == null || lu === "") return true;
  const last = new Date(String(lu).slice(0, 10) + "T00:00:00Z");
  if (Number.isNaN(last.getTime())) return true;   // junk date = unknown = stale side
  const ref = new Date(String(today || new Date().toISOString().slice(0, 10)) + "T00:00:00Z");
  return (ref - last) / 86400000 > d;              // strictly older than the window
}

/** Marker text for ONE card from its payload + opts.staleAfterDays/today.
 *  "(untested since YYYY-MM)" when dated; explicit never-case otherwise; ""
 *  renders nothing. Month granularity: last_used is a day stamp, but a card
 *  claiming "since 2026-10-03" promises precision the human edit loop does not
 *  need; stale-by-month is what the review decision turns on. */
function staleMarkerText(p = {}, opts = {}) {
  if (!isStale({ status: p.lifecycle, last_used: p.last_used,
    days: opts.staleAfterDays, today: opts.today })) return "";
  const lu = String(p.last_used || "").slice(0, 7);
  return lu ? `(untested since ${lu})` : "(never observed used)";
}

/**
 * One result card from a Qdrant payload. Returns LINES (caller joins with \n).
 * opts.via: 'semantic' | 'keyword' | 'semantic+keyword'.
 * Field order = decision order: what is it → do I need it NOW (applies_when) →
 * how solid (status/sources) → what connects (links) → proof of substance
 * (headline) → how much more there is (footer). String building uses concatenation,
 * not nested template literals: this file's edit channel has twice corrupted
 * bracket-in-backtick sequences, and silent corruption here would corrupt EVERY card.
 */
function cardFromPayload(payload, opts = {}) {
  const p = payload || {};
  const one = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  const idx = Number.isInteger(opts.index) ? opts.index + 1 : 1;
  const marks = [];
  if (p.scope && p.scope !== "collaboration") marks.push("[" + p.scope + "]");
  if (p.attested) marks.push("[attested]");
  if (p.lifecycle) marks.push("[" + p.lifecycle + "]");
  const head = "─── " + idx + ". " + (one(p.name) || "(unnamed)") +
    " [" + (one(p.entity_type) || "?") + "]" + (marks.length ? " " + marks.join(" ") : "") + " ───";
  const lines = [head];

  // Status line: corroboration first (it separates confirmed from assumption), then
  // freshness and HOW the hit matched (keyword hits on exact names outrank fuzzy ones).
  const bits = [];
  bits.push(Number.isInteger(p.sources) ? "sources: " + p.sources : "sources: ?");
  bits.push("updated: " + (one(p.updated) || "?"));
  if (opts.via) bits.push("match: " + opts.via);
  // WP-C stale marker (contract): opt-in via opts.staleAfterDays so callers that
  // do not track usage (and every pre-WP-C test fixture) render byte-unchanged.
  // The predicate itself never fires without CONFIRMED status; the never-observed
  // case marks too — unproven-since-import IS the information the owner asked for.
  if (opts.staleAfterDays) {
    const sm = staleMarkerText(p, opts);
    if (sm) bits.push(sm);
  }
  lines.push(bits.join(" | "));

  // The literal "do I need this now" field. Indexed for months, never shown until now.
  if (p.applies_when) lines.push("applies when: " + one(p.applies_when).slice(0, 160));

  // Links: authoritative edges name their targets (few, actionable); advisory ones
  // give counts only, so a hub page cannot inflate every card that touches it.
  const linkBits = [];
  const sup = Array.isArray(p.supersedes) ? p.supersedes.filter(Boolean) : [];
  // Bitemporal display (WP-B): every bit here builds from PRESENT fields only.
  // link_times mirrors front-matter linkTimes ({type|to: {valid_from, ...}});
  // points indexed before WP-B lack it, and their cards are byte-unchanged.
  const lt = (p.link_times && typeof p.link_times === "object") ? p.link_times : null;
  if (sup.length) {
    let since = "";
    if (lt) {
      for (const k of Object.keys(lt)) {
        const vf = lt[k] && lt[k].valid_from;
        if (String(k).indexOf("supersedes|") === 0 && isValidEdgeDate(vf)) { since = " (since " + vf + ")"; break; }
      }
    }
    linkBits.push("supersedes " + sup.slice(0, 2).join(", ") + (sup.length > 2 ? " +" + (sup.length - 2) : "") + since);
  }
  if (p.superseded_by) {
    let bit = "superseded by " + p.superseded_by;
    const t = lt && lt["superseded_by|" + p.superseded_by];
    const tf = t && typeof t === "object" ? t : {};
    // Entry fields first, then the point's own valid_from/invalid_at (person pages
    // carry their state window as page scalars). All-absent => plain old bit.
    const win = stateWindowText(firstEdgeDate([tf.valid_from, p.valid_from]),
                                firstEdgeDate([tf.valid_until, p.invalid_at]));
    if (win) bit += " " + win;
    linkBits.push(bit);
  }
  const relN = Array.isArray(p.related) ? p.related.length : 0;
  if (relN) linkBits.push("related " + relN);
  if (Number.isInteger(p.cooccur_n) && p.cooccur_n > 0) linkBits.push("cooccur " + p.cooccur_n);
  if (linkBits.length) lines.push("links: " + linkBits.join("; "));

  if (Array.isArray(p.keywords) && p.keywords.length) lines.push("keywords: " + p.keywords.slice(0, 6).join(", "));

  // Headline lesson: cheap insurance against skipping a page whose applies_when
  // undersells it. ONE bullet; the rest is behind the second door.
  if (p.headline) lines.push("> " + one(p.headline).slice(0, 200));

  // Footer states exactly what is NOT shown, ending the old silent-truncation
  // failure. Suppressed for genuinely complete-looking pages (one lesson, known)
  // and for legacy points where lesson_count predates indexing (never invent a number).
  if (Number.isInteger(p.lesson_count) && p.lesson_count > 1 && p.slug) {
    const tool = opts.readTool || "read_page";
    lines.push("(+" + (p.lesson_count - 1) + " more · " + tool + "(\"" + p.slug + "\"))");
  }
  return lines;
}

const MAX_KEYWORDS = 12;

/** Trimmed, comma-free, case-insensitively unique keywords; non-strings dropped. */
function cleanKeywords(list) {
  const seen = new Set(), out = [];
  for (const k of Array.isArray(list) ? list : String(list || "").split(",")) {
    if (typeof k !== "string") continue;
    const t = k.replace(/[,_\n]+/g, " ").replace(/\s+/g, " ").trim();
    if (t.length < 2 || t.length > 60 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase()); out.push(t);
  }
  return out;
}

const MAX_KEY_FILES = 5;
const MAX_SEE_ALSO  = 5;

/**
 * Keep key files that can be real: when the file's nearest existing ancestor is deep inside
 * a tree this process can see (three or more path segments, e.g. /Users/<name>/proj), the
 * file itself must exist; typos such as /cowork/dosc/x.md fail that. Paths in trees the
 * process cannot see (the container has no /Users/<name>/Documents) are kept. At most MAX_KEY_FILES.
 */
function keepRealKeyFiles(list) {
  const ok = (entry) => {
    const p = entry.split(" — ")[0].trim();
    let anc = p;
    while (anc.length > 1 && !fs.existsSync(anc)) anc = path.dirname(anc);
    if (anc === p) return true;
    return anc.split("/").filter(Boolean).length < 3;
  };
  return list.filter(ok).slice(0, MAX_KEY_FILES);
}

// Install-specific config: optional JSON file (MEMORY_WIKI_FORMAT_CONFIG) with
// { extraPageTypes: [...] } merged over the neutral base set. Unset, malformed
// or missing keys degrade to neutral defaults instead of throwing at load.
function loadWikiFormatConfig() {
  const p = process.env.MEMORY_WIKI_FORMAT_CONFIG;
  if (!p) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch (_) { return {}; }
}
const wfConfig = loadWikiFormatConfig();

// Neutral base set; install config may EXTEND it (extraPageTypes), so a live
// install can carry install-specific types without them living in code.
const VALID_TYPES = new Set([
  ...["task-type", "tool", "project", "general"],
  ...(Array.isArray(wfConfig.extraPageTypes) ? wfConfig.extraPageTypes : []),
]);
const PLACEHOLDER = /^(empty|untitled|no[- ]?(content|learnings?)|new[- ]chat)\b/i;

module.exports = {
  slugify,
  pageFile,
  readWikiPage,
  parseBlockSequence,
  splitFrontmatter,
  pageForSummary,
  parsePage,
  linksFromMeta,
  SAFE_SLUG_RE,
  isSafeSlug,
  EDGE_TIME_FIELDS,
  isValidEdgeDate,
  firstEdgeDate,
  stateWindowText,
  shadowValidityText,
  isStale,
  staleMarkerText,
  cardFromPayload,
  MAX_KEYWORDS,
  cleanKeywords,
  MAX_KEY_FILES,
  MAX_SEE_ALSO,
  keepRealKeyFiles,
  VALID_TYPES,
  PLACEHOLDER,
};
