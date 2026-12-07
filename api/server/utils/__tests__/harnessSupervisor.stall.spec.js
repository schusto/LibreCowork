/**
 * [cowork] Unit coverage for the stall-detection policy added with
 * docs/design/stall-detection-redesign-memo.md (P-A(ii) + P-0, 2026-11-24).
 * Virtual mocks make the module's infrastructure requires inert: these are
 * PURE predicate tests, no Mongo/Qdrant/network involved.
 */
jest.mock('axios', () => ({}), { virtual: true });
jest.mock('mongoose', () => ({ connection: {} }), { virtual: true });
jest.mock('@librechat/data-schemas', () => ({ logger: { info() {}, warn() {}, debug() {}, error() {} } }), { virtual: true });

describe('harnessSupervisor stall policy (memo P-A(ii)/P-0)', () => {
  let hs;
  const TAG = '<---DONE--->';

  beforeAll(() => {
    hs = require('../harnessSupervisor');
  });

  /** Minimal LangChain-shaped fakes matching getMessageType/extractMessageText. */
  const ai = (text, extra = {}) => ({ _getType: () => 'ai', content: [{ type: 'text', text }], ...extra });
  const toolMsg = () => ({ _getType: () => 'tool' });
  describe('awaitsUserDecision (P-A(ii))', () => {
    it('keeps the legacy literal-question exemption', () => {
      expect(hs.awaitsUserDecision('Which lever do you want?')).toBe(true);
      expect(hs.awaitsUserDecision('Ska jag göra X eller Y?')).toBe(true);
    });
    it('catches imperative decision closings (Class B specimens)', () => {
      // Verbatim field closings from memo §4 / /tmp classification set:
      expect(
        hs.awaitsUserDecision('Close it without saving before continuing.\n\nOr tell me to drop it and just fix the spacing.'),
      ).toBe(true);
      // Memo §4 lists this exact closing as a Class B specimen (model waits
      // for the user to paste docker output): exemption is the point.
      expect(
        hs.awaitsUserDecision("Paste `docker system df` output when available. It's the one measurement that tells us whether this lever gets you 5 G or 40 G."),
      ).toBe(true);
      expect(hs.awaitsUserDecision('Two roads remain. Your call which one first.')).toBe(true);
    });
    it('does not fire on declarative prose merely containing near-miss words', () => {
      // Precision guard: pattern must anchor on request-reading constructions
      // only; a past-tense narrative mentioning "call" stays probeable.
      expect(
        hs.awaitsUserDecision('I made the call to restart the container and it came back healthy within nine seconds.'),
      ).toBe(false);
    });
    it('sees a question ABOVE trailing boilerplate (Class B2)', () => {
      const b2 = [
        'Memo written. Do you want V2 recommended now, or V1 first?',
        '',
        '**Verified:** diff clean against backup.',
        '',
        '**Done but not verified:** nothing.',
        '',
        '**Not done:** implementation.',
      ].join('\n');
      expect(hs.awaitsUserDecision(b2)).toBe(true);
    });
    it('guards an inline ask_user_question attempt (Class C shape)', () => {
      expect(hs.awaitsUserDecision('Asking via tool:\n<ask_user_question>\nquestion text\n</ask_user_question>')).toBe(true);
    });
    it('does NOT exempt ordinary unfinished-looking prose', () => {
      expect(hs.awaitsUserDecision('Now applying the patch.')).toBe(false);
      expect(hs.awaitsUserDecision('The migration completed with caveats noted below.')).toBe(false);
    });
  });
  describe('shouldFireStallProbe through the new gate', () => {
    const run = (...msgs) => [toolMsg(), ...msgs];
    it('exempts the Class-B field closing that fired live on 2026-11-24', () => {
      // …b71154 reconstruction shape: wrap-up listing open items, no tag.
      const fpA =
        'Open questions remain: whether to trigger a deliberate live-stall ' +
        'test, and whether packaging tips toward road 5. Decisions are yours, ' +
        'not steps for me.';
      expect(hs.shouldFireStallProbe(run(ai(fpA)))).toBe(false);
    });
    it('still fires on a narrated-intent idle (the genuine-stall signature)', () => {
      expect(hs.shouldFireStallProbe(run(ai('Now checking the deployment logs.')))).toBe(true);
    });
    it('stays silent when the tag closed the reply', () => {
      expect(hs.shouldFireStallProbe(run(ai(`All done.\n${TAG}`)))).toBe(false);
    });
    it('keeps structural exemptions', () => {
      expect(
        hs.shouldFireStallProbe([ai('working', { tool_calls: [{ id: 'x' }] })]),
      ).toBe(false);
      expect(hs.shouldFireStallProbe([toolMsg()])).toBe(false);
      expect(hs.shouldFireStallProbe([])).toBe(false);
    });
  });

  describe('buildStallTelemetry (P-0 tuple)', () => {
    it('reports every memo §5 signal together', () => {
      const m = ai('Applying both fixes:', { response_metadata: { finish_reason: 'stop' } });
      const t = hs.buildStallTelemetry([toolMsg(), toolMsg(), m]);
      expect(t).toEqual({
        // receipts field added 2026-12-02; fakes here carry no call shapes -> ''
        tag: false, finish: 'stop', qOld: false, waitUser: false, intent: true, tools: 2, toolNames: '',
      });
    });
    it('null-finish stays explicit when the SDK recorded nothing', () => {
      const t = hs.buildStallTelemetry([ai(`answer\n${TAG}`)]);
      expect(t.tag).toBe(true);
      expect(t.finish).toBeNull();
    });
  });

  describe('getStallProbeTagInstruction wording (P-A(i))', () => {
    it('anchors on behaviour, keeps the exact tag token', () => {
      const s = hs.getStallProbeTagInstruction();
      expect(s).toContain(TAG);
      expect(s).toContain('Finished');
      expect(s).toContain('Asking');
      expect(s).toContain('Continuing');
      expect(s).toMatch(/do NOT\s*\n?\s*cancel it/i);
    });
  });
});
