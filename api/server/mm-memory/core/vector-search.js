// vector-search.js — MM-68 (card BE-14): the Mongo-native semantic search leg.
//
// This is the vector engine core/search.js always expected behind an injected
// function (C6 constraint 3: "the vector engine sits behind an injected
// function"). It is deliberately NOT in core/search.js: core stays
// product-neutral, and this module is the thin product-side adapter that
// turns stored vectors into ranked hits.
//
// How it works:
//   1. embed(query) via the injected embedder (product-b/embeddings.js),
//   2. one Mongo aggregation over `mm_embeddings`: cosine similarity computed
//      in-pipeline ($reduce dot products over the stored vectors), $sort
//      desc, $limit,
//   3. [{id, score}] best-first, ids are page slugs.
//
// SCALE CEILING (documented, not built): every query is a full-scan
// aggregation, O(n*d) for n stored vectors of dimension d. At the expected
// scale (hundreds to a few thousand rows) this is trivially fast. The
// full-scan stops being viable somewhere around 10k-50k vectors. Beyond that
// the escape hatch is a PRECOMPUTED-NEIGHBOR table: materialize the top-k
// neighbours per page (recomputed on republish, the same trigger that
// rebuilds see_also) and search becomes an index lookup over precomputed
// edges. That table is NOT built here; the ceiling is documented so the
// decision has a trigger point.
//
// Determinism (binding): same index state -> byte-identical ranking. The sort
// is {score: -1, slug: 1}, so equal scores tie-break by slug ascending, and
// the result is fully determined by the stored vectors alone.
//
// Degrade-not-throw (zero-dependency doctrine): an embed failure, a missing
// vector, or an aggregation error yields [] — the semantic leg simply
// contributes nothing and the keyword leg carries the search.
'use strict';

// Cosine similarity in one $reduce pipeline stage. qv is the query vector;
// each doc's `vector` is dotted with it and divided by the product of the
// norms (norms computed inline; a zero-norm vector yields 0, never NaN).
function cosineReduceStage(qv) {
  const dot = {
    $reduce: {
      input: {
        $map: {
          input: { $range: [0, { $size: { $literal: qv } }] },
          as: 'i',
          in: {
            $multiply: [
              { $arrayElemAt: [{ $literal: qv }, '$$i'] },
              { $arrayElemAt: ['$vector', '$$i'] },
            ],
          },
        },
      },
      initialValue: 0,
      in: { $add: ['$$value', '$$this'] },
    },
  };
  const norm = (field) => ({
    $sqrt: {
      $reduce: {
        input: {
          $map: {
            input: { $range: [0, { $size: { $literal: qv } }] },
            as: 'i',
            in: { $multiply: [{ $arrayElemAt: [field, '$$i'] }, { $arrayElemAt: [field, '$$i'] }] },
          },
        },
        initialValue: 0,
        in: { $add: ['$$value', '$$this'] },
      },
    },
  });
  const qNorm = norm({ $literal: qv });
  const dNorm = norm('$vector');
  return {
    $cond: [
      { $or: [{ $eq: [qNorm, 0] }, { $eq: [dNorm, 0] }] },
      0,
      { $divide: [dot, { $multiply: [qNorm, dNorm] }] },
    ],
  };
}

/**
 * createMongoVectorSearch({ db, embedder })
 *   db:       Mongo Database handle (the MM db; read-only here).
 *   embedder: an embeddings.js store (or anything with .embed(text) and
 *             .model). The query is embedded with the SAME model that
 *             produced the stored vectors; docs embedded with a different
 *             model are skipped (comparing vectors across models is
 *             meaningless).
 *
 * Surface:
 *   query(queryText, limit, { userId?, model? }) -> Promise<Array<{id, score}>>
 *     best-first; score is cosine similarity in [-1, 1]; id is the page slug.
 *   status() -> observable state for degradation reporting.
 */
function createMongoVectorSearch(opts) {
  const options = opts || {};
  const db = options.db;
  if (!db || typeof db.collection !== 'function') {
    throw new Error('vector-search: a Mongo Database handle (db) is required');
  }
  const embedder = options.embedder;
  if (!embedder || typeof embedder.embed !== 'function') {
    throw new Error('vector-search: an embedder with .embed(text) is required');
  }
  const collectionName = options.collection || 'mm_embeddings';

  async function query(queryText, limit, ctx) {
    const c = ctx || {};
    const lim = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, 50) : 10;
    if (typeof queryText !== 'string' || !queryText.trim()) return [];
    // Per-call embedder override (tests inject a deterministic embedder for
    // constructed-vector geometry; production never passes it).
    const override =
      c.embedderOverride && typeof c.embedderOverride.embed === 'function'
        ? c.embedderOverride
        : null;
    const embedFn = override ? override.embed.bind(override) : embedder.embed.bind(embedder);
    // The override's model defines which stored vectors are comparable;
    // without it the configured embedder's model does.
    const activeModel = (override && override.model) || options.model || embedder.model;
    let qv;
    try {
      qv = await embedFn(queryText);
    } catch (_) {
      return []; // unreachable endpoint degrades to no semantic results
    }
    if (!Array.isArray(qv) || !qv.length) return [];
    try {
      const filter = { userId: c.userId, model: activeModel };
      if (c.userId === undefined) delete filter.userId; // explicit unscoped read is the caller's choice
      const pipeline = [
        { $match: filter },
        { $addFields: { similarity: cosineReduceStage(qv) } },
        { $project: { slug: 1, similarity: 1, _id: 0 } },
        { $sort: { similarity: -1, slug: 1 } }, // stable tie-break by slug
        { $limit: lim },
      ];
      const rows = await db
        .collection(collectionName)
        .aggregate(pipeline, { allowDiskUse: false })
        .toArray();
      return rows
        .filter((r) => r && typeof r.slug === 'string' && Number.isFinite(r.similarity))
        .map((r) => ({ id: r.slug, score: r.similarity }));
    } catch (e) {
      if (process.env.MM_VECTOR_DEBUG)
        console.error('[vector-search] aggregation failed:', e.message);
      return []; // aggregation failure degrades, never throws
    }
  }

  function status() {
    const s = typeof embedder.status === 'function' ? embedder.status() : {};
    return Object.assign({ collection: collectionName }, s);
  }

  return { query, status };
}

module.exports = { createMongoVectorSearch, cosineReduceStage };
