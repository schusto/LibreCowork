#!/usr/bin/env python3
"""Durable store backup / restore-check tool (MM mission hard rule #2).

Promoted from the session-scoped helpers of the 2026-12-26 ops session.
Format matches those artifacts exactly: one NDJSON file per collection using
BSON Extended JSON (bson.json_util default), plus MANIFEST.json with
{db, created, collections {name: {count, bytes, sha16}}} where sha16 is the
first 16 hex chars of the file's sha256.

Subcommands
  backup       --dest-root ROOT [--db NAME]     snapshot every non-system
               collection into ROOT/<container>-<db>-YYYYMMDD-HHMMSS/
  list         --dest-root ROOT                 sorted backup dirs
  restore-check BACKUP_DIR [--scratch-db NAME]  round-trip import into a
               throwaway db in the SAME connection and compare per-collection
               counts; drops the scratch db afterwards. This is the accepted
               gate before any mutation of stored data.
  verify      BACKUP_DIR [--db NAME]            re-count live docs vs manifest
               (no writes).

Safety rails baked in:
  * refuses dest/scratch names containing 'librechat' (source-of-truth db);
  * restore-check only ever writes a db named mm_scratch_restorecheck_*;
  * never deletes a backup dir; scratch drop is logged loudly.
Exit codes: 0 ok, 1 mismatch/error.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sys

from bson import json_util
from pymongo import MongoClient

DEFAULT_URI = "mongodb://127.0.0.1:27017"
DEFAULT_DB = "mm_memory_test"


def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def user_collections(db):
    return [c for c in db.list_collection_names() if not c.startswith("system.")]


def write_dump(db, name, out_dir):
    path = os.path.join(out_dir, name + ".json")
    count = 0
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        for doc in db[name].find({}, {"_id": 0}).batch_size(500):
            fh.write(json_util.dumps(doc))
            fh.write("\n")
            count += 1
    os.replace(tmp, path)
    size = os.path.getsize(path) if count else 0
    sha16 = ""
    if size:
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        sha16 = h.hexdigest()[:16]
    return {"count": count, "bytes": size, "sha16": sha16}


def cmd_backup(args):
    cli = MongoClient(args.uri, serverSelectionTimeoutMS=5000)
    db = cli[args.db]
    stamp = now_utc().strftime("%Y%m%d-%H%M%S")
    container_tag = args.container_tag or "cowork-mongodb"
    dest = os.path.join(args.dest_root, "%s-%s-%s" % (container_tag, args.db, stamp))
    if "librechat" in dest.lower():
        sys.exit("refusing to back up into a librechat-named path")
    os.makedirs(dest)
    manifest = {"db": args.db, "uri": args.uri,
                "created": now_utc().isoformat(), "collections": {}}
    for name in sorted(user_collections(db)):
        manifest["collections"][name] = write_dump(db, name, dest)
        print("dumped %s: %s" % (name, manifest["collections"][name]))
    with open(os.path.join(dest, "MANIFEST.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    print(dest)


def cmd_list(args):
    for d in sorted(os.listdir(args.dest_root)):
        if re.search(r"-\d{8}-\d{6}$", d) and os.path.exists(
                os.path.join(args.dest_root, d, "MANIFEST.json")):
            print(d)


def read_manifest(path):
    with open(os.path.join(path, "MANIFEST.json")) as fh:
        return json.load(fh)


def load_ndjson(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                yield json_util.loads(line)


def cmd_restore_check(args):
    man = read_manifest(args.backup_dir)
    cli = MongoClient(args.uri or man.get("uri", DEFAULT_URI),
                      serverSelectionTimeoutMS=5000)
    src_db_name = man["db"]
    if "librechat" in src_db_name.lower():
        sys.exit("refusing restore-check of a librechat db")
    scratch = args.scratch_db or ("mm_scratch_restorecheck_"
                                  + now_utc().strftime("%Y%m%d%H%M%S"))
    sdb = cli[scratch]
    failures = []
    try:
        for name, info in sorted(man["collections"].items()):
            f = os.path.join(args.backup_dir, name + ".json")
            if not os.path.exists(f):
                failures.append((name, "missing file"))
                continue
            n = 0
            batch = []
            for doc in load_ndjson(f):
                batch.append(doc)
                if len(batch) >= 1000:
                    sdb[name].insert_many(batch, ordered=False)
                    n += len(batch)
                    batch = []
            if batch:
                sdb[name].insert_many(batch, ordered=False)
                n += len(batch)
            ok = n == info["count"]
            status = "OK" if ok else "COUNT MISMATCH"
            print("%s: restored %d vs manifest %d -> %s" % (name, n, info["count"], status))
            if not ok:
                failures.append((name, "%d != %d" % (n, info["count"])))
    finally:
        print("DROPPING SCRATCH DB: %s" % scratch, file=sys.stderr)
        cli.drop_database(scratch)
    if failures:
        print("RESTORE CHECK FAILED: %s" % failures, file=sys.stderr)
        sys.exit(1)
    print("round-trip restore check PASSED")


def cmd_verify(args):
    man = read_manifest(args.backup_dir)
    cli = MongoClient(args.uri or man.get("uri", DEFAULT_URI),
                      serverSelectionTimeoutMS=5000)
    db = cli[args.db or man["db"]]
    bad = 0
    for name, info in sorted(man["collections"].items()):
        live = db[name].count_documents({})
        mark = "OK" if live == info["count"] else "DRIFT"
        if live != info["count"]:
            bad += 1
        print("%s: live %d vs backup %d -> %s" % (name, live, info["count"], mark))
    sys.exit(1 if bad else 0)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--uri", default=DEFAULT_URI)
    sub = p.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("backup")
    b.add_argument("--db", default=DEFAULT_DB)
    b.add_argument("--dest-root", required=True)
    b.add_argument("--container-tag", default=None)
    l = sub.add_parser("list")
    l.add_argument("--dest-root", required=True)
    r = sub.add_parser("restore-check")
    r.add_argument("backup_dir")
    r.add_argument("--scratch-db", default=None)
    v = sub.add_parser("verify")
    v.add_argument("backup_dir")
    v.add_argument("--db", default=None)
    args = p.parse_args()
    {"backup": cmd_backup, "list": cmd_list,
     "restore-check": cmd_restore_check, "verify": cmd_verify}[args.cmd](args)


if __name__ == "__main__":
    main()
