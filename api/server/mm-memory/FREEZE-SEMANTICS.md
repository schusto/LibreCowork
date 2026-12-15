# Freeze semantics — the migration story (PR-description material)

MM ships alongside the existing upstream memory feature, default **off**: until
the switch flips, upstream memory behaves exactly as today and the MM store is
dormant. Flipping `memory.mm.enabled` on **freezes upstream memory writes**: every
upstream write entry point is interposed by a guard that rejects the write
with `MM_ACTIVE` ("upstream memory writes are frozen; MM store is the source
of truth"), while upstream **reads stay allowed** — the old data remains
readable, so nothing is lost and there is no drift. The switch is global by
design: a per-user freeze would leave two active memory systems for everyone
else, which is precisely the forbidden state. Every flip is recorded in an
append-only audit log (`mm_coexistence_log`), and `frozenAt` is monotonic —
a temporary disable and re-enable never erases the freeze history. At startup
the transplant calls `assertNoDualWrite()` as an ADVISORY check: detected
upstream write activity newer than the freeze is logged loudly and surfaced
via `GET /state` (the `dualWrite` field records the last probe outcome), and
the freeze guards themselves remain enforced regardless — MM does not refuse
to run on a detection. The probe is fail-open: with no upstream URI
configured, or on any probe error, the check records `checked=false` with a
plain note. Absence of a detection is therefore NOT proof that no dual-write
occurred; it only means nothing was detected by a probe that could run.
Migration is therefore one flag: old data readable, new writes in one place,
no contradiction window.

## Test generations

Two test generations guard the same semantics and must not drift:

- **Fork (LibreCowork)**: standalone JS runner. `node test-*.js` with the
  MM_MONGO_URI / MM_MONGO_DRIVER / MM_AJV env vars, isolated `mm_bX_eval`
  databases. Fast local loop; the regression gate during porting.
- **Staging/CI (packages/api)**: jest ports under
  `packages/api/src/mm-memory/`. Invocation: `cd packages/api && npm run
  test:ci`; the TS-file-to-spec matrix lives in TEST-MAPPING.md.
- DB-backed jest specs (store, link-growth, rebuild-see-also, ...) need a
  mongod binary: provide it via MONGOMS_SYSTEM_BINARY, or allow egress to
  fastdl.mongodb.org so mongodb-memory-server can download one. Without
  either, those suites cannot start; that is an environment gap, not a code
  failure. The DB-free specs (see-also, alias, quote-verify) run everywhere.
