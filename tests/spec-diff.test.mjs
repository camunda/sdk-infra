// Tests for scripts/spec-diff.mjs: the classification a spec-sync PR is titled
// with decides whether, and how, the SDK releases.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { classify } from '../scripts/spec-diff.mjs';

const require = createRequire(import.meta.url);
const base = require('../configs/release.config.base.cjs');

// A minimal spec: POST /widgets sends WidgetRequest, GET /widgets/{id} returns
// Widget, and both reach the shared Tag schema.
function spec() {
  return {
    openapi: '3.0.3',
    info: { title: 'API', version: '1.0.0' },
    tags: [{ name: 'Widget' }],
    paths: {
      '/widgets': {
        post: {
          operationId: 'createWidget',
          description: 'Create a widget.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/WidgetRequest' } } },
          },
          responses: { 200: { description: 'OK' } },
        },
      },
      '/widgets/{id}': {
        get: {
          operationId: 'getWidget',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'view', in: 'query', schema: { type: 'string', enum: ['full', 'brief'] } },
          ],
          responses: {
            200: {
              description: 'OK',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Widget' } } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        WidgetRequest: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' }, tag: { $ref: '#/components/schemas/Tag' } },
        },
        Widget: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', description: 'The id.' },
            owner: { $ref: '#/components/schemas/Owner' },
            tag: { $ref: '#/components/schemas/Tag' },
          },
        },
        Owner: { type: 'object', properties: { name: { type: 'string' } } },
        Tag: { type: 'object', properties: { label: { type: 'string' } } },
      },
    },
  };
}

const change = (edit) => {
  const s = spec();
  edit(s);
  return classify(spec(), s);
};

// Release type the shared commit-analyzer rules give the PR's squash commit.
async function releaseFor({ title, body }) {
  const [, config] = base.plugins.find((p) => Array.isArray(p) && p[0] === '@semantic-release/commit-analyzer');
  const logger = { log() {}, error() {} };
  return analyzeCommits(config, {
    commits: [{ hash: 'abc', message: body ? `${title}\n\n${body}` : title }],
    logger,
    cwd: process.cwd(),
    env: {},
    options: {},
  });
}

describe('spec-diff classification', () => {
  it('reports none for identical specs, whatever the key order', () => {
    const reordered = Object.fromEntries(Object.entries(spec()).reverse());
    assert.equal(classify(spec(), reordered).kind, 'none');
    assert.equal(classify(spec(), reordered).title, null);
  });

  it('treats description, summary, info and tags changes as documentation', () => {
    const r = change((s) => {
      s.paths['/widgets'].post.description = 'Create a widget, now with prose.';
      s.paths['/widgets'].post.summary = 'Create';
      s.components.schemas.Widget.properties.id.description = 'Another id.';
      s.info.version = '1.1.0';
      s.tags.push({ name: 'Gadget' });
    });
    assert.equal(r.kind, 'chore');
    assert.equal(r.title, 'chore(gen): sync upstream spec');
  });

  it('keeps a property named "description"', () => {
    const r = change((s) => {
      s.components.schemas.Owner.properties.description = { type: 'string' };
    });
    assert.equal(r.kind, 'feat');
  });

  it('counts added operations in a feat title', () => {
    const r = change((s) => {
      s.paths['/widgets'].get = { operationId: 'listWidgets', responses: { 200: { description: 'OK' } } };
      s.paths['/gadgets'] = { get: { operationId: 'listGadgets', responses: { 200: { description: 'OK' } } } };
    });
    assert.equal(r.kind, 'feat');
    assert.equal(r.title, 'feat(gen): sync upstream spec (+2 operations)');
    assert.match(r.body, /GET \/gadgets: operation added \(listGadgets\)/);
  });

  for (const [what, edit] of [
    ['an operation', (s) => delete s.paths['/widgets'].post],
    ['a schema', (s) => delete s.components.schemas.Tag],
    ['a property', (s) => delete s.components.schemas.Owner.properties.name],
    ['an enum value', (s) => s.paths['/widgets/{id}'].get.parameters[1].schema.enum.pop()],
    ['a response code', (s) => delete s.paths['/widgets/{id}'].get.responses[200]],
    ['a parameter', (s) => s.paths['/widgets/{id}'].get.parameters.pop()],
  ]) {
    it(`calls removing ${what} breaking`, () => assert.equal(change(edit).kind, 'breaking'));
  }

  it('calls a type change breaking', () => {
    assert.equal(change((s) => (s.components.schemas.Owner.properties.name.type = 'integer')).kind, 'breaking');
  });

  it('calls a new required request property breaking', () => {
    const r = change((s) => {
      s.components.schemas.WidgetRequest.properties.size = { type: 'integer' };
      s.components.schemas.WidgetRequest.required.push('size');
    });
    assert.equal(r.kind, 'breaking');
  });

  it('calls a new required property in a response-only schema a feat, through nested $refs', () => {
    const r = change((s) => {
      s.components.schemas.Owner.properties.email = { type: 'string' };
      s.components.schemas.Owner.required = ['email'];
    });
    assert.equal(r.kind, 'feat');
  });

  it('judges a schema both sides use strictly', () => {
    const r = change((s) => {
      s.components.schemas.Tag.properties.colour = { type: 'string' };
      s.components.schemas.Tag.required = ['colour'];
    });
    assert.equal(r.kind, 'breaking');
  });

  it('calls making a response property required a fix, and a request property breaking', () => {
    assert.equal(change((s) => (s.components.schemas.Owner.required = ['name'])).kind, 'fix');
    assert.equal(change((s) => s.components.schemas.WidgetRequest.required.push('tag')).kind, 'breaking');
  });

  it('calls an optional parameter a feat and a required one breaking', () => {
    const add = (required) => (s) =>
      s.paths['/widgets/{id}'].get.parameters.push({ name: 'x', in: 'query', required, schema: { type: 'string' } });
    assert.equal(change(add(false)).kind, 'feat');
    assert.equal(change(add(true)).kind, 'breaking');
  });

  it('calls an added enum value a feat', () => {
    assert.equal(change((s) => s.paths['/widgets/{id}'].get.parameters[1].schema.enum.push('raw')).kind, 'feat');
  });

  it('calls x-* extension and constraint changes a fix', () => {
    assert.equal(change((s) => (s.paths['/widgets'].post['x-eventually-consistent'] = true)).kind, 'fix');
    assert.equal(change((s) => (s.components.schemas.Owner.properties.name.maxLength = 10)).kind, 'fix');
  });

  it('calls a request body becoming optional a fix', () => {
    const r = change((s) => (s.paths['/widgets'].post.requestBody.required = false));
    assert.equal(r.kind, 'fix');
    assert.match(r.body, /request body is now optional/);
  });

  it('lets the most severe finding decide', () => {
    const r = change((s) => {
      s.paths['/gadgets'] = { get: { operationId: 'listGadgets', responses: { 200: { description: 'OK' } } } };
      delete s.components.schemas.Owner.properties.name;
    });
    assert.equal(r.kind, 'breaking');
    assert.match(r.body, /^Breaking:\n/);
    assert.match(r.body, /\nAdded:\n/);
  });

  it('keeps body lines within commitlint\'s 100 characters and caps the list', () => {
    const r = change((s) => {
      for (let i = 0; i < 40; i++) {
        s.paths[`/a-very-long-resource-name-that-keeps-going-and-going/${'x'.repeat(60)}/${i}`] = {
          get: { operationId: `op${i}`, responses: { 200: { description: 'OK' } } },
        };
      }
    });
    for (const line of r.body.split('\n')) assert.ok(line.length <= 100, line);
    assert.match(r.body, /… and 10 more/);
  });
});

describe('spec-diff release types (shared commit-analyzer rules)', () => {
  it('releases nothing for a chore, a patch for a fix, a minor for a feat', async () => {
    assert.equal(await releaseFor(change((s) => (s.info.version = '2'))), null);
    assert.equal(await releaseFor(change((s) => (s.components.schemas.Owner.required = ['name']))), 'patch');
    assert.equal(await releaseFor(change((s) => s.paths['/widgets/{id}'].get.parameters[1].schema.enum.push('raw'))), 'minor');
  });

  it('releases a major for breaking changes, through the BREAKING CHANGE footer', async () => {
    const r = change((s) => delete s.paths['/widgets'].post);
    assert.match(r.title, /^feat\(gen\): /);
    assert.doesNotMatch(r.title, /!/);
    assert.equal(await releaseFor(r), 'major');
  });
});
