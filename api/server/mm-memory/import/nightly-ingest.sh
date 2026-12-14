#!/bin/bash
# MM nightly ingestion runner.
# Replays the live work-graph state into the MM store via the import CLI.
# Installed as a launchd agent (see com.cowork.mm-ingest*.plist). Manual
# trigger: run this script directly. (MM-63: the old POST /api/mm-memory/ingest
# replay route and the review UI's Import button are removed; this CLI is the
# only entry point.)
#
# Env (no hardcoded home paths; set per deployment):
#   MM_MONGO_URI   mongodb://127.0.0.1:27017
#   MM_DB          mm_memory_test
#   MM_USERID      default
#   MM_LEDGER      (required) path to the work-graph ledger jsonl
#   MM_PAGES       (required) path to the work-graph page tree
#   MM_DRIVER      (required) path to a mongodb driver install
#                  (container: /app/node_modules/mongodb)
#   MM_LOG         log file (default: ./mm-ingest.log next to this script)

set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

# MM_DRIVER must point at a mongodb driver install; set it per deployment.
export MM_MONGO_DRIVER_PATH="${MM_DRIVER:?MM_DRIVER must be set to a mongodb driver path}"
export MONGO_URI="${MM_MONGO_URI:-mongodb://127.0.0.1:27017}"
: "${MM_LEDGER:?MM_LEDGER must be set to the work-graph ledger jsonl path}"
: "${MM_PAGES:?MM_PAGES must be set to the work-graph page tree path}"

LOG="${MM_LOG:-$HERE/mm-ingest.log}"
{
  echo "=== mm-ingest $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  node "$HERE/import-live-state.js" \
    --ledger "$MM_LEDGER" \
    --pages "$MM_PAGES" \
    --db "${MM_DB:-mm_memory_test}" \
    --userId "${MM_USERID:-default}"
  echo "exit=$?"
} >> "$LOG" 2>&1
