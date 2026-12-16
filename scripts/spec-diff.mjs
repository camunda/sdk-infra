#!/usr/bin/env node
// Classify the change between two bundled OpenAPI specs, so a spec-sync pull
// request can be titled with the conventional commit that releases it
// (camunda/sdk-infra#157). It reads specs, not generated code, so one set of
// rules serves every SDK; each SDK's API-compat gate stays the backstop on
// stable/* branches.
//
//   node spec-diff.mjs --old old.json --new new.json
//     Prints { kind, title, body, findings } as JSON. kind is one of
//     none | chore | fix | feat | breaking.
//
// Rules, most severe wins:
//   breaking  an operation, parameter, property, schema, enum value, response
//             code or media type is removed; a type changes; a request
//             parameter or property becomes required, or a required one is added
//   feat      an operation, schema, optional parameter or property, enum value,
//             response code or media type is added; a required property is
//             added to a schema only responses use
//   fix       any other change outside documentation, including x-* extensions,
//             which generators read
//   chore     only documentation changed (description, summary, examples)
//   none      the specs are identical (ignoring key order)
//
// "Required" binds callers only in what they send, so the rules ask which side
// uses a schema, following $ref through both versions of the spec. A schema no
// request reaches counts as response-only; any other is judged strictly.
//
// When unsure the rules err towards a release: a fix where a chore would do
// costs a patch version, a chore where a fix was due skips a release.
//
// Self-contained (no imports beyond node:): workflows run it from a checkout of
// sdk-infra.

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DOC_KEYS = new Set(['description', 'summary', 'example', 'examples', 'externalDocs']);
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace'];
const SEVERITY = ['none', 'chore', 'fix', 'feat', 'breaking'];
const SCHEMA_LISTS = ['allOf', 'oneOf', 'anyOf'];
const MAX_LINE = 100;
const MAX_LISTED = 30;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Lists whose order does not change what a schema accepts.
const UNORDERED_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'required']);

/** JSON with object keys sorted, so key order never reads as a change, and unordered lists sorted. */
// Inside literal data (defaults, enums, consts, x-* payloads) every list keeps its order.
export function canonical(value, key, literal = false) {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonical(v, undefined, literal));
    if (!literal && UNORDERED_KEYS.has(key)) items.sort();
    return `[${items.join(',')}]`;
  }
  if (isObj(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k], k, literal || isLiteral(k))}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Keys whose values are data, not spec structure: kept verbatim, so a "description"
// key inside a default value or an extension payload is never taken for documentation.
const LITERAL_KEYS = new Set(['default', 'enum', 'const', 'mapping', 'security']);
const isLiteral = (k) => LITERAL_KEYS.has(k) || k.startsWith('x-');

// Keys whose value is a map from user-chosen names (property names, media types, link
// names, header names, ...) to objects, so an entry may be called "description".
const MAP_KEYS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions',
  'paths', 'responses', 'content', 'headers', 'encoding', 'links', 'callbacks', 'parameters',
  'schemas', 'requestBodies', 'securitySchemes', 'variables', 'scopes']);

/**
 * `value` without documentation keys, at any depth. Entries of name maps are kept even
 * when one is called "description", and literal values (defaults, enums, consts,
 * discriminator mappings, x-* payloads) are kept whole.
 */
export function stripDocs(value, inMap = false) {
  if (Array.isArray(value)) return value.map((v) => stripDocs(v));
  if (!isObj(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!inMap && DOC_KEYS.has(k)) continue;
    out[k] = !inMap && isLiteral(k) ? v : stripDocs(v, !inMap && MAP_KEYS.has(k));
  }
  return out;
}

const same = (a, b) => canonical(stripDocs(a)) === canonical(stripDocs(b));

const SCHEMA_REF = '#/components/schemas/';

/** The value a local `#/...` JSON pointer names in `spec`, or undefined. */
export function resolvePointer(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let node = spec;
  for (const raw of ref.slice(2).split('/')) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(node) && !Array.isArray(node)) return undefined;
    node = node[key];
  }
  return node;
}

/** `node`, or what its $ref points to, followed until it is not a reference. */
function deref(spec, node) {
  const seen = new Set();
  while (isObj(node) && typeof node.$ref === 'string' && !seen.has(node.$ref)) {
    seen.add(node.$ref);
    const target = resolvePointer(spec, node.$ref);
    if (target === undefined) break;
    node = target;
  }
  return node;
}

function refsIn(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
  else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k === '$ref' && typeof v === 'string') out.add(v);
      else refsIn(v, out);
    }
    // A discriminator's mapping names the variants a value may be, by ref or by name.
    if (isObj(value.discriminator) && isObj(value.discriminator.mapping)) {
      for (const t of Object.values(value.discriminator.mapping)) {
        if (typeof t === 'string') out.add(t.startsWith('#/') ? t : `${SCHEMA_REF}${t}`);
      }
    }
  }
  return out;
}

/**
 * Which component schemas each side of the API reaches, through local $refs at any
 * depth, including reusable parameters, request bodies and responses: `request` from
 * parameters and request bodies, `response` from responses.
 */
export function schemaUsage(spec) {
  const close = (roots) => {
    const seen = new Set();
    const todo = [...roots];
    while (todo.length) {
      const ref = todo.pop();
      if (seen.has(ref)) continue;
      seen.add(ref);
      const target = resolvePointer(spec, ref);
      if (target !== undefined) todo.push(...refsIn(target));
      // A reference into a schema (#/components/schemas/Envelope/properties/payload)
      // uses the enclosing component too.
      if (ref.startsWith(SCHEMA_REF)) todo.push(`${SCHEMA_REF}${ref.slice(SCHEMA_REF.length).split('/')[0]}`);
    }
    const decode = (seg) => decodeURIComponent(seg).replace(/~1/g, '/').replace(/~0/g, '~');
    return new Set([...seen].filter((r) => r.startsWith(SCHEMA_REF) && !r.slice(SCHEMA_REF.length).includes('/'))
      .map((r) => decode(r.slice(SCHEMA_REF.length))));
  };
  const request = new Set();
  const response = new Set();
  for (const { op, item } of operations(spec).values()) {
    refsIn([item.parameters, op.parameters, op.requestBody], request);
    refsIn(op.responses, response);
  }
  return { request: close(request), response: close(response) };
}

// The two specs being compared, for resolving references while comparing.
let specs = { old: {}, new: {} };

// "Required" only binds callers in what they send. A schema reached only from
// responses gains required properties harmlessly; anything else is judged strictly.
const RESPONSE_ONLY = 'response';

function operations(spec) {
  const ops = new Map();
  for (const [path, raw] of Object.entries(spec.paths ?? {})) {
    const item = deref(spec, raw);
    if (!isObj(item)) continue;
    for (const method of METHODS) {
      if (isObj(item[method])) ops.set(`${method.toUpperCase()} ${path}`, { op: item[method], item });
    }
  }
  return ops;
}

// Path-level parameters apply to every operation under the path; an operation's own win.
// Reusable parameters are resolved first, so they are keyed by `in` and `name` like inline
// ones: a renamed reusable parameter reads as removed, and switching an unchanged
// parameter between inline and $ref does not.
function parameters({ op, item }, spec) {
  const params = new Map();
  for (const raw of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
    const p = deref(spec, raw);
    if (isObj(p)) params.set(p.$ref ? `$ref ${p.$ref}` : `${p.in} ${p.name}`, p);
  }
  return params;
}

const CONSTRAINT_KEYS = ['type', 'enum', 'const', 'format', 'pattern', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
  'uniqueItems', 'minProperties', 'maxProperties', 'not', 'oneOf', 'anyOf', 'allOf'];

/** The constraints, required names and properties a schema and its allOf members declare. */
function declared(schema, acc = { keys: {}, required: new Set(), properties: {} }, seen = new Set()) {
  schema = deref(specs.new, schema);
  if (!isObj(schema) || seen.has(schema)) return acc;
  seen.add(schema);
  for (const k of CONSTRAINT_KEYS) if (k in schema && !SCHEMA_LISTS.includes(k)) acc.keys[k] ??= canonical(schema[k]);
  for (const k of ['additionalProperties', 'items']) if (k in schema) acc.keys[k] ??= canonical(schema[k]);
  for (const r of schema.required ?? []) acc.required.add(r);
  for (const [n, v] of Object.entries(schema.properties ?? {})) acc.properties[n] ??= v;
  for (const m of schema.allOf ?? []) declared(m, acc, seen);
  return acc;
}

/**
 * True if allOf member `member` rejects a value that `existing` (the schema plus its
 * other members) accepts: it requires a name, or sets a constraint, that is not already
 * declared, or redefines an existing property.
 */
function constrainsBeyond(member, existing) {
  const m = declared(member);
  if ([...m.required].some((r) => !existing.required.has(r))) return true;
  if (Object.entries(m.keys).some(([k, v]) => existing.keys[k] !== v)) return true;
  if (Object.entries(m.properties).some(([n, v]) => n in existing.properties && !same(v, existing.properties[n]))) return true;
  const member0 = deref(specs.new, member);
  return ['oneOf', 'anyOf', 'not'].some((k) => isObj(member0) && k in member0);
}

// A reference to a whole component schema: that schema is compared on its own.
const isComponentRef = (r) => typeof r === 'string' && r.startsWith(SCHEMA_REF) && !r.slice(SCHEMA_REF.length).includes('/');

function compareSchema(a, b, where, add, dir, seen = new Set()) {
  // The same reference text can resolve to a changed target when it points anywhere
  // but a whole component schema (into a request body, a property, ...): compare targets.
  if (isObj(a) && isObj(b) && a.$ref && a.$ref === b.$ref && !isComponentRef(a.$ref)) {
    const ra = deref(specs.old, a);
    const rb = deref(specs.new, b);
    if (isObj(ra) && isObj(rb) && !ra.$ref && !rb.$ref && ![...seen].some(([x, y]) => x === ra && y === rb)) {
      compareSchema(ra, rb, where, add, dir, new Set([...seen, [ra, rb]]));
    }
    return;
  }
  // Equal text is only an equal schema when every reference in it is compared elsewhere.
  if (same(a, b) && ![...refsIn(a)].some((r) => !isComponentRef(r))) return;
  if (!isObj(a) || !isObj(b)) return add('fix', `${where}: changed`);

  // A different reference, or a switch between inline and $ref: compare what each side
  // resolves to. Pairs of resolved schema objects already being compared guard against
  // recursive schemas; distinct inline schemas are distinct objects, so still compared.
  if (a.$ref !== b.$ref) {
    add('fix', `${where}: now ${b.$ref ? `refers to ${b.$ref}` : 'an inline schema'}`);
    const ra = deref(specs.old, a);
    const rb = deref(specs.new, b);
    if (!isObj(ra) || !isObj(rb) || ra.$ref || rb.$ref) return;
    if ([...seen].some(([x, y]) => x === ra && y === rb)) return;
    compareSchema(ra, rb, where, add, dir, new Set([...seen, [ra, rb]]));
    return;
  }
  if (JSON.stringify(a.type) !== JSON.stringify(b.type)) {
    // Gaining a type only narrows what a response returns; anything else can break callers.
    const narrowsResponse = a.type === undefined && dir === RESPONSE_ONLY;
    add(narrowsResponse ? 'fix' : 'breaking', `${where}: type ${JSON.stringify(a.type) ?? 'unset'} -> ${JSON.stringify(b.type) ?? 'unset'}`);
  }

  const aProps = a.properties ?? {};
  const bProps = b.properties ?? {};
  const aReq = new Set(a.required ?? []);
  const bReq = new Set(b.required ?? []);
  for (const name of Object.keys(aProps)) {
    if (!(name in bProps)) add('breaking', `${where}: property \`${name}\` removed`);
    else compareSchema(aProps[name], bProps[name], `${where}.${name}`, add, dir, seen);
  }
  const bRequired = declared(b).required;
  for (const name of Object.keys(bProps)) {
    if (!(name in aProps)) {
      // Required here or through allOf: a mandatory field that gains a definition.
      const required = bReq.has(name) || bRequired.has(name);
      add(required && dir !== RESPONSE_ONLY ? 'breaking' : 'feat', `${where}: ${required ? 'required' : 'optional'} property \`${name}\` added`);
    }
  }
  // Properties added above already carry their own finding. Any other newly required
  // name counts, including one declared through allOf or a referenced schema.
  for (const name of bReq) {
    if (!aReq.has(name) && !(name in bProps && !(name in aProps))) {
      add(dir === RESPONSE_ONLY ? 'fix' : 'breaking', `${where}: property \`${name}\` is now required`);
    }
  }
  for (const name of aReq) {
    if (!bReq.has(name) && name in bProps) add('fix', `${where}: property \`${name}\` is no longer required`);
  }

  if (Array.isArray(a.enum) || Array.isArray(b.enum)) {
    const aEnum = (a.enum ?? []).map((v) => canonical(v, undefined, true));
    const bEnum = (b.enum ?? []).map((v) => canonical(v, undefined, true));
    const removed = aEnum.filter((v) => !bEnum.includes(v));
    const added = bEnum.filter((v) => !aEnum.includes(v));
    if (removed.length) add('breaking', `${where}: enum values removed: ${removed.join(', ')}`);
    if (added.length) add('feat', `${where}: enum values added: ${added.join(', ')}`);
  }

  for (const key of ['items', 'additionalProperties', 'not']) {
    if (isObj(a[key]) && isObj(b[key])) compareSchema(a[key], b[key], `${where}.${key}`, add, dir, seen);
  }
  // Map values: `true` or absent allows anything, `false` nothing, a schema what it says.
  const ap = (v) => (v === undefined || v === true ? 'any' : v === false ? 'none' : isObj(v) ? 'schema' : 'other');
  const [apA, apB] = [ap(a.additionalProperties), ap(b.additionalProperties)];
  if (apA !== apB) {
    const narrows = (apA === 'any' && apB !== 'any') || (apA === 'schema' && apB === 'none');
    // Narrowing what may be sent breaks requests; widening what comes back breaks responses.
    const breaking = narrows ? dir !== RESPONSE_ONLY : dir === RESPONSE_ONLY;
    add(breaking ? 'breaking' : 'fix', `${where}: additionalProperties ${apA} -> ${apB}`);
  }
  for (const key of SCHEMA_LISTS) {
    // Members are matched independently of position: unchanged ones first, then the
    // rest in order. Reordering is no change, and an inserted member reads as added.
    const aLeft = [...(a[key] ?? [])];
    const bLeft = [...(b[key] ?? [])];
    for (let i = aLeft.length - 1; i >= 0; i--) {
      const j = bLeft.findIndex((m) => same(m, aLeft[i]));
      if (j >= 0) { aLeft.splice(i, 1); bLeft.splice(j, 1); }
    }
    const paired = Math.min(aLeft.length, bLeft.length);
    for (let i = 0; i < paired; i++) compareSchema(aLeft[i], bLeft[i], `${where}.${key}[${i}]`, add, dir, seen);
    const addedMembers = bLeft.slice(paired);
    if (addedMembers.length) {
      // An added allOf member is one more constraint every value must meet: breaking
      // for requests when it rejects something the schema accepted, a feat otherwise.
      const existing = declared({ ...b, allOf: (b.allOf ?? []).filter((m) => !addedMembers.includes(m)) });
      // A new oneOf alternative can make a value match twice and so be rejected; overlap
      // cannot be ruled out in general, so for requests it counts as breaking.
      // Introducing the first anyOf/oneOf is a new constraint too: breaking for requests
      // when an alternative rejects something the schema accepted.
      const first = (a[key] ?? []).length === 0;
      const constrains = dir !== RESPONSE_ONLY && (
        (key === 'allOf' && addedMembers.some((m) => constrainsBeyond(m, existing)))
        || (key === 'oneOf' && !first)
        || ((key === 'oneOf' || key === 'anyOf') && first
          && addedMembers.some((m) => constrainsBeyond(m, declared({ ...b, [key]: [] })))));
      add(constrains ? 'breaking' : 'feat', `${where}: ${addedMembers.length} ${key} member(s) added`);
    }
    if (aLeft.length > paired) add('breaking', `${where}: ${aLeft.length - paired} ${key} member(s) removed`);
  }

  // Anything not covered above (format, pattern, bounds, nullable, x-*): a fix.
  const covered = new Set(['$ref', 'type', 'properties', 'required', 'enum', 'items', 'additionalProperties', 'not', ...SCHEMA_LISTS]);
  const rest = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => !covered.has(k)));
  if (!same(rest(a), rest(b))) add('fix', `${where}: changed`);
}

function compareContent(a = {}, b = {}, where, add, dir) {
  for (const type of Object.keys(a)) {
    if (!(type in b)) add('breaking', `${where}: media type ${type} removed`);
    else compareSchema(a[type]?.schema ?? {}, b[type]?.schema ?? {}, `${where} ${type}`, add, dir);
  }
  for (const type of Object.keys(b)) if (!(type in a)) add('feat', `${where}: media type ${type} added`);
}

function compareOperation(key, a, b, add) {
  const aParams = parameters(a, specs.old);
  const bParams = parameters(b, specs.new);
  for (const [name, p] of aParams) {
    if (!bParams.has(name)) add('breaking', `${key}: parameter ${name} removed`);
    else {
      const p1 = p;
      const q = bParams.get(name);
      if (q.required && !p1.required) add('breaking', `${key}: parameter ${name} is now required`);
      compareSchema(p1.schema ?? {}, q.schema ?? {}, `${key} parameter ${name}`, add, 'request');
      // A parameter may carry its schema in `content` instead.
      compareContent(p1.content, q.content, `${key} parameter ${name}`, add, 'request');
      const rest = ({ schema, content, required, ...r }) => r;
      if (!same(rest(p1), rest(q))) add('fix', `${key}: parameter ${name} changed`);
    }
  }
  for (const [name, q] of bParams) {
    if (!aParams.has(name)) add(q.required ? 'breaking' : 'feat', `${key}: ${q.required ? 'required' : 'optional'} parameter ${name} added`);
  }

  const aBody = deref(specs.old, a.op.requestBody);
  const bBody = deref(specs.new, b.op.requestBody);
  if (aBody && !bBody) add('breaking', `${key}: request body removed`);
  else if (!aBody && bBody) add(bBody.required ? 'breaking' : 'feat', `${key}: request body added`);
  else if (aBody && bBody) {
    if (bBody.required && !aBody.required) add('breaking', `${key}: request body is now required`);
    if (aBody.required && !bBody.required) add('fix', `${key}: request body is now optional`);
    const rest = ({ content, required, ...r }) => r;
    if (!same(rest(aBody), rest(bBody))) add('fix', `${key}: request body changed`);
    compareContent(aBody.content, bBody.content, `${key} request`, add, 'request');
  }

  const aRes = a.op.responses ?? {};
  const bRes = b.op.responses ?? {};
  for (const code of Object.keys(aRes)) {
    if (!(code in bRes)) add('breaking', `${key}: response ${code} removed`);
    else {
      const ra = deref(specs.old, aRes[code]);
      const rb = deref(specs.new, bRes[code]);
      const aHeaders = ra?.headers ?? {};
      const bHeaders = rb?.headers ?? {};
      for (const h of Object.keys(aHeaders)) {
        if (!(h in bHeaders)) add('breaking', `${key}: response ${code} header ${h} removed`);
        else {
          const ha = deref(specs.old, aHeaders[h]);
          const hb = deref(specs.new, bHeaders[h]);
          compareSchema(ha?.schema ?? {}, hb?.schema ?? {}, `${key} response ${code} header ${h}`, add, RESPONSE_ONLY);
          compareContent(ha?.content, hb?.content, `${key} response ${code} header ${h}`, add, RESPONSE_ONLY);
          const hrest = ({ schema, content, ...r } = {}) => r;
          if (!same(hrest(ha), hrest(hb))) add('fix', `${key}: response ${code} header ${h} changed`);
        }
      }
      for (const h of Object.keys(bHeaders)) if (!(h in aHeaders)) add('feat', `${key}: response ${code} header ${h} added`);
      const rest = ({ content, headers, ...r } = {}) => r;
      if (!same(rest(ra), rest(rb))) add('fix', `${key}: response ${code} changed`);
      compareContent(ra?.content, rb?.content, `${key} response ${code}`, add, RESPONSE_ONLY);
    }
  }
  for (const code of Object.keys(bRes)) if (!(code in aRes)) add('feat', `${key}: response ${code} added`);

  const rest = ({ parameters: _p, requestBody: _r, responses: _s, ...r }) => r;
  if (!same(rest(a.op), rest(b.op))) add('fix', `${key}: changed`);
}

/** Findings ({ kind, text }) for every difference between two bundled specs. */
export function diffSpecs(oldSpec, newSpec) {
  specs = { old: oldSpec, new: newSpec };
  const findings = [];
  const add = (kind, text) => findings.push({ kind, text });

  const oldOps = operations(oldSpec);
  const newOps = operations(newSpec);
  for (const [key, a] of oldOps) {
    if (!newOps.has(key)) add('breaking', `${key}: operation removed`);
    else compareOperation(key, a, newOps.get(key), add);
  }
  for (const [key, b] of newOps) {
    if (!oldOps.has(key)) add('feat', `${key}: operation added${b.op.operationId ? ` (${b.op.operationId})` : ''}`);
  }

  // A schema counts as response-only when neither version of the spec sends it.
  const oldUse = schemaUsage(oldSpec);
  const newUse = schemaUsage(newSpec);
  const dirOf = (name) => (!oldUse.request.has(name) && !newUse.request.has(name) ? RESPONSE_ONLY : 'request');

  const oldSchemas = oldSpec.components?.schemas ?? {};
  const newSchemas = newSpec.components?.schemas ?? {};
  for (const name of Object.keys(oldSchemas)) {
    if (!(name in newSchemas)) add('breaking', `schema ${name} removed`);
    else compareSchema(oldSchemas[name], newSchemas[name], name, add, dirOf(name));
  }
  for (const name of Object.keys(newSchemas)) if (!(name in oldSchemas)) add('feat', `schema ${name} added`);

  // Everything else (servers, security, other components): a fix when it changed.
  // Top-level `info` and `tags` only describe the API, so they count as documentation.
  const rest = (s) => {
    const { paths, components, info, tags, ...r } = s;
    const { schemas, ...otherComponents } = components ?? {};
    return { ...r, components: otherComponents };
  };
  if (!same(rest(oldSpec), rest(newSpec))) add('fix', 'spec metadata, security or other components changed');

  // Path items differing outside their operations (path-level parameters are compared per operation).
  const api = ({ info, tags, ...r }) => r;
  if (findings.length === 0 && !same(api(oldSpec), api(newSpec))) add('fix', 'other change');
  return findings;
}

// Finding text quotes spec identifiers, which may contain anything. Control characters
// become spaces, so no identifier can start a line of the commit message (and forge a
// release footer such as BREAKING CHANGE); only classify() writes footers.
// GitHub skips push workflows when a commit message contains one of these directives
// (and a skip-checks trailer), so an identifier quoting one would skip CI and release.
const SKIP_DIRECTIVE = /\[\s*(skip\s+ci|ci\s+skip|no\s+ci|skip\s+actions|actions\s+skip)\s*\]/gi;
const oneLine = (s) => String(s)
  .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
  .replace(SKIP_DIRECTIVE, (_, d) => `(${d})`)
  .replace(/skip-checks\s*:/gi, 'skip-checks -');
const clip = (s0) => {
  const s = oneLine(s0);
  return s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}…` : s;
};

/** The classification and the commit message (title and body) a spec-sync PR should carry. */
export function classify(oldSpec, newSpec) {
  const findings = diffSpecs(oldSpec, newSpec);
  let kind = findings.reduce((k, f) => (SEVERITY.indexOf(f.kind) > SEVERITY.indexOf(k) ? f.kind : k), 'none');
  if (kind === 'none' && canonical(oldSpec) !== canonical(newSpec)) kind = 'chore';

  const added = findings.filter((f) => f.kind === 'feat' && f.text.includes(': operation added')).length;
  const title = {
    none: null,
    chore: 'chore(gen): sync upstream spec',
    fix: 'fix(gen): sync upstream spec',
    feat: `feat(gen): sync upstream spec${added ? ` (+${added} operation${added === 1 ? '' : 's'})` : ''}`,
    breaking: 'feat(gen): sync upstream spec',
  }[kind];

  const lines = [];
  for (const level of ['breaking', 'feat', 'fix']) {
    const group = findings.filter((f) => f.kind === level);
    if (!group.length) continue;
    lines.push({ breaking: 'Breaking:', feat: 'Added:', fix: 'Changed:' }[level]);
    for (const f of group.slice(0, MAX_LISTED)) lines.push(clip(`- ${f.text}`));
    if (group.length > MAX_LISTED) lines.push(`- … and ${group.length - MAX_LISTED} more`);
    lines.push('');
  }
  if (kind === 'chore') lines.push('Documentation changes only.', '');
  if (kind === 'breaking') {
    const count = findings.filter((f) => f.kind === 'breaking').length;
    lines.push(clip(`BREAKING CHANGE: the upstream spec removes or narrows ${count} part(s) of the API, listed above.`));
  }
  const body = lines.join('\n').trim();
  return { kind, title, body, findings };
}

function main(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const oldPath = opt('--old');
  const newPath = opt('--new');
  if (!oldPath || !newPath) {
    console.error('usage: spec-diff.mjs --old old.json --new new.json');
    return 2;
  }
  const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
  console.log(JSON.stringify(classify(read(oldPath), read(newPath)), null, 2));
  return 0;
}

// Compared as real paths: run through a symlinked checkout, argv[1] keeps the link.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
