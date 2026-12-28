// The workflow audit of a publication: which workflows a push to one branch of one repository starts, which jobs their
// conditions admit, and which of them write outside the repository. Undecidable conditions, reusable workflows,
// unknown or dynamic actions and unstated token permissions fail closed.

import { describe, expect, it } from 'vitest';
import {
  UNKNOWN,
  evaluateExpression,
  pushStarts,
  pushWorkflows,
  runContext,
} from '../../../packages/underpost-cli/src/server/github/workflow-audit.js';

const SLUG = 'fixture-owner/engine-x-private';
const context = runContext(SLUG, 'main');
const workflow = (body) => [{ path: '.github/workflows/w.yml', content: body.join('\n') }];
const audit = (files, repository = SLUG) => pushWorkflows({ files, repository, branch: 'main' });
const job = (lines, permissions = ['permissions:', '  contents: read']) => [
  'on: [push]',
  ...permissions,
  'jobs:',
  '  only:',
  ...lines.map((line) => `    ${line}`),
];

describe('evaluateExpression', () => {
  it('decides repository, owner, event and ref comparisons case-insensitively', () => {
    expect(evaluateExpression("github.repository == 'FIXTURE-OWNER/engine-x-private'", context)).toBe(true);
    expect(evaluateExpression("${{ github.repository_owner == 'other' }}", context)).toBe(false);
    expect(evaluateExpression("github.event_name == 'push' && github.ref == 'refs/heads/main'", context)).toBe(true);
    expect(
      evaluateExpression(
        `contains(fromJSON('["fixture-owner","x"]'), github.repository_owner) && startsWith(github.ref, 'refs/heads/')`,
        context,
      ),
    ).toBe(true);
  });

  it('keeps unknown values unknown unless the other side decides', () => {
    expect(evaluateExpression("github.actor != 'dependabot[bot]'", context)).toBe(UNKNOWN);
    expect(evaluateExpression("github.actor != 'x' && github.repository == 'other/repo'", context)).toBe(false);
    expect(evaluateExpression("!cancelled() || github.repository == 'other/repo'", context)).toBe(UNKNOWN);
    expect(evaluateExpression("github.event.inputs.job == 'deploy' || always()", context)).toBe(true);
    expect(evaluateExpression('format(github.repository)', context)).toBe(UNKNOWN);
    expect(evaluateExpression("github.repository == 'a' ||", context)).toBe(UNKNOWN);
  });
});

describe('pushStarts', () => {
  it('reads push branch filters, negations and tag-only pushes', () => {
    expect(pushStarts({ push: { branches: ['main', '!main'] } }, 'main')).toBe(false);
    expect(pushStarts({ push: { branches: ['release/**', 'main'] } }, 'main')).toBe(true);
    expect(pushStarts({ push: { 'branches-ignore': ['ma*'] } }, 'main')).toBe(false);
    expect(pushStarts({ push: { branches: ['ma?n'] } }, 'main')).toBe(true);
    expect(pushStarts({ push: { tags: ['v*'] } }, 'main')).toBe(false);
    expect(pushStarts('workflow_dispatch', 'main')).toBe(false);
  });
});

describe('pushWorkflows', () => {
  it('admits a job a repository guard does not decide, even when it names another repository', () => {
    const [result] = audit(
      workflow(job(["if: github.repository == 'other/repo' || github.event_name == 'push'", 'runs-on: x'])),
    );
    expect(result).toEqual({ file: 'w.yml', trigger: 'push', risk: 'runs', jobs: ['only'], indicators: [] });
    expect(audit(workflow(job(["if: github.repository == 'other/repo'", 'runs-on: x'])))[0].risk).toBe('none');
  });

  it('counts reusable workflows, unknown or dynamic actions and unstated permissions as external writes', () => {
    const indicators = (lines, permissions) => audit(workflow(job(lines, permissions)))[0].indicators;
    expect(indicators(['uses: other/repo/.github/workflows/x.yml@main'])).toEqual(['reusable-workflow']);
    expect(indicators(['runs-on: x', 'steps:', '  - uses: someone/action@v1'])).toEqual(['unknown-action']);
    expect(indicators(['runs-on: x', 'steps:', '  - uses: ${{ matrix.action }}'])).toEqual(['unknown-action']);
    expect(indicators(['runs-on: x', 'steps:', '  - uses: ./.github/actions/local'])).toEqual(['unknown-action']);
    expect(indicators(['runs-on: x', 'steps:', '  - uses: actions/checkout@v4'], [])).toEqual(['default-permissions']);
    expect(indicators(['runs-on: x'], ['permissions: write-all'])).toEqual(['write-permission']);
    expect(indicators(['runs-on: x', 'steps:', '  - uses: actions/upload-artifact@v4'])).toEqual(['artifact-upload']);
    expect(indicators(['runs-on: x', 'steps:', '  - run: curl -X POST https://example.invalid/hook'])).toEqual([
      'http-write',
    ]);
    expect(
      indicators([
        'runs-on: x',
        'steps:',
        '  - run: curl -fsSL https://example.invalid/setup | bash -',
        '  - run: npm ci',
      ]),
    ).toEqual([]);
  });

  it('follows a workflow_run chain from a started workflow, and fails closed on an unreadable file', () => {
    const files = [
      { path: '.github/workflows/test.yml', content: job(['runs-on: x']).concat(['name: Test']).join('\n') },
      {
        path: '.github/workflows/after.yml',
        content: [
          'on:',
          '  workflow_run:',
          '    workflows: [Test]',
          'permissions:',
          '  contents: read',
          'jobs:',
          '  upload:',
          '    runs-on: x',
          '    steps:',
          '      - uses: coverallsapp/github-action@v2',
        ].join('\n'),
      },
      { path: '.github/workflows/broken.yml', content: 'on: [push\njobs: {' },
    ];
    expect(audit(files)).toEqual([
      { file: 'test.yml', trigger: 'push', risk: 'runs', jobs: ['only'], indicators: [] },
      {
        file: 'after.yml',
        trigger: 'workflow_run:test.yml',
        risk: 'external-write',
        jobs: ['upload'],
        indicators: ['coveralls'],
      },
      { file: 'broken.yml', trigger: 'unknown', risk: 'external-write', jobs: [], indicators: ['unreadable'] },
    ]);
  });
});
