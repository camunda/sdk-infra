// Tests for the GHCR image copy (camunda/sdk-infra#168): image discovery in
// .github/scripts/discover-mirror-images.mjs, and its consumer
// actions/start-camunda/pull-image-cache.sh, which must map an image to the
// same copy that discovery made of it.
//
// Uses node:test (zero dependencies). Run with: node --test tests/

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  branchImages,
  dockerHubRef,
  interpolate,
  parseEnv,
} from '../.github/scripts/discover-mirror-images.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = 'ghcr.io/camunda/sdk-infra/docker-hub';

describe('discover-mirror-images', () => {
  it('resolves variables the way Compose does: .env, then the default', () => {
    const env = parseEnv('# c\nCAMUNDA_VERSION=8.11-SNAPSHOT\nEMPTY=\nQUOTED="8.9.2" # pinned\n');
    assert.equal(interpolate('camunda/camunda:${CAMUNDA_VERSION:-8.10.0}', env), 'camunda/camunda:8.11-SNAPSHOT');
    assert.equal(interpolate('camunda/camunda:${QUOTED}', env), 'camunda/camunda:8.9.2');
    assert.equal(interpolate('x:${MISSING:-1.0}', env), 'x:1.0');
    assert.equal(interpolate('x:${EMPTY:-1.0}', env), 'x:1.0', ':- also replaces an empty value');
    assert.equal(interpolate('x:${EMPTY-1.0}', env), 'x:', '- keeps an empty value');
    assert.equal(interpolate('x:${MISSING}', env), null);
  });

  it('keeps only allow-listed Docker Hub images from compose files', () => {
    const files = new Map([
      ['.env', 'CAMUNDA_VERSION=8.11-SNAPSHOT\nELASTIC_VERSION=9.5.6\n'],
      [
        'docker-compose-full.yaml',
        [
          'services:',
          '  camunda:',
          '    image: camunda/camunda:${CAMUNDA_VERSION}',
          '  connectors:',
          "    image: 'docker.io/camunda/connectors-bundle:${CONNECTORS:-8.8.4}' # pinned",
          '  elasticsearch:',
          '    image: docker.elastic.co/elasticsearch/elasticsearch:${ELASTIC_VERSION}',
          '  grafana:',
          '    image: grafana/grafana:11.0.0',
          '  unresolved:',
          '    image: camunda/optimize:${NOT_SET}',
        ].join('\n'),
      ],
      ['README.md', 'image: camunda/camunda:not-a-compose-file'],
    ]);
    assert.deepEqual(
      [...branchImages(files)].sort(),
      ['camunda/camunda:8.11-SNAPSHOT', 'camunda/connectors-bundle:8.8.4'],
    );
  });
});

describe('pull-image-cache.sh', () => {
  let dir;
  let log;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'image-cache-'));
    log = path.join(dir, 'log');
    mkdirSync(path.join(dir, 'bin'));
    const docker = path.join(dir, 'bin', 'docker');
    writeFileSync(
      docker,
      `#!/usr/bin/env bash
case "$1" in
  compose) [ -z "\${STUB_CONFIG_FAILS:-}" ] || exit 1; printf '%s\\n' "\${STUB_IMAGES:-}" ;;
  pull) echo "pull $3" >> "${log}"; [[ "$3" != *missing* ]] ;;
  tag) echo "tag $2 $3" >> "${log}" ;;
esac
`,
    );
    chmodSync(docker, 0o755);
  });

  function run(images, env = {}) {
    const r = spawnSync('bash', [path.join(ROOT, 'actions/start-camunda/pull-image-cache.sh')], {
      encoding: 'utf8',
      env: {
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        IMAGE_CACHE: CACHE,
        STACK_FILE: 'docker-compose.yaml',
        STUB_IMAGES: images.join('\n'),
        ...env,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  }

  it('pulls each Docker Hub image from the copy discovery made of it, and retags it', () => {
    const images = [
      'camunda/camunda:8.11-SNAPSHOT',
      'docker.io/camunda/connectors-bundle:8.8.4',
      'index.docker.io/camunda/camunda:8.9.2',
      'redis:7',
      'camunda/optimize',
      'docker.elastic.co/elasticsearch/elasticsearch:9.5.6',
      'localhost:5000/camunda/camunda:dev',
      'camunda/camunda@sha256:0123',
      'Camunda/Camunda:1',
    ];
    const expected = images.flatMap((image) => {
      const ref = dockerHubRef(image);
      return ref ? [`pull ${CACHE}/${ref}`, `tag ${CACHE}/${ref} ${image}`] : [];
    });
    assert.ok(expected.length >= 8, 'some images are Docker Hub images');
    assert.ok(expected.length < images.length * 2, 'some images are not');
    assert.deepEqual(run(images), expected);
  });

  it('leaves an image the copy lacks to compose', () => {
    assert.deepEqual(run(['camunda/missing:1']), [`pull ${CACHE}/camunda/missing:1`]);
  });

  for (const [why, env] of [
    ['the cache is disabled', { IMAGE_CACHE: '' }],
    ['the images cannot be listed', { STUB_CONFIG_FAILS: '1' }],
  ]) {
    it(`pulls nothing when ${why}`, () => {
      assert.deepEqual(run(['camunda/camunda:8.10.0'], env), []);
    });
  }
});
