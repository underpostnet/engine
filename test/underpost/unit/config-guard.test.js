'use strict';

import { expect } from 'chai';
import {
  configDataKey,
  configItems,
  configPathClass,
  configProblemsSummary,
  configTreeProblems,
  credentialFindings,
  secretConfigPatterns,
} from '../../../packages/underpost-cli/src/server/runtime/config-guard.js';

// Synthetic credentials only, assembled at run time so no source line holds a whole token.
const FIXTURE = Object.freeze({
  github: ['ghp', '_', 'a1B2'.repeat(8)].join(''),
  anthropic: ['sk', '-ant-api03-', 'x9Y8'.repeat(8)].join(''),
  aws: ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join(''),
  password: 'fixture-Passw0rd-not-real',
});

describe('the configuration a workload pod reads', () => {
  it('allows the conf files, the dependency manifest and the replica conf of the deploy only', () => {
    const runtime = [
      'conf/dd-cyberia/conf.server.json',
      'conf/dd-cyberia/conf.server.dev.objectlayer.json',
      'conf/dd-cyberia/package.json',
      'replica/dd-cyberia-r2/conf.client.json',
    ];
    for (const path of runtime) expect(configPathClass(path, 'dd-cyberia'), path).to.equal('runtime');
    for (const path of [
      'conf/dd-core/conf.server.json',
      'conf/dd-cyberia/storage.json',
      'conf/dd-cyberia/build/production/deployment.yaml',
      'conf/dd-cyberia/instances/mmo-server/build/production/proxy.yaml',
      'deploy/dd.routes',
      'deploy/conf.cluster.json',
    ])
      expect(configPathClass(path, 'dd-cyberia'), path).to.equal('host');
    expect(configPathClass('conf/dd-cyberia/client-bundle.json', 'dd-cyberia')).to.equal('generated');
  });

  it('classes credential material as secret wherever it sits, before every other rule', () => {
    for (const path of [
      'conf/dd-cyberia/.env.production',
      'conf/dd-cyberia/.env.production.oci',
      'conf/dd-cyberia/docker-compose/cyberia/compose.env',
      'conf/dd-cyberia/instances/mmo-server/env/production.env',
      'deploy/id_rsa',
      'deploy/id_rsa.pub',
      'deploy/mongodb-password',
      'deploy/mongodb-keyfile',
      'deploy/ipfs-cluster-secret',
      'deploy/client_secret_123.apps.googleusercontent.com.json',
      'deploy/scopes/host.env.production',
      'deploy/users/admin/key',
      'secrets/production/workloads/dd-cyberia.enc.yaml',
      'ssl/www.example.com/key.pem',
    ])
      expect(configPathClass(path, 'dd-cyberia'), path).to.equal('secret');
    expect(configPathClass('conf/dd-cyberia/.env.example', 'dd-cyberia')).to.equal('host');
  });

  it('names the environment files the SecretProvider seals for one environment', () => {
    const patterns = secretConfigPatterns('dd-test', 'production');
    const sealed = (path) => patterns.some((pattern) => pattern.test(path));
    expect(sealed('conf/dd-test/.env.production')).to.equal(true);
    expect(sealed('conf/dd-test/.env.production.oci')).to.equal(true);
    expect(sealed('replica/dd-test-r2/.env.production.oci')).to.equal(true);
    expect(sealed('conf/dd-test/.env.development')).to.equal(false);
    expect(sealed('conf/dd-core/.env.production')).to.equal(false);
    expect(() => secretConfigPatterns('dd-test', '../x')).to.throw('Invalid environment');
  });
});

describe('the credential scanner', () => {
  it('finds a private key, a provider token, a URL password and a literal of a sensitive name', () => {
    const text = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      `token=${FIXTURE.github}`,
      `"apiKey": "${FIXTURE.anthropic}"`,
      `aws = ${FIXTURE.aws}`,
      'uri: mongodb://admin:fixture-pass@mongodb-0:27017',
      `DB_PASSWORD=${FIXTURE.password}`,
      `    "password": "${FIXTURE.password}",`,
    ].join('\n');
    expect(credentialFindings(text)).to.deep.equal([
      { line: 1, rule: 'private-key' },
      { line: 2, rule: 'provider-token' },
      { line: 3, rule: 'provider-token' },
      { line: 4, rule: 'provider-token' },
      { line: 5, rule: 'url-credential' },
      { line: 6, rule: 'sensitive-literal' },
      { line: 7, rule: 'sensitive-literal' },
    ]);
  });

  it('accepts references, names, scalars and version ranges written to sensitive names', () => {
    const text = [
      '"password": "env:DB_PASSWORD"',
      '"pass": "env:SMTP_AUTH_PASS_CYBERIA"',
      '"port": "env:SMTP_PORT:int:465"',
      'JWT_SECRET: ${JWT_SECRET}',
      'secretName: www-cyberiaonline-com',
      'tokenPath: /run/secrets/token',
      '"cookie-parser": "^1.4.6"',
      '"password": ""',
      'secret: true',
      'apiKey: <placeholder>',
      '"secrets": {',
    ].join('\n');
    expect(credentialFindings(text)).to.deep.equal([]);
  });

  it('reports a finding by path, line and rule, never by value', () => {
    const problems = configTreeProblems({
      deployId: 'dd-test',
      files: [
        { path: 'conf/dd-test/conf.server.json', content: `{\n  "token": "${FIXTURE.github}"\n}` },
        { path: 'conf/dd-test/.env.production', content: `JWT_SECRET=${FIXTURE.password}` },
        { path: 'deploy/id_rsa', content: '' },
      ],
    });
    expect(problems).to.deep.equal([
      { path: 'conf/dd-test/conf.server.json', class: 'runtime', line: 2, rule: 'provider-token' },
      { path: 'conf/dd-test/.env.production', class: 'secret', rule: 'not-allowlisted' },
      { path: 'deploy/id_rsa', class: 'secret', rule: 'not-allowlisted' },
    ]);
    const summary = configProblemsSummary(problems);
    expect(summary).to.equal(
      'conf/dd-test/conf.server.json:2 runtime provider-token; conf/dd-test/.env.production secret not-allowlisted; ' +
        'deploy/id_rsa secret not-allowlisted',
    );
    for (const value of Object.values(FIXTURE)) expect(JSON.stringify(problems) + summary).to.not.include(value);
  });

  it('lets a caller allow the generated bundle reference beside the runtime files', () => {
    const files = [{ path: 'conf/dd-test/client-bundle.json', content: '{"reference":"r/b@sha256:00"}' }];
    expect(configTreeProblems({ files, deployId: 'dd-test' })[0].rule).to.equal('not-allowlisted');
    expect(configTreeProblems({ files, deployId: 'dd-test', allow: ['runtime', 'generated'] })).to.deep.equal([]);
  });
});

describe('the data keys of a configuration', () => {
  it('maps each path to one valid key and keeps the items sorted by path', () => {
    expect(configDataKey('conf/dd-cyberia/.env.production')).to.equal('conf__dd-cyberia__.env.production');
    expect(configItems(['conf/dd-x/package.json', 'conf/dd-x/conf.server.json'])).to.deep.equal([
      { key: 'conf__dd-x__conf.server.json', path: 'conf/dd-x/conf.server.json' },
      { key: 'conf__dd-x__package.json', path: 'conf/dd-x/package.json' },
    ]);
    expect(() => configDataKey('conf/dd x/a.json')).to.throw('has no valid data key');
    expect(() => configItems(['a/b', 'a__b'])).to.throw('Two configuration paths share a key');
  });
});
