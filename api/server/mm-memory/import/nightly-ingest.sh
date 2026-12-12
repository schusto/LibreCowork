#!/bin/bash
# MM nightly ingestion runner.
# Replays the live work-graph state into the MM store via the import CLI.
# Installed as a launchd agent (see com.cowork.mm-ingest*.plist). Manual
# trigger: the Import button in the review UI, or POST /api/mm-memory/ingest.
#
# Env (defaults shown):
#   MM_MONGO_URI   mongodb://127.0.0.1:27017
#   MM_DB          mm_memory_test
#   MM_USERID      default
#   MM_LEDGER      /Users/erik/proj/cowork-data/memory/work-graph-ledger.jsonl
#   MM_PAGES       /Users/erik/proj/cowork-data/memory/work-graph
#   MM_DRIVER      /Users/erik/proj/cowork/mcp/memory/node_modules/mongodb

set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

# MM_DRIVER must point at a mongodb driver install; set it per deployment (the
# LibreChat container has one at /app/node_modules/mongodb; the host dev tree at
# /Users/erik/proj/cowork/mcp/memory/node_modules/mongodb).
export MM_MONGO_DRIVER_PATH="${MM_DRIVER:?MM_DRIVER must be set to a mongodb driver path}"
export MONGO_URI="${MM_MONGO_URI:-mongodb://127.0.0.1:27017}"

LOG="${MM_LOG:-/Users/erik/proj/cowork-data/memory/mm-ingest.log}"
{
  echo "=== mm-ingest $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  node "$HERE/import-live-state.js" \
    --ledger "${MM_LEDGER:-/Users/erik/proj/cowork-data/memory/work-graph-ledger.jsonl}" \
    --pages "${MM_PAGES:-/Users/erik/proj/cowork-data/memory/work-graph}" \
    --db "${MM_DB:-mm_memory_test}" \
    --userId "${MM_USERID:-default}"
  echo "exit=$?"
} >> "$LOG" 2>&1
