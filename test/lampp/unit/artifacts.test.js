'use strict';

import { expect } from 'chai';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import catalog from '../../../src/projects/lampp/catalog-lampp.js';
import { pluginArtifact, withVerifiedArtifact } from '../../../src/projects/lampp/runtime/artifacts.js';

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

describe('LAMP pinned artifacts', () => {
  let root;
  const artifact = { file: 'tool-1.0.zip', url: 'https://example.invalid/tool-1.0.zip', sha256: sha256('tool') };

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lampp-artifacts-'));
  });
  afterEach(() => fs.removeSync(root));

  it('uses the image copy in place when it matches its pin, with no download', () => {
    fs.writeFileSync(nodePath.join(root, artifact.file), 'tool');
    const download = () => expect.fail('no download');
    expect(withVerifiedArtifact(artifact, (path) => path, { root, download })).to.equal(
      nodePath.join(root, artifact.file),
    );
  });

  it('stops on an image copy that does not match its pin', () => {
    fs.writeFileSync(nodePath.join(root, artifact.file), 'changed');
    expect(() => withVerifiedArtifact(artifact, () => 'used', { root })).to.throw(/does not match the pinned SHA-256/);
  });

  it('checks a download against its pin and removes it after use', () => {
    let seen = '';
    const result = withVerifiedArtifact(
      artifact,
      (path) => {
        seen = path;
        return fs.readFileSync(path, 'utf8');
      },
      { root, download: (url, path) => fs.writeFileSync(path, 'tool') },
    );
    expect(result).to.equal('tool');
    expect(fs.existsSync(seen)).to.equal(false);
    expect(() =>
      withVerifiedArtifact(artifact, () => expect.fail('not used'), {
        root,
        download: (url, path) => fs.writeFileSync(path, 'other'),
      }),
    ).to.throw(/does not match/);
  });

  it('pins every download with its own SHA-256 and the digest its publisher publishes', () => {
    for (const [name, pinned] of Object.entries(catalog.artifacts.files)) {
      expect(pinned.sha256, name).to.match(/^[0-9a-f]{64}$/);
      expect(pinned.url, name).to.match(/^https:\/\//);
      expect(pinned.url, name).to.not.match(/latest/);
      const published = Object.keys(pinned.upstream).filter((key) => key !== 'source');
      expect(published, name).to.not.be.empty;
      expect(pinned.upstream.source, name).to.match(/^https:\/\//);
    }
  });

  it('pins every plugin and marks the security plugins required', () => {
    const plugins = catalog.artifacts.wordpressPlugins;
    for (const plugin of plugins) {
      expect(plugin.version, plugin.slug).to.match(/^\d+(\.\d+)+$/);
      expect(plugin.sha256, plugin.slug).to.match(/^[0-9a-f]{64}$/);
      expect(pluginArtifact(plugin).url).to.equal(
        `https://downloads.wordpress.org/plugin/${plugin.slug}.${plugin.version}.zip`,
      );
    }
    expect(plugins.filter(({ required }) => required).map(({ slug }) => slug)).to.deep.equal([
      'wordfence',
      'all-in-one-wp-security-and-firewall',
      'sucuri-scanner',
      'cleantalk-spam-protect',
    ]);
    expect(plugins.filter(({ required }) => !required).every(({ when }) => Boolean(when))).to.equal(true);
  });
});
