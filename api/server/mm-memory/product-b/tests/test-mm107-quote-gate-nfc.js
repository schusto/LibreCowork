#!/usr/bin/env node
'use strict';
// test-mm107-quote-gate-nfc.js — MM-107: the quote gate must accept a quote
// that is character-perfect under Unicode NFC normalization.
//
// The bug: transcripts can store Swedish 'ä' as a combining diaeresis
// (NFD: 'a' + U+0308) while the model re-emits the precomposed NFC form
// (U+00E4). clean() collapsed whitespace but never normalized Unicode, so
// userQuoteOk() rejected faithful quotes.
//
// Pure function test: no Mongo, no LLM, no writes. Follows the harness shape
// of the sibling tests in this directory (own test(), exit code).
//
// Usage: node .../tests/test-mm107-quote-gate-nfc.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const { _userQuoteOk } = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));

let passed = 0,
  failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

// Unicode forms of the same phrase. 'f\u00f6r f\u00e4lten' = "för fälten".
const NFD = 'a\u0308'; // a + combining diaeresis
const NFC = '\u00e4'; // precomposed ä
assert.notStrictEqual(NFD, NFC, 'fixtures really differ as raw strings');
assert.strictEqual(NFD.normalize('NFC'), NFC, 'fixtures are equal under NFC');

const TURN_NFD =
  'jag har jobbat med ' +
  NFD +
  'lagen i twa' +
  '\u0308' +
  'lvue' +
  '\u030a' +
  'r och det ' +
  '\u00e4' +
  'r viktigt';
const TURN_NFC =
  'jag har jobbat med ' +
  NFC +
  'lagen i tva' +
  '\u0308' +
  'lvue' +
  '\u030a' +
  'r och det ' +
  '\u00e4' +
  'r viktigt';
const QUOTE_NFC = 'jag har jobbat med ' + NFC + 'lagen'; // model re-emits precomposed (NFC)
const QUOTE_NFD = 'jag har jobbat med ' + NFD + 'lagen'; // model re-emits decomposed (NFD)

(async () => {
  await test('MM-107: NFD turn content + NFC quote passes the gate', () => {
    assert.strictEqual(
      _userQuoteOk(QUOTE_NFC, [{ role: 'user', content: TURN_NFD }]),
      true,
      'gate must accept a quote that is character-perfect under NFC normalization',
    );
  });

  await test('MM-107: NFC turn content + NFD quote passes the gate (reverse)', () => {
    assert.strictEqual(
      _userQuoteOk(QUOTE_NFD, [{ role: 'user', content: TURN_NFC }]),
      true,
      'gate must accept in the reverse direction too',
    );
  });

  await test('MM-107: control — same-form quote still passes', () => {
    assert.strictEqual(_userQuoteOk(QUOTE_NFC, [{ role: 'user', content: TURN_NFC }]), true);
  });

  await test('MM-107: control — a quote the user never said still fails', () => {
    assert.strictEqual(
      _userQuoteOk('jag har jobbat med ' + NFC + 'kalas', [{ role: 'user', content: TURN_NFD }]),
      false,
      'normalization must not weaken the gate',
    );
  });

  console.log('\n' + (passed + failed) + ' tests: ' + passed + ' ok, ' + failed + ' failed.');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('SUITE ERROR:', e);
  process.exit(1);
});
