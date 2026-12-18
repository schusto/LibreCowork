'use strict';
// subject-key.js — MM-141: the ONE stable subject-grouping key for ledger
// rows, extracted from product-b/ingest-loop.js (mm140SubjectKey, MM-140
// Layer 1) so the ingest gate, listAssumptions evidence counting and the
// MM-141 slug-stability rule share a single provenance pattern.
//
// Semantics (byte-identical to the pre-MM-141 local function): entity.subject
// when present (trimmed, lowercased), else entity.name (trimmed, lowercased),
// null when the row carries neither. A row WITHOUT a subject key never
// groups (conservative: subjectless rows never fuzzy-match).
//
// Pure: stdlib-only, no store, no product imports (core discipline, cf.
// core/lifecycle.js, core/see-also.js).

/**
 * subjectKey(row) -> string | null
 * The stable grouping key for a ledger row; null when the row has none.
 */
function subjectKey(row) {
  const e = (row && row.entity) || {};
  const subject = String(e.subject || '').trim();
  if (subject) return subject.toLowerCase();
  const name = String(e.name || '').trim();
  return name ? name.toLowerCase() : null;
}

module.exports = { subjectKey };
