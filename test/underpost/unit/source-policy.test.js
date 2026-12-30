'use strict';

import { expect } from 'chai';
import {
  assertPrivateRemote,
  classifyRemote,
  normalizeRemote,
} from '../../../packages/underpost-cli/src/server/release/source-policy.js';

const REPOSITORIES = [
  'underpostnet/engine-control-private',
  'underpostnet/engine-private',
  'underpostnet/engine-cyberia-private',
  'underpostnet/cyberia-server-private',
];
const policy = { repositories: REPOSITORIES };

describe('the private source policy', () => {
  it('normalizes the HTTPS, SSH and scp forms of one repository to one slug', () => {
    for (const url of [
      'https://github.com/underpostnet/engine-cyberia-private',
      'https://github.com/underpostnet/engine-cyberia-private.git/',
      'https://x-access-token:ghp_secret@GitHub.com/underpostnet/engine-cyberia-private.git',
      'ssh://git@github.com/underpostnet/engine-cyberia-private.git',
      'git@github.com:underpostnet/engine-cyberia-private.git',
    ])
      expect(normalizeRemote(url), url).to.include({
        host: 'github.com',
        slug: 'underpostnet/engine-cyberia-private',
      });
    expect(normalizeRemote('/home/dd/engine').form).to.equal('path');
    expect(normalizeRemote('file:///srv/engine.git').form).to.equal('path');
    expect(normalizeRemote('')).to.equal(null);
  });

  it('passes only the private repositories the release names', () => {
    for (const url of [
      'https://github.com/underpostnet/engine-control-private',
      'git@github.com:underpostnet/cyberia-server-private.git',
    ])
      expect(classifyRemote(url, policy).class, url).to.equal('private');
    expect(assertPrivateRemote('https://github.com/underpostnet/engine-private.git', policy)).to.equal(
      'underpostnet/engine-private',
    );
  });

  it('names a public-channel remote public, whatever form it takes', () => {
    for (const url of [
      'https://github.com/underpostnet/engine',
      'git@github.com:underpostnet/engine.git',
      'https://github.com/underpostnet/engine-cyberia',
      'https://github.com/underpostnet/cyberia-server.git',
    ]) {
      const found = classifyRemote(url, policy);
      expect(found.class, url).to.equal('public');
      expect(() => assertPrivateRemote(url, policy), url).to.throw(/\(public\)/);
    }
  });

  it('accepts the own name of a repository a route serves, and only when the release names it', () => {
    const url = 'https://github.com/underpostnet/netlify_site.git';
    const sites = ['underpostnet/netlify_site'];
    expect(classifyRemote(url, policy).class).to.equal('public');
    expect(classifyRemote(url, { ...policy, sites }).class).to.equal('unknown');
    expect(classifyRemote(url, { repositories: [...policy.repositories, ...sites], sites }).class).to.equal('private');
  });

  it('fails closed on an alias, another host, a path, a plain protocol or a repository outside the release', () => {
    for (const [url, reason] of [
      ['git@github-underpost:underpostnet/engine-private.git', /no allowed host/],
      ['https://gitlab.com/underpostnet/engine-private.git', /no allowed host/],
      ['/home/dd/engine-private', /local path/],
      ['git://github.com/underpostnet/engine-private.git', /git form/],
      ['http://github.com/underpostnet/engine-private.git', /http form/],
      ['https://github.com/underpostnet/engine-static-private', /no repository of this release/],
      ['https://github.com/attacker/engine-private', /no repository of this release/],
      ['https://github.com/', /no owner\/name/],
    ]) {
      const found = classifyRemote(url, policy);
      expect(found.class, url).to.equal('unknown');
      expect(found.reason, url).to.match(reason);
    }
  });

  it('reports a remote without its credential', () => {
    const found = classifyRemote(`https://user:ghp_${'x'.repeat(36)}@github.com/underpostnet/engine`, policy);
    expect(found.url).to.not.include('ghp_');
    expect(found.url).to.not.include('user:');
  });
});
