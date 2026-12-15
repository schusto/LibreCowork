'use strict';
// transport.js — OpenAI-compatible chat-completions transport for the MM model
// layer (handover 2026-12, Part A). Contract: core/model.js §143ff —
//   call({ tier, model, input, key }) -> Promise<{ verdict, usage }>
// Degrade-not-throw: every failure path returns a disabled verdict with a
// reason code; the transport never rejects (the model layer also catches, but
// a disabled verdict here keeps the reason honest).

const { buildMessages, SYSTEM_PROMPT } = require('./extraction-prompt');

const DEFAULT_TIMEOUT_MS = 120000;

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
            (typeof p.statement === 'string' && p.statement.trim())),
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
    return { proposals };
  }

  async function call(req = {}) {
    const model = req.model || defaultModel;
    if (!model) return disabled('no model id for this tier');

    // MM-104: the combined call site supplies PREBUILT messages from
    // combined-prompt.js buildCombinedMessages (two prompt texts + envelope
    // spec + cleaned transcript). Without req.messages the request body is
    // byte-identical to before: extraction-prompt buildMessages(req.input).
    const messages =
      Array.isArray(req.messages) && req.messages.length ? req.messages : buildMessages(req.input);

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

    return { verdict: { verdict: 'ok', proposals }, usage };
  }

  return { call, _systemPrompt: SYSTEM_PROMPT };
}

module.exports = { createExtractionTransport };
