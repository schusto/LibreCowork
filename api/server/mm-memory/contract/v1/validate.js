#!/usr/bin/env node
'use strict';
// MM contract validator — Node 18+, stdlib only.
//
// NOTE: no JSON Schema validator package was found in the repository's existing
// node_modules trees (checked 2026-12-12; only database-driver packages are present
// there), and installing packages is out of scope for card C1. This is therefore a
// MINIMAL STRUCTURAL validator:
// it checks required fields, JSON types, string enums, number/integer bounds, string
// patterns, object/array nesting, oneOf, and the if/then conditional-requirement blocks
// used by lifecycle-action.schema.json. It does NOT implement full draft 2020-12
// semantics (no $ref across files, no additionalProperties enforcement, no not/const
// beyond the shapes used here, no $defs resolution outside the same document beyond
// local #/ pointers). Schemas remain the normative artifact; this script is the v1
// conformance check for the bundled examples.
//
// Usage: node validate.js   (exit 0 = all examples valid, 1 = at least one failure)

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SCHEMA_TYPES = {
  'ledger-row': 'ledger-row.product-a.json,ledger-row.product-b.json',
  'page-projection': 'page-projection.product-a.json,page-projection.product-b.json',
  'search-request': 'search-request.product-a.json,search-request.product-b.json',
  'search-hit': 'search-hit.product-a.json,search-hit.product-b.json',
  'lifecycle-action':
    'lifecycle-action.product-a.json,lifecycle-action.product-b.json,lifecycle-action.product-b.refile.json',
  'ingestion-batch': 'ingestion-batch.product-a.json,ingestion-batch.product-b.json',
  // MM-38 (BE-1): prompt revisions are a Product-B store surface (userId is
  // first-class there); Product A has no per-user prompt store, so one
  // example only.
  'prompt-revision': 'prompt-revision.product-b.json',
};

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error('only local #/ $refs supported: ' + ref);
  let node = root;
  for (const seg of ref.slice(2).split('/')) {
    node = node && node[seg.replace(/~1/g, '/').replace(/~0/g, '~')];
    if (node === undefined) throw new Error('unresolvable $ref: ' + ref);
  }
  return node;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v; // string | number | boolean | object
}

function typeMatches(declared, v) {
  const t = typeOf(v);
  if (Array.isArray(declared)) return declared.some((d) => typeMatches(d, v));
  if (declared === 'integer') return t === 'integer' || (t === 'number' && Number.isInteger(v));
  return t === declared;
}

function validate(schema, value, root, ptr, errors) {
  const fail = (m) => errors.push(`${ptr || '/'}: ${m}`);

  if (schema.$ref) return validate(resolveRef(root, schema.$ref), value, root, ptr, errors);

  if (schema.oneOf) {
    const branches = schema.oneOf.map((s) => {
      const errs = [];
      validate(s, value, root, ptr, errs);
      return errs.length === 0;
    });
    const ok = branches.filter(Boolean).length;
    if (ok !== 1) fail(`oneOf matched ${ok} branches (need exactly 1)`);
    return;
  }

  if (schema.allOf) for (const s of schema.allOf) validate(s, value, root, ptr, errors);

  if (schema.type && !typeMatches(schema.type, value)) {
    fail(`expected type ${JSON.stringify(schema.type)}, got ${typeOf(value)}`);
    return;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    fail(`value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if ('const' in schema && value !== schema.const) {
    fail(`value ${JSON.stringify(value)} !== const ${JSON.stringify(schema.const)}`);
  }

  if (schema.not) {
    const notErrs = [];
    validate(schema.not, value, root, ptr, notErrs);
    if (notErrs.length === 0) fail(`value matches forbidden "not" schema`);
  }

  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      fail(`string ${JSON.stringify(value.slice(0, 40))} does not match pattern ${schema.pattern}`);
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      fail(`string shorter than minLength ${schema.minLength}`);
    }
  }

  if (typeOf(value) === 'number' || typeOf(value) === 'integer') {
    if (schema.minimum !== undefined && value < schema.minimum)
      fail(`value ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      fail(`value ${value} > maximum ${schema.maximum}`);
  }

  if (typeOf(value) === 'object') {
    for (const req of schema.required || []) {
      if (!(req in value)) fail(`missing required field "${req}"`);
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) validate(sub, value[key], root, `${ptr}/${key}`, errors);
    }
  }

  if (typeOf(value) === 'array' && schema.items) {
    value.forEach((item, i) => validate(schema.items, item, root, `${ptr}[${i}]`, errors));
  }

  // if/then conditional requirements (used by lifecycle-action)
  if (schema.if && schema.then && typeOf(value) === 'object') {
    const condErrs = [];
    validate(schema.if, value, root, ptr, condErrs);
    if (condErrs.length === 0) validate(schema.then, value, root, ptr, errors);
  }
}

let failures = 0;
let checks = 0;

for (const [type, files] of Object.entries(SCHEMA_TYPES)) {
  const schemaPath = path.join(ROOT, 'schemas', `${type}.schema.json`);
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  for (const file of files.split(',')) {
    const examplePath = path.join(ROOT, 'examples', file);
    const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
    const errors = [];
    validate(schema, example, schema, '', errors);
    checks++;
    if (errors.length) {
      failures++;
      console.log(`FAIL ${file}`);
      for (const e of errors) console.log(`  ${e}`);
    } else {
      console.log(`ok   ${file}  (against ${type}.schema.json)`);
    }
  }
}

console.log(
  `\n${checks} examples checked against ${Object.keys(SCHEMA_TYPES).length} schemas: ${checks - failures} ok, ${failures} failed.`,
);
process.exit(failures ? 1 : 0);
