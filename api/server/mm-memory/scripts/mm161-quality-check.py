#!/usr/bin/env python3
"""MM-175 step 1: the persisted live-store quality harness (promotes the
2026-12-29/26 scratch probes ~/mm-cards-tmp/qc*.py into versioned code).

Emits ONE JSON snapshot per run measuring the yardsticks the Dec-29 evaluation
accepted: identity chain (rows/slugs/pages/embeddings agreement), partitioning
health (exact-text / subjectKey / entitySlug group spans), clause-shaped subject
share, lifecycle & attestation mix, same-entity cross-conversation near-dupe
pair counts, personal-layer page shape, and edge-integrity ghosts/dangling.

Read-only by construction: every query is a find/count; no writes, ever.

Usage:
  python3 mm161-quality-check.py [--db mm_memory_test] [--uri mongodb://127.0.0.1:27017]
                                 [--user USERID] [--out snapshot.json]
Without --user every user in the store is measured separately.
Exit code 2 if the db is unreachable (never prints partial-as-complete).
"""
import argparse
import json
import re
import sys
from collections import Counter, defaultdict

try:
    from pymongo import MongoClient
except ImportError:
    print("needs pymongo: pip3 install pymongo", file=sys.stderr)
    sys.exit(2)


def norm(t):
    return re.sub(r"\s+", " ", str(t or "")).strip().lower()


def toks(t):
    # conservative token set: word chars length>=4, unicode letters+digits
    return set(re.findall(r"[^\W_]{4,}", norm(t), flags=re.UNICODE))


def subject_key(row):
    e = row.get("entity") or {}
    s = str(e.get("subject") or "").strip().lower()
    if s:
        return s
    n = str(e.get("name") or "").strip().lower()
    return n or None


def measure(db, uid):
    led = db["mm_ledger"]
    pages_col = db["mm_pages"]
    emb_col = db["mm_embeddings"]
    rows = [r for r in led.find({"userId": uid}) if r.get("kind") in (None,) and r.get("lesson") is not None]
    live = [r for r in rows if r.get("lifecycle") not in ("tombstone", "forgotten")]

    slugs = {(r.get("entity") or {}).get("slug") for r in live} - {None}
    pages = list(pages_col.find({"userId": uid}))
    page_slugs = {p.get("slug") for p in pages}

    txt, sub, slugspan = defaultdict(set), defaultdict(set), defaultdict(set)
    for r in live:
        cv = r.get("conv")
        k = norm(r.get("lesson"))
        if not cv:
            continue
        if k:
            txt[k].add(cv)
        sk = subject_key(r)
        if sk:
            sub[sk].add(cv)
        es = (r.get("entity") or {}).get("slug")
        if es:
            slugspan[es].add(cv)

    clause = sum(
        1
        for r in live
        if len(str((r.get("entity") or {}).get("subject") or "").split()) > 8
        or re.match(r"^(when|if)\b", str((r.get("entity") or {}).get("subject") or "").strip(), re.I)
    )
    subj_present = sum(1 for r in live if str((r.get("entity") or {}).get("subject") or "").strip())

    # same-entity cross-conv near-dupe candidates (token containment ratio, min-side)
    by_slug = defaultdict(list)
    for r in live:
        by_slug[(r.get("entity") or {}).get("slug")].append(r)
    pairs, worst = 0, 0.0
    for rs in by_slug.values():
        rt = [(r, toks(r.get("lesson"))) for r in rs]
        for i in range(len(rt)):
            for j in range(i + 1, len(rt)):
                ra, ta = rt[i]
                rb, tb = rt[j]
                if not ra.get("conv") or ra.get("conv") == rb.get("conv") or not ta or not tb:
                    continue
                ov = len(ta & tb) / min(len(ta), len(tb))
                if ov >= 0.5:
                    pairs += 1
                    worst = max(worst, ov)

    personal = [p for p in pages if "personal" in (p.get("domains") or ([p.get("domain")] if p.get("domain") else []))]
    single = sum(
        1
        for p in personal
        if (p.get("fact_count") or len([f for f in (p.get("facts") or []) if f.get("lifecycle") not in ("tombstone", "forgotten")])) <= 1
    )
    mean_fc = sum(p.get("fact_count", 0) for p in pages) / max(1, len(pages))

    # edge integrity: dangling see_also targets and ghost pages (page w/o any live row)
    dangling = 0
    for p in pages:
        for l in p.get("see_also") or []:
            t = l.get("to") or l.get("slug")
            if t and t not in page_slugs:
                dangling += 1
    ghosts = len(page_slugs - slugs)

    lc_mix = Counter(str(r.get("lifecycle")) for r in rows)
    return {
        "userId": uid,
        "lessons_total": len(rows),
        "lessons_live": len(live),
        "identity_chain": {
            "distinct_slugs": len(slugs),
            "pages": len(pages),
            "embeddings": emb_col.count_documents({"userId": uid}),
            "slugs_without_page": len(slugs - page_slugs),
            "ghost_pages": ghosts,
        },
        "partitioning": {
            "text_groups_span2plus": sum(1 for v in txt.values() if len(v) >= 2),
            "subjectkey_distinct": len(sub),
            "subjectkey_span2plus": sum(1 for v in sub.values() if len(v) >= 2),
            "entityslug_distinct": len(slugspan),
            "entityslug_span2plus": sum(1 for v in slugspan.values() if len(v) >= 2),
            "entityslug_top_spans": sorted((len(v) for v in slugspan.values()), reverse=True)[:6],
            "clause_shaped_subject_rows": clause,
            "rows_with_entity_subject": subj_present,
        },
        "near_dupes_same_entity": {"pairs_ge_0_5": pairs, "worst_ratio": round(worst, 2)},
        "lifecycle_mix": dict(lc_mix),
        "attested": sum(1 for r in rows if r.get("attested")),
        "confirmed_unattested": sum(1 for r in rows if r.get("lifecycle") == "confirmed" and not r.get("attested")),
        "personal_layer": {"pages": len(personal), "single_fact_pages": single},
        "mean_fact_count_all_pages": round(mean_fc, 2),
        "edges_dangling_see_also": dangling,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="mm_memory_test")
    ap.add_argument("--uri", default="mongodb://127.0.0.1:27017")
    ap.add_argument("--user", default=None)
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    try:
        c = MongoClient(a.uri, serverSelectionTimeoutMS=5000)
        c.list_database_names()
    except Exception as e:
        print(f"mongo unreachable ({a.uri}): {e}", file=sys.stderr)
        sys.exit(2)
    db = c[a.db]
    uids = [a.user] if a.user else sorted({str(d.get("userId")) for d in db["mm_ledger"].find({}, {"userId": 1})})
    snap = {"db": a.db, "users": [measure(db, u) for u in uids]}
    out = json.dumps(snap, indent=1, ensure_ascii=False)
    if a.out:
        tmp = a.out + ".tmp"
        with open(tmp, "w") as f:
            f.write(out + "\n")
        import os
        os.replace(tmp, a.out)
        print(f"wrote {a.out}")
    else:
        print(out)


if __name__ == "__main__":
    main()
