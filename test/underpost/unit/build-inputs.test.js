'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { buildInputProblems } from '../../../packages/underpost-cli/src/server/release/image-build.js';
import {
  dependencyPolicyOf,
  dependencyPolicyProblems,
  endpointAllowed,
  lockfileProblems,
  nodeDistributionOf,
} from '../../../packages/underpost-cli/src/server/release/dependency-policy.js';

const policy = dependencyPolicyOf({
  capabilities: {
    build: {
      endpoints: [
        { host: 'registry.npmjs.org', category: 'npm-registry' },
        { host: 'nodejs.org', category: 'tool-archive' },
        { host: 'proxy.golang.org', category: 'go-proxy' },
      ],
    },
  },
  artifacts: {
    files: {
      'node-linux-x64': {
        version: '24.15.0',
        url: 'https://nodejs.org/dist/v24.15.0/node-v24.15.0-linux-x64.tar.xz',
        sha256: 'a'.repeat(64),
      },
    },
  },
});
const read = (path) => fs.readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

describe('the build input rules', () => {
  it('pass the three release Dockerfiles in the connected profile', () => {
    const cyberia = dependencyPolicyOf({
      capabilities: {
        build: {
          endpoints: [
            { host: 'nodejs.org', category: 'tool-archive' },
            { host: 'registry.npmjs.org', category: 'npm-registry' },
            { host: 'dl.rockylinux.org', category: 'rpm-repository' },
          ],
        },
      },
    });
    for (const path of [
      'src/runtime/engine-cyberia/Dockerfile.staged',
      'src/runtime/cyberia-server/Dockerfile',
      'src/runtime/cyberia-client/Dockerfile',
    ].filter((file) => fs.existsSync(new URL(`../../../${file}`, import.meta.url))))
      expect(buildInputProblems({ text: read(path), profile: 'connected', policy: cyberia }), path).to.deep.equal([]);
  });

  it('pass the Express Dockerfile with the dependency policy the Express catalog declares', async () => {
    const { default: express } = await import('../../../src/runtime/express/catalog-express.js');
    const own = dependencyPolicyOf(express);
    expect(dependencyPolicyProblems(own)).to.deep.equal([]);
    expect(nodeDistributionOf(own, 'x64').version).to.equal('24.15.0');
    expect(
      buildInputProblems({ text: read(express.capabilities.build.dockerfile), profile: 'connected', policy: own }),
    ).to.deep.equal([]);
  });

  it('refuse an npm install under a policy with no npm registry', () => {
    const oci = { endpoints: [{ host: 'registry-1.docker.io', category: 'oci-registry' }] };
    const text = ['FROM node:24.15.0-alpine', 'RUN npm ci'].join('\n');
    expect(buildInputProblems({ text, profile: 'connected', policy: oci })).to.deep.equal([
      'RUN installs npm packages: the dependency policy names no npm registry',
    ]);
  });

  it('refuse in the connected profile: an unknown host, a download with no checksum, a piped script, npm install', () => {
    const text = [
      'FROM rockylinux/rockylinux:latest AS builder',
      'FROM node',
      'RUN curl -fsSL https://example.invalid/tool.tgz -o /tmp/t.tgz',
      'RUN curl -fsSL https://nodejs.org/install.sh | bash',
      'RUN npm install && npm install -g /tmp/underpost-cli.tgz',
      'RUN GOSUMDB=off go build ./... && GOPROXY=direct go mod download',
      'RUN npm publish',
    ].join('\n');
    expect(buildInputProblems({ text, profile: 'connected', policy })).to.have.members([
      'FROM rockylinux/rockylinux:latest: name a fixed tag; the dependency step pins its digest',
      'FROM node: name a fixed tag; the dependency step pins its digest',
      'RUN downloads from example.invalid, outside the dependency policy',
      'RUN downloads without a sha256sum check in the same instruction',
      'RUN runs a downloaded script',
      'RUN npm install mutates the dependency tree: use npm ci with its lockfile',
      'RUN skips Go checksum verification',
      'RUN fetches Go module sources directly',
      'RUN publishes outside the build',
    ]);
  });

  it('refuse in the connected profile an OS package installation from a mirror list, in each stage', () => {
    const rpm = { endpoints: [{ host: 'dl.rockylinux.org' }] };
    const refused = ['RUN installs OS packages from a mirror list: pin baseurl to a host of the dependency policy'];
    const pin = (host) =>
      `RUN sed -i 's|^#baseurl=x|baseurl=https://${host}|' /etc/yum.repos.d/r.repo && dnf install -y tar`;
    const check = (...lines) =>
      buildInputProblems({ text: ['FROM rocky:9 AS one', ...lines].join('\n'), profile: 'connected', policy: rpm });
    expect(check('RUN dnf install -y tar')).to.deep.equal(refused);
    expect(check(pin('mirror.invalid'))).to.deep.equal(refused);
    expect(check(pin('dl.rockylinux.org'), 'RUN dnf install -y git')).to.deep.equal([]);
    expect(check(pin('dl.rockylinux.org'), 'FROM rocky:9', 'RUN dnf install -y git')).to.deep.equal(refused);
  });

  it('allow in the connected profile a pinned, checked download, npm ci and the staged CLI install', () => {
    const text = [
      'FROM rockylinux/rockylinux:9 AS builder',
      'RUN curl -fsSL -o /tmp/n.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/n.tar.xz"; \\',
      '    echo "${NODE_SHA256}  /tmp/n.tar.xz" | sha256sum -c -',
      'RUN npm ci && npm install -g /tmp/underpost-cli.tgz --omit=dev && go mod download',
    ].join('\n');
    expect(buildInputProblems({ text, profile: 'connected', policy })).to.deep.equal([]);
  });

  it('refuse every network read in the offline profile, and pass a staged one', () => {
    const online = [
      'FROM rockylinux/rockylinux:9',
      'RUN dnf install -y tar && curl -fsSL https://nodejs.org/x | sha256sum -c -',
      'RUN npm ci',
      'RUN go mod download',
    ].join('\n');
    expect(buildInputProblems({ text: online, profile: 'offline', policy })).to.have.members([
      'FROM rockylinux/rockylinux:9: pin a base image by digest or by a build argument',
      'RUN installs OS packages: put them in a pinned base image',
      'RUN downloads from a URL',
      'RUN npm install without --offline',
      'RUN go fetches modules: set GOPROXY=off',
    ]);
    const staged = [
      'ARG BASE',
      'FROM ${BASE}',
      'ENV npm_config_offline=true GOPROXY=off',
      'RUN npm ci && go build',
    ].join('\n');
    expect(buildInputProblems({ text: staged, profile: 'offline', policy })).to.deep.equal([]);
  });
});

describe('the dependency policy', () => {
  it('has a revision, allows its hosts only and names the pinned Node archive', () => {
    expect(dependencyPolicyProblems(policy)).to.deep.equal([]);
    expect(endpointAllowed(policy, 'registry.npmjs.org.')).to.equal(true);
    expect(endpointAllowed(policy, 'registry.npmjs.org.evil.invalid')).to.equal(false);
    expect(nodeDistributionOf(policy, 'x64').sha256).to.equal('a'.repeat(64));
    expect(() => nodeDistributionOf(policy, 'arm64')).to.throw(/pins no Node distribution/);
    expect(nodeDistributionOf(dependencyPolicyOf({ capabilities: {} }), 'x64')).to.equal(null);
    expect(dependencyPolicyProblems({ ...policy, endpoints: [] })).to.include.members([
      'the dependency policy names no endpoint',
      'the dependency policy does not match its revision',
    ]);
    const outside = dependencyPolicyOf({
      capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
      artifacts: { files: { tool: { version: '1', url: 'https://example.invalid/t', sha256: 'b'.repeat(64) } } },
    });
    expect(dependencyPolicyProblems(outside)).to.include(
      'artifact tool downloads from example.invalid, outside the policy',
    );
  });

  it('limits no lockfile host for a build that installs no npm package, and keeps the other lockfile checks', () => {
    const oci = { endpoints: [{ host: 'registry-1.docker.io', category: 'oci-registry' }] };
    const entry = { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-x' };
    const lock = (packages) => ({
      lockfileVersion: 3,
      packages: { '': { dependencies: { a: '1.0.0' } }, ...packages },
    });
    const manifest = { dependencies: { a: '1.0.0' } };
    expect(lockfileProblems({ manifest, lock: lock({ 'node_modules/a': entry }), policy: oci }).problems).to.deep.equal(
      [],
    );
    const bare = lock({ 'node_modules/a': { resolved: entry.resolved } });
    expect(lockfileProblems({ manifest: {}, lock: bare, policy: oci }).problems).to.deep.equal([
      'the lockfile dependencies differ from the manifest',
      'node_modules/a has no integrity',
    ]);
  });

  it('finds a lockfile that does not match its manifest, lacks integrity or resolves outside the policy', () => {
    const manifest = { dependencies: { a: '^1.0.0' } };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': {
          version: '1.0.1',
          resolved: 'https://registry.npmjs.org/a/-/a-1.0.1.tgz',
          integrity: 'sha512-x',
        },
        'node_modules/b': {
          version: '2.0.0',
          resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz',
          integrity: 'sha512-y',
        },
        'node_modules/c': { version: '1.0.0', resolved: 'file:vendor/c.tgz' },
      },
    };
    expect(lockfileProblems({ manifest, lock, policy })).to.deep.equal({
      problems: [],
      packages: 3,
      registries: ['registry.npmjs.org'],
    });
    const drifted = lockfileProblems({ manifest: { dependencies: { a: '^2.0.0' } }, lock, policy });
    expect(drifted.problems).to.include('the lockfile dependencies differ from the manifest');
    const loose = structuredClone(lock);
    delete loose.packages['node_modules/b'].integrity;
    loose.packages['node_modules/d'] = {
      version: '1.0.0',
      resolved: 'https://npm.evil.invalid/d.tgz',
      integrity: 'sha512-z',
    };
    expect(lockfileProblems({ manifest, lock: loose, policy }).problems).to.have.members([
      'node_modules/b has no integrity',
      'packages resolve from npm.evil.invalid, outside the policy',
    ]);
    expect(lockfileProblems({ manifest, lock: { lockfileVersion: 1 }, policy }).problems).to.deep.equal([
      'the lockfile is not lockfileVersion 2 or 3',
    ]);
  });
});
