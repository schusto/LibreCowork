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
  function extractJson(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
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
    const proposals = normalizeItems(raw);
    if (proposals.length === 0 && raw.length > 0) {
      return { proposals: [], reason: 'malformed-section (no usable items)' };
    }
    const out = { proposals };
    // MM-149: gate reasons must SURFACE (same honesty discipline as the
    // personal section's malformed:* reasons in ingest-loop.js). A section
    // that lost items to the truncation gate carries a per-item reason;
    // the section itself is never wholly lost because of one bad item (D5).
    const dropped = raw.filter(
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

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    let res;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, stream: false }),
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
    if (req.tier === 'link') {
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

    // ── OLD PATH (unchanged, byte-identical): `proposals` envelope ─────────
    if (!parsed || !Array.isArray(parsed.proposals)) {
      return disabled('unparseable model output (no proposals JSON)');
    }

    // MM-98: two proposal shapes travel through this transport. Extraction
    // emits { lesson, ... }; the personal-learning pass's prompt
    // (PERSONAL_OUTPUT_SHAPE) emits { statement, ... } with no lesson. The
    // filter accepts either; statement/subject pass through ADDITIVELY when
    // present, so the extraction pass (which ignores them) is unchanged.
    const proposals = normalizeItems(parsed.proposals);

    // MM-149: surface gate drops on the old path too (additive verdict
    // field; the consumer records the reason, the transport stays silent).
    const dropped = parsed.proposals.filter(
      (p) =>
        p &&
        typeof p === 'object' &&
        ((typeof p.lesson === 'string' && p.lesson.trim()) ||
          (typeof p.statement === 'string' && p.statement.trim())) &&
        mm149LooksTruncated(
          typeof p.lesson === 'string' && p.lesson.trim() ? p.lesson : p.statement,
        ),
    ).length;
    if (dropped > 0) {
      return {
        verdict: {
          verdict: 'ok',
          proposals,
          // MM-149: additive honesty field — WHY items disappeared. The
          // consumer (ingest-loop) records it in the run summary.
          reasons: [`malformed:incomplete-sentence x${dropped}`],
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
};
