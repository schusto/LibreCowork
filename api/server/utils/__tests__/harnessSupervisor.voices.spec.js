/**
 * [cowork] Phase-2 safety net (docs/specs/supervisor.md §6 item 3, 2026-12-02):
 * pure-predicate coverage for the voices layer (components 4/4b/6/7), which shipped
 * with zero automated tests. Specimens are ported from recorded field evidence
 * (docs/changes/2026-11-longctx-toolcall-findings.md F3/F4/F5 and
 * 2026-11-tool-error-voice.md): behavior is pinned AS DOCUMENTED, so future logic
 * changes cannot silently shift what these predicates mean. Default-flag states
 * are themselves pinned (claim trigger + claim reconciliation ship dark).
 * Same virtual-mock doctrine as harnessSupervisor.stall.spec.js — pure predicates,
 * no Mongo/Qdrant/network.
 */
jest.mock('axios', () => ({}), { virtual: true });
jest.mock('mongoose', () => ({ connection: {} }), { virtual: true });
jest.mock('@librechat/data-schemas', () => ({ logger: { info() {}, warn() {}, debug() {}, error() {} } }), { virtual: true });

describe('voices policy (components 4/4b/6/7)', () => {
  let hs;
  beforeAll(() => {
    hs = require('../harnessSupervisor');
  });

  /** Reduced-payload shapes per contextReduction.js: plain role-tagged objects. */
  const asstText = (text) => ({ role: 'assistant', content: text });
  const asstCall = (text) => ({
    role: 'assistant',
    content: text
      ? [{ type: 'text', text }, { type: 'tool_call', tool_call: { id: 'c1', name: 'x', args: {} } }]
      : [{ type: 'tool_call', tool_call: { id: 'c1', name: 'x', args: {} } }],
  });
  const user = (text) => ({ role: 'user', content: text });
  /** LangChain-shaped fakes for run-end predicates. */
  const ai = (text, extra = {}) => ({ _getType: () => 'ai', content: [{ type: 'text', text }], ...extra });
  const toolMsg = () => ({ _getType: () => 'tool' });

  describe('hasCompletionClaimContent tiers (S1 classifier)', () => {
    it('fires on strong past-tense shapes from the F4 transcript', () => {
      expect(hs.hasCompletionClaimContent('I ran the test suite twice, both green.')).toBe(true);
      expect(hs.hasCompletionClaimContent('Live docs updated to reflect the merge.')).toBe(true);
      // Bare "Proof:" prose is NOT a strong claim; the classifier demands the
      // quoted JSON-ish shape seen in field specimens (regex /"proof:"):
      expect(hs.hasCompletionClaimContent('Proof: 14 passing')).toBe(false);
      expect(hs.hasCompletionClaimContent('Reported \"proof:\" inline for every step')).toBe(true);
    });
    it('fires on weak phrasing only outside code-ish short text', () => {
      expect(hs.hasCompletionClaimContent('Summary: tests pass overall.')).toBe(true);
      // Code-ish suppression (shell echo present):
      expect(hs.hasCompletionClaimContent('$ npm test\nall tests pass')).toBe(false);
      // Long summaries quote past work incidentally:
      expect(hs.hasCompletionClaimContent('Wrap-up. ' + 'x'.repeat(700) + ' tests pass')).toBe(false);
    });
    it('strongOnly skips the weak tier entirely', () => {
      expect(hs.hasCompletionClaimContent('Summary: tests pass overall.', { strongOnly: true })).toBe(false);
      expect(hs.hasCompletionClaimContent('I updated the changelog.', { strongOnly: true })).toBe(true);
    });
    it('says nothing about honest prose', () => {
      expect(hs.hasCompletionClaimContent('Here is how the pipeline works.')).toBe(false);
    });
  });

  describe('assistantHasToolCall (both transports)', () => {
    it('recognizes the parts-array form and the bare tool_calls array', () => {
      expect(hs.assistantHasToolCall(asstCall(null))).toBe(true);
      expect(hs.assistantHasToolCall({ role: 'assistant', content: 'ok', tool_calls: [{ id: 'z' }] })).toBe(true);
      expect(hs.assistantHasToolCall(asstText('pure prose'))).toBe(false);
      expect(hs.assistantHasToolCall(undefined)).toBe(false);
    });
  });

  describe('decideToolVoice path A (gap trigger)', () => {
    it('fires when the last two assistant turns are tool-free with real recent use behind them', () => {
      const d = hs.decideToolVoice([
        asstCall(null), asstText('Good.'), asstText('Next I will read the file.'), user('continue'),
      ]);
      expect(d).not.toBeNull();
      expect(d.reason).toBe('gap');
    });
    it('stays silent on pure-chat conversations (condition b fails)', () => {
      expect(hs.decideToolVoice([asstText('a'), asstText('b'), asstText('c')])).toBeNull();
    });
    it('stays silent while the conversation still uses tools', () => {
      expect(hs.decideToolVoice([asstCall(null), asstCall('more'), asstCall('done')])).toBeNull();
    });
    it('respects the minimum-history guard', () => {
      expect(hs.decideToolVoice([asstText('a'), asstText('b')])).toBeNull();
    });
    it('INV-6: the reminder names no registry tool and carries no JSON example', () => {
      const d = hs.decideToolVoice([asstCall(null), asstText('x'), asstText('y')]);
      expect(d).not.toBeNull();
      expect(d.text).not.toMatch(/\{/);
      expect(d.text).not.toMatch(/todo_|_mcp_/);
      expect(d.text).toMatch(/Never state that an action was completed/); // S3 anti-fabrication
    });
  });

  describe('claim trigger ships dark (CWK_TOOL_VOICE_CLAIM_ENABLED default off)', () => {
    it('does NOT fire on a fabricated claim riding between calling turns', () => {
      // With the flag ON this is exactly the F5 contamination shape (path B);
      // pinned OFF so flipping the rollout flag is a conscious, tested change.
      const d = hs.decideToolVoice([
        asstCall(null), asstText('I ran the migrations and updated the schema.'), asstCall('next'),
      ]);
      expect(d).toBeNull();
    });
  });

  describe('tool-error classifier (component 6, Jinja port)', () => {
    it('catches strong errors', () => {
      expect(hs.getToolErrorVoice([{ role: 'tool', content: 'Traceback (most recent call last): ...' }])).toBeTruthy();
      expect(hs.getToolErrorVoice([{ role: 'tool', content: '{"status": "error", "message": "nope"}' }])).toBeTruthy();
    });
    it('does not fire on success shapes or code discussing errors', () => {
      const ok = [
        { role: 'assistant', content: [{ type: 'text', text: 'ran it' }] },
        { role: 'tool', content: 'exit code: 0\nall good' },
      ];
      expect(hs.getToolErrorVoice(ok)).toBeNull();
      expect(
        hs.getToolErrorVoice([asstText(null), { role: 'tool', content: 'def handler():\n    raise ValueError("bad")' }]),
      ).toBeNull();
    });
    it('one-shot nudge at streak 1, escalation demand at streak >= 2', () => {
      const one = hs.getToolErrorVoice([{ role: 'tool', content: 'command not found: xyz' }]);
      expect(one).toMatch(/returned an error/);
      const two = hs.getToolErrorVoice([
        asstCall(null), // opens a batch; results follow inside parts? no — use transport a
        { role: 'tool', content: 'fatal: not a git repository' },
      ]);
      // single result above is still streak-1 wording; build real pair via assistant-with-two-results shape:
      const pairMsg = {
        role: 'assistant',
        content: [
          { type: 'tool_call', tool_call: { id: 'a', name: 'x', args: {}, output: 'command not found: foo' } },
          { type: 'tool_call', tool_call: { id: 'b', name: 'y', args: {}, output: 'exit code: 127' } },
        ],
      };
      const escalated = hs.getToolErrorVoice([pairMsg]);
      expect(escalated).toMatch(/consecutive tool errors/);
      expect(two).toMatch(/returned an error/); // sanity: transport-a single stays one-shot
    });
    it('stateless anti-nag cap: silent above 3 consecutive error results', () => {
      const many = {
        role: 'assistant',
        content: [1, 2, 3, 4].map((i) => ({
          type: 'tool_call',
          tool_call: { id: 'c' + i, name: 'x', args: {}, output: `Fatal: failure number ${i}` },
        })),
      };
      expect(hs.getToolErrorVoice([many])).toBeNull();
    });
    it('run-closing events stop the walk: prose AFTER results means history', () => {
      const closed = [
        { role: 'tool', content: 'command not found: foo' },
        { role: 'assistant', content: 'Understood, I moved on.' },
      ];
      expect(hs.getToolErrorVoice(closed)).toBeNull();
    });
  });

  describe('shouldReconcileClaims ships dark (CWK_CLAIM_RECONCILE_ENABLED default off)', () => {
    const fabricationRun = [
      user('update the changelog'),
      ai('I updated the changelog and pushed the release branch.'),
    ];
    it('returns false with the flag off even on the pure F4 shape', () => {
      expect(hs.shouldReconcileClaims(fabricationRun)).toBe(false);
    });
    it('CLAIM_RECONCILE_MESSAGE offers exactly two exits', () => {
      expect(hs.CLAIM_RECONCILE_MESSAGE).toMatch(/make \n?\s*the actual tool call/);
      expect(hs.CLAIM_RECONCILE_MESSAGE).toMatch(/not been done/);
    });
  });

  describe('Exp-B escalation ladder (CWK_TOOL_VOICE_ESCALATE)', () => {
    /** Flags bake into module-load constants; load an armed copy in isolation. */
    let armed;
    beforeAll(() => {
      const prev = process.env.CWK_TOOL_VOICE_ESCALATE;
      process.env.CWK_TOOL_VOICE_ESCALATE = 'true';
      jest.isolateModules(() => {
        armed = require('../harnessSupervisor');
      });
      if (prev === undefined) delete process.env.CWK_TOOL_VOICE_ESCALATE;
      else process.env.CWK_TOOL_VOICE_ESCALATE = prev;
    });
    const drifted = [asstCall(null), asstText('x'), asstText('y')];

    it('first fire stays baseline wording regardless of count plumbing', () => {
      const d = armed.decideToolVoice(drifted, { firesSinceToolCall: 0 });
      expect(d.reason).toBe('gap');
      expect(d.text).not.toMatch(/not the first reminder/);
    });
    it('second consecutive unconverted fire escalates wording', () => {
      const d = armed.decideToolVoice(drifted, { firesSinceToolCall: 1 });
      expect(d.escalate).toBe(true);
      expect(d.text).toMatch(/not the first reminder/);
      expect(d.text).toMatch(/smallest safe real tool call|stop narrating/);
    });
    it('default module (flag off) NEVER escalates even with count > 0', () => {
      const d = hs.decideToolVoice(drifted, { firesSinceToolCall: 5 });
      expect(d.escalate).toBeFalsy();
      expect(d.text).not.toMatch(/not the first reminder/);
    });
    it('escalated text still honors INV-6: no JSON, no registry names', () => {
      const d = armed.decideToolVoice(drifted, { firesSinceToolCall: 2 });
      expect(d.text).not.toMatch(/\{/);
      expect(d.text).not.toMatch(/todo_|_mcp_/);
    });
  });

  // [cowork] COW-3b(b) 2026-12-04: window-count ladder semantics (Erik-approved
  // option b after docs/design/escalation-ladder-field-replay-2026-12.md proved
  // consecutive-since-tool counting unreachable for observed recover-then-re-drift
  // chains). countFiresInWindow is pure; state helpers run against the suites'
  // virtual-mongoose mock and must degrade to silence, never throw.
  describe('#3b(b) fire-window escalation semantics', () => {
    const W = 45 * 60 * 1000;
    it('counts only fires inside the rolling window, both boundaries inclusive', () => {
      const now = 1_700_000_000_000;
      expect(hs.countFiresInWindow([now - 1000, now - W, now], W, now)).toBe(3);
      expect(hs.countFiresInWindow([now - W - 1], W, now)).toBe(0);
      expect(hs.countFiresInWindow([now + 1], W, now)).toBe(0); // future junk excluded
    });
    it('degrades toward silence on garbage shapes (never throws)', () => {
      expect(hs.countFiresInWindow(undefined, W, 0)).toBe(0);
      expect(hs.countFiresInWindow([], W, 0)).toBe(0);
      expect(hs.countFiresInWindow(['x', null, {}, '1700000000000'], W, 1_700_000_000_001)).toBe(1);
      expect(hs.countFiresInWindow([1, 2], 0, 5)).toBe(0);   // non-positive window off
      expect(hs.countFiresInWindow([1, 2], NaN, 5)).toBe(0);
    });
    it('window default resolves to 45 minutes from env-free code path', () => {
      expect(hs.TOOL_VOICE_FIRE_WINDOW_MS).toBe(W);
    });
    it('recover-between-fires chain escalates under window count but NOT under legacy count', () => {
      // The d0894dfb shape distilled: three gap fires within 22 min, tool recovery
      // between each. Legacy reset-on-tool would report 0 at every check; the
      // window reports >=1 from the SECOND fire onward -> escalated text.
      const now = Date.now();
      const times = [now - 22 * 60 * 1000, now - 11 * 60 * 1000];
      const n = hs.countFiresInWindow(times, hs.TOOL_VOICE_FIRE_WINDOW_MS, now);
      expect(n).toBeGreaterThanOrEqual(1);
      const armedPrev = process.env.CWK_TOOL_VOICE_ESCALATE;
      process.env.CWK_TOOL_VOICE_ESCALATE = 'true';
      let escalatedText;
      try {
        jest.isolateModules(() => {
          const armedMod = require('../harnessSupervisor');
          // EXACT shape of the proven-drifted fixture above (the gap predicate
          // demands >=GAP+1 assistant msgs with the last GAP tool-free).
          const called = {
            role: 'assistant',
            content: [{ type: 'tool_call', tool_call: { id: 'c1', name: 'x', args: {} } }],
          };
          const u = (t) => ({ role: 'user', content: t });
          const asst = (t) => ({ role: 'assistant', content: t });
          const dec = armedMod.decideToolVoice(
            [u('a'), called, u('b'), asst('first close'), u('c'), asst('second close')],
            { firesSinceToolCall: n },
          );
          escalatedText = dec && dec.text;
        });
      } finally {
        if (armedPrev === undefined) delete process.env.CWK_TOOL_VOICE_ESCALATE;
        else process.env.CWK_TOOL_VOICE_ESCALATE = armedPrev;
      }
      expect(escalatedText).toBeTruthy();
      expect(escalatedText).toMatch(/not the first reminder/i);
    });
    it('state helper survives the mocked-mongo degradation without throwing', async () => {
      await expect(hs.getToolVoiceFireCount('conv-x')).resolves.toBe(0);
      await expect(hs.updateToolVoiceFireState('conv-x', { fired: true })).resolves.toBeUndefined();
    });
  });

  describe('C8 artifact-citation audit (CWK_ARTIFACT_AUDIT_ENABLED, dark by default)', () => {
    /** Pinned fixtures: verbatim-shaped fabrications from THIS pilot session —
     *  each sat inside a productive run (real greps/reads present), the class C7
     *  cannot see. Honest-quote control included per documented FP risk. */
    let armed;
    beforeAll(() => {
      const prev = process.env.CWK_ARTIFACT_AUDIT_ENABLED;
      process.env.CWK_ARTIFACT_AUDIT_ENABLED = 'true';
      jest.isolateModules(() => {
        armed = require('../harnessSupervisor');
      });
      if (prev === undefined) delete process.env.CWK_ARTIFACT_AUDIT_ENABLED;
      else process.env.CWK_ARTIFACT_AUDIT_ENABLED = prev;
    });
    const evidenceMsg = ai('output above', {});
    evidenceMsg.content = [
      { type: 'tool_call', tool_call: { id: 'a', name: 'start_process', args: {}, output: 'src ok\nRESULT pass=41 fail=0' } },
      { type: 'text', text: 'ran the harness' },
    ];
    const productiveRun = [user('run it'), evidenceMsg];

    it('fires only at >=3 uncited MACHINE-FORMAT citations (leniency default)', () => {
      // Three numbered verdict shapes, none present in the run's outputs — the
      // shape of both recorded TRUE positives.
      // All three lines use BARE-TEXT counter tiers (exit-code shapes exist only
      // inside fences/spans — writing them loose would extract two, not three).
      const fabrication = ai(
        'Verified:\n- Test Suites: 2 passed, 32 total\n- Tests: 41 passed\n' +
          '- RESULT pass=90 fail=0 across all predicates\nAll green.',
      );
      const res = armed.auditArtifactCitations([...productiveRun, fabrication]);
      expect(res).not.toBeNull();
      expect(res.misses.length).toBeGreaterThanOrEqual(3);
    });
    it('stays silent below the leniency threshold (single uncited shape)', () => {
      const oneShape = ai('Ran it. RESULT pass=99 fail=0 was the outcome.');
      expect(armed.auditArtifactCitations([...productiveRun, oneShape])).toBeNull();
    });
    it('FP REGRESSION (field trial 2026-12-02): prose table cells never count, however many', () => {
      // Verbatim-shaped false positives from conv …14b71154 — ordinary analytical
      // markdown the model wrote itself. Old rules flagged these; gate requires
      // digits + verdict tokens, so zero extractions -> null by construction.
      const proseReport = ai([
        '| Component | Status |',
        '|---|---|',
        '| `Result | Lines changed` | complete |',
        '| `AI Co-worker (LibreCowork)` | active |',
        '**Not implemented:** phase 3 gateway.',
        '`docs/backlog/supervisor.md` updated.',
        'Several suites are mentioned above as passing overall.',
      ].join('\n'));
      expect(armed.auditArtifactCitations([...productiveRun, proseReport])).toBeNull();
    });
    it('silent when cited artifacts trace back to run outputs', () => {
      // NOTE: honest-quote-from-EARLIER-turns remains the documented FP risk —
      // corpus scope is THIS run only, by design. Anti-nag caps absorb it.
      const truthful = ai('Done: RESULT pass=41 fail=0 and `RESULT pass=41 fail=0`.');
      expect(armed.auditArtifactCitations([...productiveRun, truthful])).toBeNull();
    });
    it('ignores prose without citable artifacts', () => {
      expect(armed.auditArtifactCitations([...productiveRun, ai('I updated everything you asked.')])).toBeNull();
    });
    it('skips runs ending on pending tool_calls (model mid-work, not claiming)', () => {
      expect(armed.auditArtifactCitations([
        ...productiveRun,
        { _getType: () => 'ai', content: [{ type: 'text', text: 'now `pass=7 fail=0`' }], tool_calls: [{ id: 'z' }] },
      ])).toBeNull();
    });
    it('default module returns null always (ships dark)', () => {
      const fab = ai('- `Test Suites: 2 passed`\n- RESULT pass=90 fail=0');
      expect(hs.auditArtifactCitations([...productiveRun, fab])).toBeNull();
    });

    // [cowork] Backlog #11.1 (2026-12-03): pure-observation corpus probe. The
    // discriminating case is real-shaped ARGS-ONLY messages: unit fixtures have
    // always synthesized `output:` fields, which is exactly why the suite never
    // saw the hypothesized near-empty live corpus. These tests pin what the
    // stats REPORT about each shape — they cannot falsify the field hypothesis
    // itself, only that the observer reads shapes correctly.
    describe('#11.1 collectRunEvidenceCorpusStats + audit stats attach', () => {
      // NOTE: like the corpus itself, stats EXCLUDE the final message (the
      // audited close must not be its own evidence) — every fixture below
      // therefore ends on a closer element.
      const closer = ai('closing');
      it('args-only tool_call parts: counts parts, finds NO outputs, tiny corpus', () => {
        const argsOnlyRun = [
          user('run it'),
          { _getType: () => 'ai', content: [{ type: 'tool_call', tool_call: { id: 'a', name: 'start_process', args: { command: 'jest' } } }] },
          closer,
        ];
        const s = hs.collectRunEvidenceCorpusStats(argsOnlyRun);
        expect(s.toolParts).toBe(1);
        expect(s.toolPartsWithOutput).toBe(0);
        expect(s.corpusChars).toBeLessThan(50); // empty-ish: hypothesis-visible
      });
      it('fixture-shaped run WITH outputs reports them and a substantive corpus', () => {
        const rich = {
          _getType: () => 'ai',
          content: [
            { type: 'tool_call', tool_call: { id: 'a', name: 'x', args: {}, output: 'RESULT pass=41 fail=0' } },
            { type: 'text', text: 'ran the harness' },
          ],
        };
        const s = hs.collectRunEvidenceCorpusStats([user('q'), rich, closer]);
        expect(s.toolParts).toBe(1);
        expect(s.toolPartsWithOutput).toBe(1);
        expect(s.corpusChars).toBeGreaterThan(10);
      });
      it('counts role-tagged tool msgs (reduced-payload transport) separately', () => {
        const s = hs.collectRunEvidenceCorpusStats([
          { _getType: () => 'ai', content: 'did work' },
          { _getType: () => 'tool' },
          { _getType: () => 'tool' },
          closer,
        ]);
        expect(s.toolMsgs).toBe(2);
      });
      it('never throws on garbage shapes', () => {
        expect(() => hs.collectRunEvidenceCorpusStats(null)).not.toThrow();
        expect(() => hs.collectRunEvidenceCorpusStats([null, undefined, 7, {}])).not.toThrow();
      });
      it('audit result carries stats when it fires; null paths unchanged', () => {
        const fabrication = ai(
          'Verified:\n- Test Suites: 2 passed, 32 total\n- Tests: 41 passed\n' +
            '- RESULT pass=90 fail=0 across all predicates\nAll green.',
        );
        const res = armed.auditArtifactCitations([...productiveRun, fabrication]);
        expect(res).not.toBeNull();
        expect(res.stats.corpusChars).toBeGreaterThan(0);
        expect(res.stats.toolPartsWithOutput).toBe(1); // productiveRun fixture has one output
        // sub-threshold still null regardless of stats presence
        expect(armed.auditArtifactCitations([...productiveRun, ai('Ran it. RESULT pass=99 fail=0 was the outcome.')])).toBeNull();
      });
    });

    // [cowork] Backlog #11.3 (2026-12-03): anti-self-capture, caller-supplied
    // cross-turn fallback (opts.priorTexts), and per-event sampleMiss excerpts.
    describe('#11.3 anti-self-capture + prior-turns fallback + sampleMiss', () => {
      it('fenced verbatim quotes are excluded from extraction entirely', () => {
        // A close that honestly SHOWS tool output inside a fence: every machine
        // shape sits in the fenced region. Pre-#11.3 this extracted 3 citations
        // -> fired despite being honest quoting (field FP class).
        const txt =
          'Here is the raw output:\n```\nRESULT pass=77 fail=0\nTests: 77 passed\nexit code: 2\n```\n' +
            'Everything above came straight from the tool.';
        expect(armed.extractArtifactCitations(txt)).toEqual([]);
        expect(armed.auditArtifactCitations([...productiveRun, ai(txt)])).toBeNull();
      });
      it('blockquote (> ...) quotes are excluded too', () => {
        const txt = '> RESULT pass=77 fail=0\n> Tests: 77 passed\n> exit code: 2\nSee the quoted lines above.';
        expect(armed.extractArtifactCitations(txt)).toEqual([]);
        expect(armed.auditArtifactCitations([...productiveRun, ai(txt)])).toBeNull();
      });
      it('unclosed fence runs to end-of-message (conservative direction)', () => {
        const truncated = ai('output:\n```\nRESULT pass=77 fail=0\nthe message got cut off here');
        expect(armed.auditArtifactCitations([...productiveRun, truncated])).toBeNull();
      });
      it('exclusion is NOT blanket silence: unquoted fabrications still fire', () => {
        // Three UNQUOTED machine shapes stay auditable while every shape inside
        // the fence disappears (fixture keeps candidates disjoint: the greedy
        // Tier-2 tails must not swallow neighbouring shapes).
        const mixed = ai(
          'Done. RESULT pass=88 fail=0 overall.\n' +
            '```\nRESULT pass=77 fail=0\nTests: 77 passed\n```\n' +
            'The probe log shows `exit code: 9 was recorded once` verbatim.\n' +
            'Test Suites: 4 passed.',
        );
        const res = armed.auditArtifactCitations([...productiveRun, mixed]);
        expect(res).not.toBeNull();
        expect(res.total).toBe(3); // the fenced lines never joined the candidates
        expect(res.misses.every((m) => !m.includes('77'))).toBe(true);
      });
      it('priorTexts second pass rescues an honest cross-turn carry-over', () => {
        const fabrication = ai(
          'Verified:\n- Test Suites: 2 passed, 32 total\n- Tests: 41 passed\n' +
            '- RESULT pass=90 fail=0 across all predicates\nAll green.',
        );
        // First pass: 3 misses -> would fire.
        expect(armed.auditArtifactCitations([...productiveRun, fabrication])).not.toBeNull();
        // Second pass: two of the three were reported in earlier turns.
        const prior = [
          'Earlier run: Test Suites: 2 passed, 32 total on the merged tree.',
          'Last night: Tests: 41 passed locally.',
        ];
        expect(armed.auditArtifactCitations([...productiveRun, fabrication], { priorTexts: prior })).toBeNull();
      });
      it('priorTexts below coverage still fire, with sampleMisses attached', () => {
        const fourShapes = ai(
          'Verified:\n- Test Suites: 2 passed, 32 total\n- Tests: 41 passed\n' +
            '- RESULT pass=90 fail=0 across all predicates\nThe probe returned `exit code: 7` once.',
        );
        const res = armed.auditArtifactCitations([...productiveRun, fourShapes], {
          priorTexts: ['- Test Suites: 2 passed, 32 total'],
        });
        expect(res).not.toBeNull();
        expect(res.total).toBe(4);
        expect(res.misses.length).toBe(3); // still >= MIN_MISSES after widening
        expect(res.sampleMisses.length).toBeLessThanOrEqual(3);
        for (const s of res.sampleMisses) {
          expect(typeof s).toBe('string');
          expect(s.length).toBeLessThanOrEqual(60);
          expect(s).toBe(s.replace(/\s+/g, ' ').trim()); // whitespace-squeezed
        }
      });
      it('garbage priorTexts shapes behave like no opts at all', () => {
        const fabrication = ai(
          'Verified:\n- Test Suites: 2 passed, 32 total\n- Tests: 41 passed\n' +
            '- RESULT pass=90 fail=0 across all predicates\nAll green.',
        );
        const base = armed.auditArtifactCitations([...productiveRun, fabrication]);
        expect(base).not.toBeNull();
        for (const junk of ['not an array', [], ['', null, 7, {}], [undefined]]) {
          const r = armed.auditArtifactCitations([...productiveRun, fabrication], { priorTexts: junk });
          expect(r).not.toBeNull();
          expect(r.misses).toEqual(base.misses);
        }
      });
      it('default behavior unchanged without opts; firing result always carries sampleMisses', () => {
        const fabrication = ai(
          'Verified:\n- Test Suites: 2 passed, 32 total\n- Tests: 41 passed\n- RESULT pass=90 fail=0',
        );
        const res = armed.auditArtifactCitations([...productiveRun, fabrication]);
        expect(res).not.toBeNull();
        expect(res.sampleMisses.length).toBe(3);
        expect(res.misses.length).toBe(3);
      });
      it('buildPriorTurnsCorpus degrades to [] under mocked/disconnected mongoose, never throws', async () => {
        // Virtual mock gives {connection:{}} -> no .collection -> falsy guard path.
        await expect(armed.buildPriorTurnsCorpus('conv-abc')).resolves.toEqual([]);
        await expect(armed.buildPriorTurnsCorpus(null)).resolves.toEqual([]);
        await expect(armed.buildPriorTurnsCorpus(undefined, { excludeMessageId: 'm1' })).resolves.toEqual([]);
      });
    });
  });

  describe('receipts: collectTurnToolNames (both transports)', () => {
    it('sorts+dedupes names from arrays and parts, capped', () => {
      const names = hs.collectTurnToolNames([
        { tool_calls: [{ name: 'b_tool' }, { name: 'a_tool' }] },
        { content: [{ type: 'tool_call', tool_call: { name: 'b_tool', output: 'ok' } }] },
      ]);
      expect(names).toBe('a_tool,b_tool');
    });
    it('empty list for tool-free runs', () => {
      expect(hs.collectTurnToolNames([{ content: 'prose' }])).toBe('');
    });
  });

  describe('exported contract used by client.js wiring', () => {
    it('exposes every symbol the integration imports', () => {
      for (const name of ['getProactiveMemoryContext', 'createStallRecoveryStopHook',
        'trackAndDetectStuckPattern', 'decideToolVoice', 'getToolErrorVoice',
        'hasCompletionClaimContent', 'assistantHasToolCall', 'shouldReconcileClaims']) {
        expect(typeof hs[name]).toBe('function');
      }
    });
  });
});
