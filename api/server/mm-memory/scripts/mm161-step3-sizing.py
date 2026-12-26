#!/usr/bin/env python3
"""MM-161 step 3 sizing: classify every OLD attested statement by how well it
maps onto the NEW live ledger, and whether its quote still verifies. READ-ONLY.

Motivation (measured 2026-12-26, handover 2026-12-29 execution): the MM-161
clean rebuild + backlog drain REWROTE essentially every statement through the
paraphrasing extraction model. Exact-normalized-text re-matching of the 358
old attested lesson statements against the new live ledger yields ZERO exact
matches (see `exact` block below). Therefore a naive exact-text attestation
re-apply is impossible: the operation is a SEMANTIC REMAP, sized here so the
judged (MM-145) path can plan volume against its >100 stop-gate.

Emits one JSON object:
  counts      : totals (old attested lessons, live lesson rows)
  exact       : {t1_single, t2_multi, t3_none} exact-text tiering (expect 0,0,N)
  near        : best token-containment bucket mix vs live rows
  quotes_orig : old-quote verifies in the OLD row's OWN conversation user turns
                {ok, fail, no_conv(seed:*)}
  joint       : per old statement -> best LIVE row (>=0.9 near) x does the OLD
                quote verify in THAT LIVE ROW'S conv.
                {A_near_ge09_quote_ok, B_near_ge09_quote_fail, C_near_lt09_quote_ok,
                 D_no_live_no_quote, E_charter_seed}
  examples    : up to 5 A-tier (near>=0.9 AND quote ok) statement snippets

Usage:
  python3 mm161-step3-sizing.py [--db mm_memory_test] [--uri mongodb://127.0.0.1:27017]
                                [--user USERID] [--out snapshot.json]
Exit 2 if mongo unreachable (never prints partial-as-complete).
"""
import argparse
import json
import os
import re
import sys

try:
    from pymongo import MongoClient
except ImportError:
    print("needs pymongo: pip3 install pymongo", file=sys.stderr)
    sys.exit(2)


def norm(t):
    return re.sub(r"\s+", " ", str(t or "")).strip().lower()


def toks(t):
    return set(re.findall(r"[^\W_]{4,}", norm(t), flags=re.UNICODE))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="mm_memory_test")
    ap.add_argument("--uri", default="mongodb://127.0.0.1:27017")
    ap.add_argument("--user", required=True)
    ap.add_argument("--old-col", default="old-mm_ledger")
    ap.add_argument("--live-col", default="mm_ledger")
    ap.add_argument("--librechat-db", default="LibreChat")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()

    try:
        c = MongoClient(a.uri, serverSelectionTimeoutMS=5000)
        c.list_database_names()
    except Exception as e:
        print(f"mongo unreachable ({a.uri}): {e}", file=sys.stderr)
        sys.exit(2)

    db = c[a.db]
    lc = c[a.librechat_db]
    uid = a.user

    old_att = [r for r in db[a.old_col].find({"userId": uid}) if r.get("attested") is True]
    lessons = [r for r in old_att if r.get("lesson") is not None and r.get("kind") in (None,)]
    live_rows = [
        r
        for r in db[a.live_col].find({"userId": uid})
        if r.get("kind") in (None,)
        and r.get("lesson") is not None
        and r.get("lifecycle") not in ("tombstone", "forgotten")
    ]

    # ── exact tiering ────────────────────────────────────────────────────────
    by_text = {}
    for r in live_rows:
        by_text.setdefault(norm(r["lesson"]), []).append(r)
    t1 = t2 = t3 = 0
    for r in lessons:
        h = len(by_text.get(norm(r["lesson"]), []))
        if h == 1:
            t1 += 1
        elif h > 1:
            t2 += 1
        else:
            t3 += 1

    # ── near containment ─────────────────────────────────────────────────────
    live_toks = [(r, toks(r["lesson"])) for r in live_rows]
    cache = {}

    def user_text(conv_id):
        if conv_id not in cache:
            parts = [
                m["text"]
                for m in lc.messages.find({"conversationId": conv_id})
                if m.get("isCreatedByUser") and isinstance(m.get("text"), str)
            ]
            cache[conv_id] = norm(" \n ".join(parts))
        return cache[conv_id]

    def best_match(r):
        qt = toks(r["lesson"])
        best, br = 0.0, None
        if qt:
            for lr, lt in live_toks:
                if not lt:
                    continue
                ov = len(qt & lt) / min(len(qt), len(lt))
                if ov > best:
                    best, br = ov, lr
        return best, br

    near = {"ge0.9": 0, "0.7-0.9": 0, "0.5-0.7": 0, "lt0.5": 0}
    qo = {"ok": 0, "fail": 0, "no_conv": 0}
    joint = {
        "A_near_ge09_quote_ok": 0,
        "B_near_ge09_quote_fail": 0,
        "C_near_lt09_quote_ok": 0,
        "D_no_live_no_quote": 0,
        "E_charter_seed": 0,
    }
    examples = []
    for r in lessons:
        b, blr = best_match(r)
        key = "ge0.9" if b >= 0.9 else "0.7-0.9" if b >= 0.7 else "0.5-0.7" if b >= 0.5 else "lt0.5"
        near[key] += 1

        q = norm(r.get("quote") or "")
        ocid = r.get("conv")
        seed = str(ocid or "").startswith("seed:")
        if q:
            if seed or not ocid:
                qo["no_conv"] += 1
            elif q in user_text(ocid):
                qo["ok"] += 1
            else:
                qo["fail"] += 1

        if seed:
            joint["E_charter_seed"] += 1
            continue
        # quote verified against the LIVE row's own conv (what resolve checks)
        qok = False
        if blr is not None and q:
            bc = blr.get("conv")
            if bc:
                qok = q in user_text(bc)
        if b >= 0.9 and qok:
            joint["A_near_ge09_quote_ok"] += 1
            if len(examples) < 5:
                examples.append(str(r["lesson"])[:70])
        elif b >= 0.9:
            joint["B_near_ge09_quote_fail"] += 1
        elif qok:
            joint["C_near_lt09_quote_ok"] += 1
        else:
            joint["D_no_live_no_quote"] += 1

    snap = {
        "db": a.db,
        "userId": uid,
        "counts": {"old_attested_lessons": len(lessons), "live_lesson_rows": len(live_rows)},
        "exact": {"t1_single": t1, "t2_multi": t2, "t3_none": t3},
        "near": near,
        "quotes_orig": qo,
        "joint": joint,
        "examples_A": examples,
    }
    out = json.dumps(snap, indent=1, ensure_ascii=False)
    if a.out:
        tmp = a.out + ".tmp"
        with open(tmp, "w") as f:
            f.write(out + "\n")
        os.replace(tmp, a.out)
        print(f"wrote {a.out}")
    else:
        print(out)


if __name__ == "__main__":
    main()
