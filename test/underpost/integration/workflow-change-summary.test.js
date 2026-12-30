'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { load } from 'js-yaml';
import { execFileSync, spawnSync } from 'node:child_process';
import nodePath from 'node:path';
import os from 'node:os';
import { parseGithubEnv } from '../support/github-env.js';

const stepOf = (file, job, name, index = 0) =>
  load(fs.readFileSync(`.github/workflows/${file}`, 'utf8'))
    .jobs[job].steps.filter((step) => step.name === name)
    .at(index);

// Runs the real `run` script of a workflow step with bash, in a scratch Git workspace, against the CLI of this tree.
describe('change summary workflow steps', () => {
  const resolve = stepOf('npmpkg.ci.yml', 'pwa-microservices-template', 'Resolve the change summary');
  let scratch, workspace, base;

  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
  const commit = (subject) => {
    fs.appendFileSync(nodePath.join(workspace, 'changes'), `${subject}\n`);
    git('add', 'changes');
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  };

  /** The variables the step hands to the next steps, for a dispatch input and a push `before`. */
  const runStep = (run, env) => {
    const githubEnv = nodePath.join(scratch, 'github-env');
    fs.writeFileSync(githubEnv, '');
    const result = spawnSync('bash', ['-e', '-c', run], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        npm_config_prefix: nodePath.join(scratch, 'npm-global'),
        GITHUB_ENV: githubEnv,
        ...env,
      },
    });
    expect(result.status, result.stderr).to.equal(0);
    const values = parseGithubEnv(fs.readFileSync(githubEnv, 'utf8'));
    expect(Object.keys(values)).to.deep.equal(['CHANGE_SUMMARY', 'CHANGE_MESSAGE']);
    return { summary: JSON.parse(values.CHANGE_SUMMARY), message: values.CHANGE_MESSAGE };
  };
  const subjects = ({ summary }) => summary.entries.map(({ scope, subject }) => `[${scope ?? ''}] ${subject}`);

  beforeAll(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-workflow-summary-')));
    workspace = nodePath.join(scratch, 'engine');
    fs.outputJsonSync(nodePath.join(workspace, 'package.json'), { name: 'engine' });
    fs.mkdirpSync(nodePath.join(workspace, 'engine-private/deploy'));
    fs.mkdirpSync(nodePath.join(workspace, 'src/cli'));
    fs.symlinkSync(nodePath.resolve('bin'), nodePath.join(workspace, 'bin'));
    git('init', '-q', '-b', 'master');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    base = commit('chore(base): start');
    commit('feat(cli): add a flag');
    git('switch', '-q', '-c', 'topic');
    commit('fix(db): close the pool');
    commit('docs(adr): record the decision');
    git('switch', '-q', 'master');
    git('merge', '-q', '--no-ff', '-m', "Merge branch 'topic'", 'topic');
  });

  afterAll(() => fs.removeSync(scratch));

  it('passes the dispatch input and the push base to the CLI as data, never as shell code', () => {
    expect(resolve.env).to.deep.equal({
      CHANGE_SUMMARY: '${{ github.event.inputs.change_summary }}',
      PUSH_BEFORE: '${{ github.event.before }}',
    });
    expect(resolve.run).to.include('--since "$PUSH_BEFORE"').and.include('--github-env');
  });

  it('honors a manual summary on dispatch, whatever the push base', () => {
    const input = 'feat(api): ship $(touch pwned) `id`\nØresund ✓ 日本\nEOF_fake\nNAME=injected';
    for (const before of ['', base]) {
      const result = runStep(resolve.run, { CHANGE_SUMMARY: input, PUSH_BEFORE: before });
      expect(subjects(result)).to.deep.equal([
        '[api] ship $(touch pwned) `id`',
        '[] Øresund ✓ 日本',
        '[] EOF_fake',
        '[] NAME=injected',
      ]);
      expect(result.message.split('\n').slice(0, 4)).to.deep.equal([
        '[api] ship $(touch pwned) `id`',
        'Øresund ✓ 日本',
        'EOF_fake',
        'NAME=injected',
      ]);
    }
    expect(fs.existsSync(nodePath.join(workspace, 'pwned'))).to.equal(false);
  });

  it('summarizes every commit a push brought, merged branches included', () => {
    expect(subjects(runStep(resolve.run, { CHANGE_SUMMARY: '', PUSH_BEFORE: base }))).to.have.members([
      '[cli] add a flag',
      '[db] close the pool',
      '[adr] record the decision',
    ]);
  });

  it('summarizes what the pushed commit brought when the push base is empty, all zeros or unreachable', () => {
    for (const before of ['', '0'.repeat(40), 'deadbeef'.repeat(5)])
      expect(subjects(runStep(resolve.run, { CHANGE_SUMMARY: '', PUSH_BEFORE: before })), before).to.have.members([
        '[db] close the pool',
        '[adr] record the decision',
      ]);
  });

  it('falls back to its own message when the commits hold no summary entry', () => {
    git('commit', '-q', '--allow-empty', '-m', 'update');
    try {
      expect(subjects(runStep(resolve.run, { CHANGE_SUMMARY: '', PUSH_BEFORE: '' }))).to.deep.equal([
        '[] Update repository',
      ]);
    } finally {
      git('reset', '-q', '--hard', 'HEAD~1');
    }
  });

  it('carries on the summary that a propagated commit message holds in its trailer', () => {
    const ghpkg = stepOf('ghpkg.ci.yml', 'pwa-microservices-template-ghpk', 'Resolve the change summary');
    const { summary } = runStep(resolve.run, { CHANGE_SUMMARY: 'fix(db): close the pool', PUSH_BEFORE: '' });
    const propagated = runStep(ghpkg.run, {
      CHANGE_SUMMARY: `ci(package): update\n\nChange-Summary: ${JSON.stringify(summary)}`,
    });
    expect(propagated.summary).to.deep.equal(summary);
  });
});
