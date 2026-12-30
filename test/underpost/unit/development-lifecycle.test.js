'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { load } from 'js-yaml';
import { globSync } from 'node:fs';
import {
  DEVELOPMENT_TYPES,
  MANAGED_BLOCK,
  PULL_REQUEST_TEMPLATE,
  developmentBlock,
  developmentBranch,
  issueReference,
  pullRequestFindings,
  pullRequestTitle,
  replaceDevelopmentBlock,
} from '../../../packages/underpost-cli/src/server/github/development-lifecycle.js';
import { COMMIT_TYPES } from '../../../packages/underpost-cli/src/server/release/commit-message.js';
import { unslicedTree } from '../../support/tree.js';

const issue = { repository: 'underpostnet/engine', number: 12, reference: 'underpostnet/engine#12' };
// The pull request template and the Issue Forms ship only in the engine repository, which takes the pull requests.
const inEngine = it.skipIf(!unslicedTree);

describe('development branches', () => {
  it('takes the five development types with a lowercase kebab-case slug', () => {
    expect(Object.keys(DEVELOPMENT_TYPES)).to.deep.equal(['feat', 'chg', 'fix', 'chore', 'exp']);
    for (const [type, name] of [
      ['feat', 'Feature'],
      ['chg', 'Change'],
      ['fix', 'Bug fix'],
      ['chore', 'Maintenance'],
      ['exp', 'Experiment'],
    ])
      expect(developmentBranch(`${type}/12-spatial-index`)).to.include({ type, title: name, slug: '12-spatial-index' });
  });

  it('refuses any other branch name', () => {
    for (const name of [
      'master',
      'feature/spatial-index',
      'feat/Spatial-Index',
      'feat/spatial_index',
      'feat/spatial--index',
      'feat/-spatial',
      'feat/spatial/index',
      'feat/',
      'dependabot/npm_and_yarn/x',
      '',
    ])
      expect(() => developmentBranch(name), name).to.throw('is not a development branch');
  });

  it('maps each development type to a known commit type and to its own label', () => {
    const labels = Object.values(DEVELOPMENT_TYPES).map(({ label }) => label);
    expect(new Set(labels).size).to.equal(labels.length);
    for (const { commit } of Object.values(DEVELOPMENT_TYPES)) expect(COMMIT_TYPES).to.have.property(commit);
  });
});

describe('Issue references', () => {
  it('reads a number, #number, owner/repo#number and an Issue URL', () => {
    const repository = 'underpostnet/engine';
    for (const value of [
      '12',
      '#12',
      12,
      ' underpostnet/engine#12 ',
      'https://github.com/underpostnet/engine/issues/12',
    ])
      expect(issueReference(value, { repository }), `${value}`).to.deep.equal(issue);
    expect(issueReference('underpost/cyberia-server#3', { repository }).reference).to.equal(
      'underpost/cyberia-server#3',
    );
  });

  it('refuses text that names no Issue, and a bare number without a repository', () => {
    for (const value of ['', '0', '#', '12a', 'owner#12', 'https://github.com/o/r/pull/12'])
      expect(() => issueReference(value, { repository: 'o/r' }), value).to.throw('is not an Issue reference');
    expect(() => issueReference('12')).to.throw('names no repository: give owner/repo#12');
  });
});

describe('pull requests', () => {
  const branch = developmentBranch('chg/centralize-pull-requests');

  it('titles a pull request with the Issue title when it is a Conventional Commit subject', () => {
    expect(pullRequestTitle({ title: 'refactor(github): centralize pull request operations' }, branch)).to.equal(
      'refactor(github): centralize pull request operations',
    );
    expect(pullRequestTitle({ title: ' Centralize pull request operations ' }, branch)).to.equal(
      'refactor: Centralize pull request operations',
    );
  });

  it('replaces only the managed block of a body, whatever people wrote around it', () => {
    const block = developmentBlock({
      keyword: 'Closes',
      issue,
      branch,
      commits: [{ shortRevision: 'abc1234', subject: 'refactor(github): centralize $& and $1' }],
    });
    expect(block.split('\n')).to.deep.equal([
      MANAGED_BLOCK.start,
      'Closes underpostnet/engine#12',
      '',
      '**Development type:** Change · `chg/centralize-pull-requests`',
      '',
      '**Commits**',
      '',
      '- `abc1234` refactor(github): centralize $& and $1',
      MANAGED_BLOCK.end,
    ]);
    const body = `Intro by hand.\n${MANAGED_BLOCK.start}\nRefs #1\n${MANAGED_BLOCK.end}\n\n## Testing\n\nRan it.`;
    expect(replaceDevelopmentBlock(body, block)).to.equal(`Intro by hand.\n${block}\n\n## Testing\n\nRan it.`);
    expect(replaceDevelopmentBlock('No block here.', block)).to.equal(null);
  });

  inEngine('fills the managed block of the repository template, which carries every section of the protocol', () => {
    const template = fs.readFileSync(PULL_REQUEST_TEMPLATE, 'utf8');
    for (const section of [
      '## Summary',
      '## Technical details',
      '## Testing',
      '## Compatibility and breaking changes',
      '## Operational and deployment impact',
      '## Acceptance criteria',
    ])
      expect(template).to.include(section);
    const block = developmentBlock({ keyword: 'Refs', issue, branch });
    const body = replaceDevelopmentBlock(template, block);
    expect(body).to.include('Refs underpostnet/engine#12').and.to.include('## Acceptance criteria');
    // The placeholder of the template names no Issue.
    expect(pullRequestFindings({ branch: branch.name, title: 'refactor: x', body: template })[2].ok).to.equal(false);
  });

  it('checks the branch, the Conventional title and the Issue keyword of a pull request', () => {
    const ok = (findings) => findings.map(({ check, ok: passed }) => `${check}:${passed}`);
    expect(
      ok(
        pullRequestFindings({ branch: 'fix/dispatch-ref', title: 'fix(engine)!: refuse a dispatch', body: 'Fixes #3' }),
      ),
    ).to.deep.equal(['branch:true', 'title:true', 'issue:true']);
    expect(
      ok(pullRequestFindings({ branch: 'hotfix', title: 'Refuse a dispatch', body: '<!-- Closes #3 -->' })),
    ).to.deep.equal(['branch:false', 'title:false', 'issue:false']);
    for (const body of ['Refs: underpostnet/engine#3', 'resolves underpost/cyberia-server#9', 'CLOSES: #3'])
      expect(pullRequestFindings({ branch: 'exp/x', title: 'feat: x', body })[2].ok, body).to.equal(true);
    for (const body of ['', 'Closes #0', 'See #3', 'Closes owner/repo#<issue-number>'])
      expect(pullRequestFindings({ branch: 'exp/x', title: 'feat: x', body })[2].ok, body).to.equal(false);
  });
});

describe.skipIf(!unslicedTree)('the Issue Forms', () => {
  const forms = globSync('.github/ISSUE_TEMPLATE/*.yml')
    .filter((file) => !file.endsWith('config.yml'))
    .map((file) => ({ file, form: load(fs.readFileSync(file, 'utf8')) }));

  it('give each development type one form, with its label, its commit type and its branch prefix', () => {
    expect(forms).to.have.length(Object.keys(DEVELOPMENT_TYPES).length);
    for (const [type, { name, commit, label }] of Object.entries(DEVELOPMENT_TYPES)) {
      const match = forms.find(({ form }) => form.labels?.includes(label));
      expect(match, label).to.not.equal(undefined);
      expect(match.form.name).to.equal(name);
      expect(match.form.title).to.equal(`${commit}: `);
      expect(match.form.body[0].attributes.value).to.include(`\`${type}/<slug>\``);
    }
  });

  it('ask for the summary and the acceptance criteria, and open no blank Issue', () => {
    for (const { file, form } of forms)
      for (const id of ['summary', 'acceptance'])
        expect(form.body.find((field) => field.id === id)?.validations?.required, `${file}#${id}`).to.equal(true);
    expect(load(fs.readFileSync('.github/ISSUE_TEMPLATE/config.yml', 'utf8'))).to.deep.equal({
      blank_issues_enabled: false,
    });
  });
});
