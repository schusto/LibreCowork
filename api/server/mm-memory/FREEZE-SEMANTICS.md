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
the transplant calls `assertNoDualWrite()`: if any upstream write activity is
newer than the freeze, MM refuses to run, because silent coexistence of two
active memory systems is the exact failure class this split exists to prevent.
Migration is therefore one flag: old data readable, new writes in one place,
no contradiction window.
