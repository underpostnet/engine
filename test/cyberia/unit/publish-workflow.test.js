import { expect } from 'chai';
import fs from 'fs-extra';
// Named import: js-yaml's ESM build exports no default.
import { load } from 'js-yaml';
import { buildProductPackageJson } from '../../../packages/underpost-cli/src/server/build/package.js';
import { runPublishStep } from '../../support/npm-publication.js';
import catalog from '../../../src/projects/cyberia/catalog-cyberia.js';

const workflow = load(fs.readFileSync('./.github/workflows/publish.cyberia.ci.yml', 'utf8'));

describe('the cyberia publish workflow', () => {
  const script = (job, name) => workflow.jobs[job].steps.find((step) => step.name === name).run;
  const publishAs = (repository, options = {}) =>
    runPublishStep({ run: script('npm', 'Publish to npm'), repository, ...options });
  const identity = (name, repository) => `name=${name} repository.url=git+https://github.com/${repository}.git`;

  it('publishes one name for each repository, with the identity of the repository', () => {
    for (const [repository, name] of [
      ['underpostnet/engine-cyberia', 'cyberia'],
      ['underpostnet/engine-ghpkg-cyberia', '@underpostnet/cyberia'],
      ['underpost/engine-ghpkg-cyberia', '@underpost/cyberia'],
    ]) {
      expect(workflow.jobs.npm.if).to.include(`github.repository == '${repository}'`);
      expect(publishAs(repository)).to.deep.equal({
        status: 0,
        calls: [`${identity(name, repository)} --provenance --access public`],
      });
      expect(publishAs(repository, { registry: { [name]: 'sha' } })).to.deep.equal({ status: 0, calls: [] });
      expect(publishAs(repository, { registry: { [name]: 'other' } })).to.deep.equal({ status: 1, calls: [] });
      expect(publishAs(repository, { tag: 'v1.2.4' })).to.deep.equal({ status: 1, calls: [] });
    }
  });

  it('writes the scoped name to GitHub Packages after npm', () => {
    const repository = 'underpost/engine-ghpkg-cyberia';
    expect(workflow.jobs['github-packages']).to.include({
      needs: 'npm',
      if: "endsWith(github.repository, '/engine-ghpkg-cyberia')",
    });
    const run = script('github-packages', 'Publish to GitHub Packages');
    expect(runPublishStep({ run, repository }).calls).to.deep.equal([`${identity('@underpost/cyberia', repository)} `]);
  });

  it('declares the packages of Underpost as its own dependencies, in a manifest npm accepts', () => {
    const engine = fs.readJsonSync('./package.json');
    const manifest = buildProductPackageJson({
      basePackageJson: { ...engine, private: true },
      sourcePackageJson: engine,
      catalog,
      confName: 'dd-cyberia',
      customBin: catalog.packageBin,
    });
    expect(manifest).to.include({ name: 'cyberia' });
    expect(manifest).to.not.have.property('private');
    expect(manifest.dependencies).to.include.keys('underpost', '@underpostnet/runtime', '@underpostnet/pwa-builder');
  });
});
