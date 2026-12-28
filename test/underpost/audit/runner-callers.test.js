// Each script, workflow, product CLI, product projection and document example of this checkout that starts a `run`
// runner names a registered runner and gives it only what its contract takes. The check reads the contract the
// command reads; the last cases prove that it finds each kind of defect.

import { describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { RUNNER_INPUTS } from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';
import { callProblems, commandWords, runnerCalls } from '../support/runner-calls.js';

// The checkouts of the instance projects carry a projection of `deploy/lib` and their own deploy scripts.
const PROJECTIONS = ['cyberia-server', 'cyberia-client'];

const SOURCES = [
  { root: 'deploy', extension: '.sh' },
  { root: 'packages/underpost-cli/scripts', extension: '.sh' },
  { root: '.github/workflows', extension: '.yml' },
  { root: 'bin', extension: '.js' },
  { root: 'src/projects', extension: '.js' },
  { root: 'packages/underpost-cli/src', extension: '.js' },
  ...PROJECTIONS.flatMap((project) => [
    { root: `${project}/deploy`, extension: '.sh' },
    { root: `${project}/.github/workflows`, extension: '.yml' },
  ]),
  // A decision record, a journal and a lab note name the runners of their time.
  {
    root: 'src/client/public/docs',
    extension: '.md',
    markdown: true,
    except: /\/underpost\/(adr|engineering-journal|lab-notes)\//,
  },
];

const filesOf = ({ root, extension, except }) =>
  fs.existsSync(root)
    ? fs
        .readdirSync(root, { recursive: true })
        .map((name) => nodePath.join(root, name))
        .filter((file) => file.endsWith(extension) && !file.includes('node_modules') && !except?.test(file))
    : [];

const callers = SOURCES.flatMap((source) =>
  filesOf(source).flatMap((file) =>
    runnerCalls(fs.readFileSync(file, 'utf8'), { markdown: source.markdown }).map((call) => ({ ...call, file })),
  ),
);
const problemsOf = (calls) =>
  calls.flatMap((call) => callProblems(call).map((problem) => `${call.file}:${call.line} ${problem}`));
const check = (command, options) => runnerCalls(command, options).flatMap(callProblems);

describe('run runner callers', () => {
  it('finds the callers of this checkout: scripts, workflows or product CLIs, and documents', () => {
    expect(callers.map(({ runner }) => runner)).toContain('sync');
    for (const extension of ['.sh', '.js'])
      expect(
        callers.some(({ file, nameOnly }) => file.endsWith(extension) && !nameOnly),
        extension,
      ).toBe(true);
  });

  it('names only registered runners', () => {
    const unknown = callers.filter(({ runner }) => !Object.hasOwn(RUNNER_INPUTS, runner));
    expect(unknown.map(({ file, line, runner }) => `${file}:${line} run ${runner}`)).toEqual([]);
  });

  it('gives each runner only the options, the values and the positional path its contract takes', () => {
    expect(problemsOf(callers.filter(({ file }) => !file.endsWith('.md')))).toEqual([]);
  });

  it('holds no document example that its runner refuses', () => {
    expect(problemsOf(callers.filter(({ file }) => file.endsWith('.md')))).toEqual([]);
  });
});

describe('the caller check', () => {
  it('takes a call its contract takes, in each form a source uses', () => {
    for (const command of [
      'node bin run sync --deploy-id dd-core --env production',
      'sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin run deploy --deployment $DEPLOYMENT_ID --deploy-id $DEPLOY_ID --env $DEPLOY_ENV"',
      'node bin run pull $src_repo${src_private_repo:+ --repo-engine-private $src_private_repo}',
      'node bin run deploy-state --deploy-id $DEPLOY_ID --env ${DEPLOY_ENV:-production}${1:+ $1}',
      'node bin run sync --init $(rollout_flags)',
      'underpost run stop dd-core-development-blue,dd-core-development-green',
      'node bin run get-traffic --env development,production --no-probe --json',
      'const command = `${cli} run sync --init --deploy-id ${deployId} --env ${env} ${deployFlags}`;',
      "runUnderpostCommand([...['run', 'cluster', '--env', 'development'], ...['--deploy-id', 'dd-core']]);",
      "runUnderpostCommand(['run', 'instance-build-manifest', '--deploy-id', 'dd-core', '--instance-id', id, ...flags]);",
    ])
      expect(check(command), command).toEqual([]);
  });

  it('joins a continued line, and stops a command at its operator and at the end of the string that holds it', () => {
    const [call] = runnerCalls(
      'bash -lc "node bin run instance \\\n   --deploy-id $ID --env production \\\n   --instance-id api" && echo done --versions',
    );
    expect(call).toMatchObject({ runner: 'instance', line: 1 });
    expect(call.words).toEqual(['--deploy-id', '$ID', '--env', 'production', '--instance-id', 'api']);
    expect(commandWords(' a "b c" \'d e\' f; g')).toEqual(['a', 'b c', 'd e', 'f']);
    expect(commandWords(' --env <environment> --traffic <blue|green> | tee log')).toEqual([
      '--env',
      '<environment>',
      '--traffic',
      '<blue|green>',
    ]);
  });

  it('names an unknown and a removed runner', () => {
    expect(check('node bin run verify-bundle --deploy-id $DEPLOY_ID --bundle $reference')).toEqual([
      'run verify-bundle: no such runner',
    ]);
    // A comment and an inline mention name a runner too.
    expect(check('# then node bin run dd-container')).toEqual(['run dd-container: no such runner']);
    expect(check('Use `underpost run ingress-refresh`.', { markdown: true })).toEqual([
      'run ingress-refresh: no such runner',
    ]);
  });

  it('names a flag outside the contract, with the reason the contract gives for a removed one', () => {
    expect(check('node bin run sync --deploy-id dd-core --env production --versions green')).toEqual([
      'run sync: sync deploys the colour that is not routed: it takes no --versions',
    ]);
    expect(check('node bin run cluster --dev')).toEqual([
      'run cluster: name the environment with --env development, not --dev',
    ]);
    expect(check('node bin run deploy --deployment $ID --bundle ref')).toEqual([
      'run deploy: deploy takes no --bundle',
    ]);
    expect(check('node bin run deploy --deployment $ID --replicas 2')).toEqual([
      'run deploy: deploy runs the pod count of its deployment: it takes no --replicas',
    ]);
    expect(check("runUnderpostCommand(['run', 'cluster', '--env', 'development', '--replicas', '1']);")).toEqual([
      'run cluster: cluster starts the pods the rollout profile of each deployment declares: it takes no --replicas',
    ]);
    // A list of flags the source does not fix hides no flag the source names.
    expect(check('node bin run sync $(rollout_flags) --traffic green')).toEqual([
      'run sync: sync deploys the colour that is not routed: it takes no --traffic',
    ]);
  });

  it('names a positional path a runner does not take, and a second one', () => {
    expect(check('node bin run deploy dd-core production')[0]).toBe(
      'run deploy: one positional path, not also "production"',
    );
    expect(check('node bin run sync dd-core --deploy-id dd-core --env production')).toEqual([
      expect.stringContaining('run sync: sync takes no positional path ("dd-core")'),
    ]);
  });

  it('names a missing option, a flag with no value and a value of the wrong type', () => {
    expect(check('node bin run deploy --deploy-id dd-core')).toEqual([
      expect.stringContaining('run deploy: deploy reconciles one verified deployment: deploy --deployment <id>'),
    ]);
    expect(check('node bin run sync --env production')).toEqual([
      expect.stringContaining('run sync: sync takes --deploy-id <id>'),
    ]);
    expect(check('node bin run sync --deploy-id --env production')).toEqual([
      'run sync: --deploy-id takes a value',
      expect.stringContaining('run sync: sync takes --deploy-id <id>'),
    ]);
    expect(check('node bin run promote --deploy-id dd-core --env production --traffic red')).toEqual([
      'run promote: --traffic takes blue or green: red',
    ]);
    expect(check('node bin run stop --deploy-id dd-core --env development --instance-id a,b')).toEqual([
      'run stop: --instance-id takes one id, with no list and no path: a,b',
    ]);
  });

  it('reads the code of a document only: a block, an inline command and a synopsis', () => {
    const document = [
      'The command underpost run sync deploys the colour with no traffic.',
      'Run `underpost run sync --deploy-id dd-core --env production --versions green`.',
      '`underpost run sync` reads the target first.',
      '```bash',
      'node bin run deploy --deploy-id dd-core',
      '```',
      '`underpost run sync --deploy-id <id> --env <environment> [--init] [--render-only] [options]`',
    ].join('\n');
    const calls = runnerCalls(document, { markdown: true });
    expect(calls.map(({ runner, line, nameOnly }) => [runner, line, nameOnly])).toEqual([
      ['deploy', 5, false],
      ['sync', 2, false],
      ['sync', 3, true],
      ['sync', 7, false],
    ]);
    expect(calls.flatMap(callProblems)).toEqual([
      expect.stringContaining('run deploy: deploy reconciles one verified deployment: deploy --deployment <id>'),
      'run sync: sync deploys the colour that is not routed: it takes no --versions',
    ]);
  });
});
