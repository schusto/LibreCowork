#!/usr/bin/env node
/**
 * [cowork] Re-applies the LibreCowork fork patches to node_modules after
 * every npm ci / npm install. Idempotent: skips a patch when its marker is
 * already present. Fails loudly (exit 1) when a patch no longer applies,
 * so a dependency bump can never silently drop fork behavior.
 *
 * Wired via the root package.json "postinstall" script.
 * Patches:
 *   optionA-stop-budget-*.patch — @librechat/agents Stop-hook continuation
 *   budget: finalize-on-exhaustion default + observable marker, stock throw
 *   behind onStopBudgetExhausted:'throw'. Specs:
 *   api/server/controllers/agents/__tests__/stopBudgetExhaustion*.spec.js
 *   Reference: docs/proposals/upstream-stop-hook-budget-issue.md (cowork repo)
 */
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PATCHES = [
  { file: 'optionA-stop-budget-esm.patch',   target: 'node_modules/@librechat/agents/dist/esm/run.mjs', marker: 'CONTINUATION_BUDGET_EXHAUSTED' },
  { file: 'optionA-stop-budget-cjs.patch',   target: 'node_modules/@librechat/agents/dist/cjs/run.cjs', marker: 'CONTINUATION_BUDGET_EXHAUSTED' },
  { file: 'optionA-stop-budget-types.patch', target: 'node_modules/@librechat/agents/dist/types/types/run.d.ts', marker: 'onStopBudgetExhausted' },
];

let failed = 0;
for (const p of PATCHES) {
  const targetAbs = path.join(ROOT, p.target);
  if (!fs.existsSync(targetAbs)) {
    console.error(`[patches] target missing, skipping: ${p.target}`);
    failed++;
    continue;
  }
  const content = fs.readFileSync(targetAbs, 'utf8');
  if (content.includes(p.marker)) {
    console.log(`[patches] already applied: ${p.file}`);
    continue;
  }
  try {
    execFileSync('patch', ['-p1', '-d', ROOT, '-i', path.join(ROOT, 'patches', p.file)], { stdio: 'inherit' });
    console.log(`[patches] applied: ${p.file}`);
  } catch (e) {
    console.error(`[patches] FAILED to apply ${p.file} (dependency drift? re-ground the patch)`);
    failed++;
  }
}
process.exit(failed ? 1 : 0);
