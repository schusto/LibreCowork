'use strict';
// transport.js — OpenAI-compatible chat-completions transport for the MM model
// layer (handover 2026-12, Part A). Contract: core/model.js §143ff —
//   call({ tier, model, input, key }) -> Promise<{ verdict, usage }>
// Degrade-not-throw: every failure path returns a disabled verdict with a
// reason code; the transport never rejects (the model layer also catches, but
// a disabled verdict here keeps the reason honest).

const { buildMessages, SYSTEM_PROMPT } = require('./extraction-prompt');

const DEFAULT_TIMEOUT_MS = 120000;

// MM-113: the LINK tier is a pair judgment, not an extraction. When the call
// site supplies no promptText the transport falls back to this minimal judge
// instruction (the prompt-store slot 'link-judge' text normally wins). The
// extraction SYSTEM_PROMPT must NEVER wrap a link-tier call: under it the
// model answers {"proposals":[]} and the judge produces zero verdicts.
const LINK_JUDGE_FALLBACK_SYSTEM_PROMPT = [
  'You judge whether two knowledge-base pages should be linked.',
  'Decide if the two pages below are genuinely related: do they cover the same subject, workflow, or decision, such that following a link between them helps?',
  'Answer JSON only, no prose, no code fences, starting with { :',
  '{"follow": true|false, "why": "one sentence naming the concrete shared subject"}',
].join('\n');

  // ── MM-149: the extraction quality gate (sentence completeness) ──────────
// The shared normalization path (normalizeItems) is the ONE choke point
// both the old `proposals` path and the MM-104 combined-section path pass
// through, so a structural check here covers BOTH ingestion surfaces
// (the personal section's own gates live in ingest-loop.js and are
// untouched). Defect this gates (MM-149, live store 2026-12-28): a lesson
// cut mid-sentence reached the ledger ("... Transitioning to adulthood.
// Traveled with"), and the page projection inherited the truncation.
//
// CONSERVATIVE BY DESIGN (false rejection loses a fact; false accept
// pollutes the ledger): reject ONLY a clear cut — the trimmed text
// ending on a LOWERCASE letter with no terminal punctuation (. ! ? …
// " ” ) ]), the handover's example rule. A word-final uppercase letter
// ("för lokal AI") passes: the live store holds confirmed facts of that
// shape. Known false-rejection surface: a lesson ending on a filename or
// command ("./build.sh") is rejected; the reason surfaces in the run
// summary, so an operator can see what the gate dropped. A MINIMUM-LENGTH floor is NOT added here: the personal
// section already enforces its own < 8 floor in ingest-loop.js, and a
// transport-wide floor would silently drop legitimate short extraction
// facts (documented residual risk, MM-149).
//
// Residual risk (documented, not codeable): garbled-but-complete
// sentences ("groupers" as a model transcription error) pass this gate.
// The mitigation for those is prompt-level (extraction-prompt.js /
// combined-prompt.js), not a language detector (scope decision, MM-149).
function mm149LooksTruncated(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  // The handover's conservative rule, applied literally: reject ONLY a
  // text ending on a LOWERCASE letter with no terminal punctuation.
  // That is the shape of a mid-sentence cut ("... Transitioning to
  // adulthood. Traveled with"). A word-final uppercase letter ("för lokal
  // AI") passes: the live store holds confirmed facts of exactly that
  // shape, and a false rejection loses a fact.
  if (!/[a-z]$/.test(t)) return false;
  return !/[.!?…\u2026"\u201d)\]]$/.test(t);
}

// ── MM-161: the entity-shaped extraction item ─────────────────────────────
// The original memory MCP's extraction output is a JSON array of NAMED
// ENTITIES: {name, type, slug, applies_when, keywords, retrospective:[{
// lesson, quote}]}. Design doc §6.1 ruling: EXTEND the transport to the
// entity shape (parity is the default), do not adapt the output. An entity
// flattens to ONE proposal per retrospective lesson, each carrying the
// entity as entity_hint so proposalToRow can derive the slug from the
// entity NAME (MM-161c) instead of the lesson text. The old flat
// {lesson,...} shape is unchanged (additive, MM-98 discipline).
const SCOPES = new Set(['collaboration', 'person', 'context']);

function mm161IsEntityCandidate(p) {
  return (
    p &&
    typeof p === 'object' &&
    !Array.isArray(p) &&
    (Array.isArray(p.retrospective) ||
      (typeof p.name === 'string' && p.retrospective !== undefined))
  );
}

function mm161SplitEntities(raw) {
  const items = [];
  const reasons = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!mm161IsEntityCandidate(item)) {
      items.push(item);
      continue;
    }
    const before = items.length;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const hint = {};
    if (name) hint.name = name;
    if (typeof item.type === 'string' && item.type.trim()) hint.type = item.type.trim();
    if (typeof item.slug === 'string' && item.slug.trim()) hint.slug = item.slug.trim();
    if (typeof item.applies_when === 'string' && item.applies_when.trim())
      hint.applies_when = item.applies_when.trim();
    if (Array.isArray(item.keywords)) {
      const kw = item.keywords.filter((k) => typeof k === 'string' && k.trim());
      if (kw.length) hint.keywords = kw;
    }
    // The original's entity shape carries no scope; the port's contract
    // (entity_hint.scope, required by mapProposal) does. Method lessons are
    // collaboration-scope by domain (the extraction pass produces 'world'
    // rows with collaboration scope everywhere else in the port).
    if (typeof item.scope === 'string' && SCOPES.has(item.scope)) hint.scope = item.scope;
    else hint.scope = 'collaboration';
    const retros = Array.isArray(item.retrospective) ? item.retrospective : [];
    for (const r of retros) {
      if (!r || typeof r !== 'object') continue;
      const lesson = typeof r.lesson === 'string' ? r.lesson.trim() : '';
      if (!lesson) continue;
      const proposal = { lesson, verification_status: 'unverified' };
      if (typeof r.quote === 'string' && r.quote.trim()) proposal.quote = r.quote.trim();
      if (name || hint.type) proposal.entity_hint = Object.assign({}, hint);
      items.push(proposal);
    }
    if (items.length === before) {
      reasons.push('malformed:entity-item (no usable retrospective lessons)');
    }
  }
  return { items, reasons };
}

// MM-161 §6.5: the original appends "/no_think" to the system prompt and
// sends enable_thinking:false. Without it Qwen3 burns the token budget on
// hidden reasoning (2026-11-17 measurement: 20/20 extractions silently
// learned nothing). The marker is appended at the WIRE level and is
// idempotent, so prebuilt-message paths (combined, link, topic) are covered
// too; a message that already ends with /no_think is not doubled. The topic
// tier has no system message: the marker rides on the last message.
function mm161MarkNoThink(messages) {
  const marked = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : messages;
  if (!Array.isArray(marked) || !marked.length) return marked;
  let idx = marked.findIndex((m) => m && m.role === 'system');
  if (idx === -1) idx = marked.length - 1;
  const last = marked[idx];
  const content = String((last && last.content) || '');
  if (/\/no_think\s*$/.test(content)) return marked;
  marked[idx] = { ...last, content: `${content}\n/no_think` };
  return marked;
}

function createExtractionTransport(opts = {}) {
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
  const apiKey = opts.apiKey || '';
  const defaultModel = opts.model || null; // per-call req.model wins
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;

  if (!baseUrl) throw new Error('transport: baseUrl is required');
  if (!fetchImpl) throw new Error('transport: no fetch implementation available');

  function disabled(reason) {
    return { verdict: { verdict: 'disabled', disabled: true, reason, proposals: [] } };
  }

  // Tolerate code fences and surrounding prose: take the first balanced-ish
  // { ... } span and parse it. Garbage in -> null -> disabled verdict.
  // MM-161: the original's extraction output is a BARE JSON ARRAY of entity
  // items (work-graph-prompt.md); when '[' leads the output, try the array
  // span first, then fall back to the object span.
  function extractJson(text) {
    const t = String(text == null ? '' : text);
    const arrStart = t.indexOf('[');
    const objStart = t.indexOf('{');
    if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
      const arrEnd = t.lastIndexOf(']');
      if (arrEnd > arrStart) {
        try {
          const v = JSON.parse(t.slice(arrStart, arrEnd + 1));
          if (Array.isArray(v)) return v;
        } catch (_) {
          /* fall through to the object span */
        }
      }
    }
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(t.slice(start, end + 1));
    } catch (_) {
      return null;
    }
  }


  // MM-98 normalization, extracted verbatim so the old `proposals` path and
  // the new MM-104 section path share ONE implementation (no drift):
  //   - accepts lesson OR statement (the personal shape has no lesson);
  //   - statement/subject/quote/kind/scope pass through ADDITIVELY;
  //   - malformed items (no usable text) are dropped, good ones kept.
  function normalizeItems(items) {
    return items
      .filter(
        (p) =>
          p &&
          typeof p === 'object' &&
          ((typeof p.lesson === 'string' && p.lesson.trim()) ||
            (typeof p.statement === 'string' && p.statement.trim())) &&
          // MM-149: drop items whose text is a clear mid-sentence cut.
          !mm149LooksTruncated(
            typeof p.lesson === 'string' && p.lesson.trim() ? p.lesson : p.statement,
          ),
      )
      .map((p) => {
        const out = {
          lesson:
            typeof p.lesson === 'string' && p.lesson.trim() ? p.lesson.trim() : p.statement.trim(),
          verification_status: 'unverified',
        };
        if (typeof p.quote === 'string' && p.quote) out.quote = p.quote;
        if (typeof p.kind === 'string') out.kind = p.kind;
        if (typeof p.scope === 'string') out.scope = p.scope;
        if (typeof p.statement === 'string') out.statement = p.statement;
        // MM-146: subject passes through additively for BOTH sections — the
        // combined envelope's extraction items now carry an optional subject
        // (same field, same additive rule as the personal section's).
        if (typeof p.subject === 'string') out.subject = p.subject;
        // MM-161: entity_hint passes through additively (flattened entity
        // items carry name/type/slug/applies_when/keywords). The old flat
        // shape never carries it, so existing behavior is unchanged.
        if (p.entity_hint && typeof p.entity_hint === 'object') out.entity_hint = p.entity_hint;
        return out;
      });
  }

  // MM-104 (D5): parse ONE section of the combined envelope with
  // SECTION-LEVEL TOLERANCE. A section that is missing, not an array, or
  // whose items are ALL malformed yields { proposals: [], reason }; a section
  // with at least one usable item yields { proposals, } and NO reason.
  // Malformed items WITHIN a section are dropped, good ones kept (the same
  // filter normalizeItems applies). The call is never wholly lost because of
  // one bad section: partial success degrades per section, not per call.
  function parseSection(raw) {
    if (!Array.isArray(raw)) {
      return { proposals: [], reason: 'malformed-section (missing or not an array)' };
    }
    // MM-161: entity-shaped items flatten to one proposal per retrospective
    // lesson BEFORE normalization (the combined extraction section may carry
    // the original's entity output shape).
    const norm = mm161SplitEntities(raw);
    const proposals = normalizeItems(norm.items);
    if (proposals.length === 0 && raw.length > 0) {
      return {
        proposals: [],
        reason: norm.reasons.length ? norm.reasons[0] : 'malformed-section (no usable items)',
      };
    }
    const out = { proposals };
    // MM-149: gate reasons must SURFACE (same honesty discipline as the
    // personal section's malformed:* reasons in ingest-loop.js). A section
    // that lost items to the truncation gate carries a per-item reason;
    // the section itself is never wholly lost because of one bad item (D5).
    const dropped = norm.items.filter(
      (p) =>
        p &&
        typeof p === 'object' &&
        ((typeof p.lesson === 'string' && p.lesson.trim()) ||
          (typeof p.statement === 'string' && p.statement.trim())) &&
        mm149LooksTruncated(
          typeof p.lesson === 'string' && p.lesson.trim() ? p.lesson : p.statement,
        ),
    ).length;
    if (dropped > 0) out.reasons = [`malformed:incomplete-sentence x${dropped}`];
    if (norm.reasons.length) out.reasons = (out.reasons || []).concat(norm.reasons);
    return out;
  }

  async function call(req = {}) {
    const model = req.model || defaultModel;
    if (!model) return disabled('no model id for this tier');

    // MM-113: the LINK tier builds a pair-judgment request, NOT the extraction
    // envelope. Prebuilt messages (MM-104 combined tier) still win; then the
    // link tier: system = req.promptText (the prompt-store 'link-judge' text)
    // or the built-in fallback, user = req.input VERBATIM (no 'Transcript:'
    // prefix). Every other tier keeps the byte-identical pre-MM-113
    // construction: extraction-prompt buildMessages(req.input).
    let messages;
    if (Array.isArray(req.messages) && req.messages.length) {
      messages = req.messages;
    } else if (req.tier === 'link') {
      const system =
        typeof req.promptText === 'string' && req.promptText.trim()
          ? req.promptText
          : LINK_JUDGE_FALLBACK_SYSTEM_PROMPT;
      messages = [
        { role: 'system', content: system },
        { role: 'user', content: String(req.input == null ? '' : req.input) },
      ];
    } else if (req.tier === 'recurrence') {
      // MM-175 S3b DEFECT FIX (measured on the first live dry-run, 2026-12-26):
      // the recurrence tier rode the generic extraction-envelope construction,
      // so the extraction SYSTEM_PROMPT demanded entity/bare-array output and
      // the judge's '{"confirm":…,"reason":…}' contract was structurally
      // unreachable: every cluster degraded to 'unparseable verdict output'
      // while the process exited 0. Same precedent as the personal tier below:
      // a tier with its OWN complete prompt must not be wrapped. system =
      // req.promptText (recurrence-judge judgePrompt()'s instruction), user =
      // req.input VERBATIM (the side-by-side statements).
      const system =
        typeof req.promptText === 'string' && req.promptText.trim()
          ? req.promptText
          : LINK_JUDGE_FALLBACK_SYSTEM_PROMPT; // only reachable on misuse; harmless shape guard
      messages = [
        { role: 'system', content: system },
        { role: 'user', content: String(req.input == null ? '' : req.input) },
      ];
    } else if (req.tier === 'personal') {
      // MM-161: the personal tier carries its OWN complete prompt (the
      // store text + PERSONAL_OUTPUT_SHAPE, assembled by the personal pass
      // into req.input). Wrapping it in the method-lesson extraction
      // SYSTEM_PROMPT would demand the entity/bare-array shape the personal
      // path cannot parse (MM-100's contract). No system prompt: the input
      // IS the prompt. The proposals envelope below parses its reply.
      messages = [{ role: 'user', content: String(req.input == null ? '' : req.input) }];
    } else if (req.tier === 'topic') {
      // MM-142: the topic tier answers with ONE LINE of text, not a proposals
      // JSON envelope. The extraction system prompt (buildMessages) would wrap
      // it and the proposals parser would reject the plain-text answer
      // (proposals:[]). Same verbatim-user construction as the link tier, no
      // system prompt: the topic instruction travels in req.input itself.
      messages = [{ role: 'user', content: String(req.input == null ? '' : req.input) }];
    } else {
      messages = buildMessages(req.input);
    }

    // MM-161f: the existing-entity section rides OUTSIDE the memo key (the
    // key is built in core/model.js from tier + shaped input + promptHash).
    // The transport appends it to the USER message at the wire level: a memo
    // HIT never reaches here (the cached verdict is served), so the context
    // only affects calls that are NOT memo hits — exactly the semantics the
    // D6 replay contract needs. Empty context => byte-identical construction.
    const mm161fContext =
      typeof req.mm161fContext === 'string' && req.mm161fContext ? req.mm161fContext : '';
    if (mm161fContext && (req.tier === 'extraction' || req.tier === 'combined')) {
      const userIdx = messages.findIndex((m) => m && m.role === 'user');
      if (userIdx !== -1) {
        messages = messages.map((m, i) =>
          i === userIdx ? { ...m, content: `${String(m.content || '')}\n\n${mm161fContext}` } : m,
        );
      }
    }

    // MM-161 §6.5: the thinking-off marker + structured switch ride on EVERY
    // tier at the wire level (idempotent; see mm161MarkNoThink).
    messages = mm161MarkNoThink(messages);

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    let res;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, stream: false, enable_thinking: false }),
        signal: controller ? controller.signal : undefined,
      });
    } catch (e) {
      if (timer) clearTimeout(timer);
      return disabled(`transport fetch failed: ${e && e.message}`);
    }
    if (timer) clearTimeout(timer);

    if (!res || res.ok !== true) {
      return disabled(`endpoint returned HTTP ${res ? res.status : 'no response'}`);
    }

    let body;
    try {
      body = await res.json();
    } catch (_) {
      return disabled('endpoint returned non-JSON body');
    }

    const choice = body && body.choices && body.choices[0];
    const content =
      choice && choice.message && typeof choice.message.content === 'string'
        ? choice.message.content
        : '';
    const parsed = extractJson(content);

    // usage: provider reports prompt/completion tokens; the cost meter reads
    // input_tokens/output_tokens (core/model.js createMeter.record).
    const u = body && typeof body.usage === 'object' && body.usage ? body.usage : {};
    const usage = {};
    const it = Number(u.prompt_tokens != null ? u.prompt_tokens : u.input_tokens) || 0;
    const ot = Number(u.completion_tokens != null ? u.completion_tokens : u.output_tokens) || 0;
    if (it || ot) {
      usage.input_tokens = it;
      usage.output_tokens = ot;
    }

    // ── MM-113: the LINK tier returns the RAW judge text. verdictText() in
    // link-growth.js reads verdict.text; returning normalized proposal
    // OBJECTS here made verdictText return null, pairCheck return null, and
    // the pair skipped WITHOUT counting against the budget (the 401-call,
    // zero-link defect). The disabled paths above are unchanged for this tier.
    if (req.tier === 'link' || req.tier === 'recurrence') {
      // MM-175 S3b: recurrence joins the raw-text passthrough (parseVerdict in
      // recurrence-judge.js scans the text itself; routing it through the
      // proposals normalizer destroyed every judge verdict, the exact MM-113
      // failure mode documented above).
      return { verdict: { verdict: 'ok', text: content }, usage };
    }
    // MM-142: the topic tier returns the RAW one-line answer as verdict.text;
    // parseTopicAnswer in ingest-passes.js reads it. The proposals envelope
    // below would reject a plain-text topic (proposals:[] -> the pass falls
    // back to the bucket name, silently losing the topic).
    if (req.tier === 'topic') {
      return { verdict: { verdict: 'ok', text: content }, usage };
    }

    // ── NEW PATH (MM-104): combined envelope {"extraction": [...], "personal": [...]}
    // Detection: `proposals` absent AND at least one section key present.
    // Verdict contract for the Step 2/3 consumers (route on `sections`):
    //   { verdict: 'ok',
    //     sections: {
    //       extraction: { proposals: [...], reason? },
    //       personal:   { proposals: [...], reason? },
    //     } }
    // A section with `reason` produced no proposals (malformed/missing/
    // all-malformed items); the other section is unaffected (D5). An empty
    // array IS valid: { proposals: [] } with no reason means "the model
    // correctly found nothing here". Items are normalized exactly like the
    // old path (normalizeItems: lesson OR statement, additive passthrough).
    // Routing of the two sections to their consumers is Step 3's job; this
    // transport stays additive and does not touch ingest-loop/ingest-passes.
    if (
      (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.proposals)) &&
      parsed &&
      typeof parsed === 'object' &&
      (Array.isArray(parsed.extraction) || Array.isArray(parsed.personal))
    ) {
      return {
        verdict: {
          verdict: 'ok',
          sections: {
            extraction: parseSection(parsed.extraction),
            personal: parseSection(parsed.personal),
          },
        },
        usage,
      };
    }

    // ── MM-161 ENTITY PATH: a bare JSON array of entity items (the original
    // work-graph output shape), or a single entity object. Each entity
    // flattens to one proposal per retrospective lesson carrying entity_hint.
    if (
      Array.isArray(parsed) ||
      (parsed && typeof parsed === 'object' && Array.isArray(parsed.retrospective))
    ) {
      const entities = Array.isArray(parsed) ? parsed : [parsed];
      const norm = mm161SplitEntities(entities);
      const proposals = normalizeItems(norm.items);
      const reasons = norm.reasons.slice();
      const dropped = norm.items.filter(
        (p) =>
          p &&
          typeof p === 'object' &&
          ((typeof p.lesson === 'string' && p.lesson.trim()) ||
            (typeof p.statement === 'string' && p.statement.trim())) &&
          mm149LooksTruncated(
            typeof p.lesson === 'string' && p.lesson.trim() ? p.lesson : p.statement,
          ),
      ).length;
      if (dropped > 0) reasons.push(`malformed:incomplete-sentence x${dropped}`);
      if (reasons.length) return { verdict: { verdict: 'ok', proposals, reasons }, usage };
      return { verdict: { verdict: 'ok', proposals }, usage };
    }

    // ── OLD PATH (unchanged, byte-identical): `proposals` envelope ─────────
    if (!parsed || !Array.isArray(parsed.proposals)) {
      return disabled('unparseable model output (no proposals JSON)');
    }

    // MM-98: two proposal shapes travel through this transport. Extraction
    // emits { lesson, ... }; the personal-learning pass's prompt
    // (PERSONAL_OUTPUT_SHAPE) emits { statement, ... } with no lesson. The
    // filter accepts either; statement/subject pass through ADDITIVELY when
    // present, so the extraction pass (which ignores them) is unchanged.
    // MM-161: proposals may MIX flat items and entity-shaped items; the
    // entity items flatten first (additive: a pure-flat array is unchanged).
    const norm = mm161SplitEntities(parsed.proposals);
    const proposals = normalizeItems(norm.items);

    // MM-149: surface gate drops on the old path too (additive verdict
    // field; the consumer records the reason, the transport stays silent).
    const dropped = norm.items.filter(
      (p) =>
        p &&
        typeof p === 'object' &&
        ((typeof p.lesson === 'string' && p.lesson.trim()) ||
          (typeof p.statement === 'string' && p.statement.trim())) &&
        mm149LooksTruncated(
          typeof p.lesson === 'string' && p.lesson.trim() ? p.lesson : p.statement,
        ),
    ).length;
    if (dropped > 0 || norm.reasons.length) {
      const reasons = norm.reasons.slice();
      if (dropped > 0) reasons.push(`malformed:incomplete-sentence x${dropped}`);
      return {
        verdict: {
          verdict: 'ok',
          proposals,
          // MM-149: additive honesty field — WHY items disappeared. The
          // consumer (ingest-loop) records it in the run summary.
          reasons,
        },
        usage,
      };
    }

    return { verdict: { verdict: 'ok', proposals }, usage };
  }

  return { call, _systemPrompt: SYSTEM_PROMPT };
}

module.exports = {
  createExtractionTransport,
  LINK_JUDGE_FALLBACK_SYSTEM_PROMPT,
  // MM-149: exported for tests; the transport itself only uses it internally.
  mm149LooksTruncated,
  // MM-161: exported for tests; the transport itself only uses them internally.
  mm161SplitEntities,
  mm161MarkNoThink,
};
