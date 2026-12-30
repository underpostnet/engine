// The boundaries of the cluster orchestrator, read from the source: `run` is a façade over the use cases, the use
// cases import no CLI module, and no orchestration module or host script holds a value of one deployment.

import { describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import nodePath from 'node:path';

const CLI_SOURCE = 'packages/underpost-cli/src';
const FACADE = `${CLI_SOURCE}/cli/run.js`;
/** The services that plan and run an operation on a target. */
const ORCHESTRATION = ['server/rollout', 'server/cluster', 'server/release'].map((name) => `${CLI_SOURCE}/${name}`);

const filesOf = (root, extension) =>
  fs
    .readdirSync(root, { recursive: true })
    .map((name) => nodePath.join(root, name))
    .filter((file) => file.endsWith(extension) && fs.statSync(file).isFile())
    .sort();

/** The lines of a source file that are code: a comment line names examples, never a decision. */
const codeLines = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((text, index) => ({ file, line: index + 1, text }))
    .filter(({ text }) => !/^\s*(\*|\/\/|\/\*|#)/.test(text));

/** The module each static or dynamic import of a file names, as a path from the root. */
const importsOf = (file) =>
  [...fs.readFileSync(file, 'utf8').matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map(
    ([, specifier]) => nodePath.join(nodePath.dirname(file), specifier),
  );

const found = (hits) => hits.map(({ file, line, text }) => `${file}:${line}: ${text.trim()}`);

describe('the run façade', () => {
  const source = fs.readFileSync(FACADE, 'utf8');

  it('imports the use cases, the contracts and the log only: no process boundary and no GitHub client', () => {
    const outside = importsOf(FACADE).filter(
      (module) => !module.startsWith(`${CLI_SOURCE}/server/`) && module !== `${CLI_SOURCE}/index.js`,
    );
    expect(outside).toEqual([]);
    const boundaries = importsOf(FACADE).filter((module) =>
      /server\/(runtime\/process|github\/|git\/git)/.test(module),
    );
    expect(boundaries).toEqual([]);
    expect([...source.matchAll(/^import .* from '(node:[a-z_/]+)'/gm)].map(([, name]) => name)).toEqual([]);
  });

  it('runs no command and sends no request', () => {
    const calls = codeLines(FACADE).filter(({ text }) =>
      /\b(shellExec|shellSpawn|runCommand|runCommandSync|spawn|spawnSync|execSync|fetch)\s*\(/.test(text),
    );
    expect(found(calls)).toEqual([]);
    const infrastructure = codeLines(FACADE).filter(({ text }) =>
      /['"`](sudo|kubectl|helm|kubeadm|kind|gh|git|docker|podman|systemctl) /.test(text),
    );
    expect(found(infrastructure)).toEqual([]);
  });

  it('calls no other runner: each runner is one use case', () => {
    const cross = codeLines(FACADE).filter(
      ({ text }) => /RUNNERS\[['"`]/.test(text) || /\bcli\b.*\brun [a-z]/.test(text) || /\.run\.callback\(/.test(text),
    );
    expect(found(cross)).toEqual([]);
  });
});

describe('the direction of the layers', () => {
  it('lets no server module import a module of the CLI layer', () => {
    const edges = filesOf(`${CLI_SOURCE}/server`, '.js').flatMap((file) =>
      importsOf(file)
        .filter((module) => module.startsWith(`${CLI_SOURCE}/cli/`))
        .map((module) => `${file} -> ${module}`),
    );
    expect(edges).toEqual([]);
  });

  it('lets no server module import the façade or the program', () => {
    const edges = filesOf(`${CLI_SOURCE}/server`, '.js').flatMap((file) =>
      importsOf(file)
        .filter((module) => [FACADE, `${CLI_SOURCE}/cli/index.js`].includes(module))
        .map((module) => `${file} -> ${module}`),
    );
    expect(edges).toEqual([]);
  });

  it('keeps the runner contracts with the use cases that read them', () => {
    expect(fs.existsSync(`${CLI_SOURCE}/server/rollout/runner-input.js`)).toBe(true);
    expect(fs.existsSync(`${CLI_SOURCE}/cli/runner-input.js`)).toBe(false);
  });
});

describe('a deployment is data', () => {
  /** The ids a module could branch on: each product of this tree and each scripted deployment. */
  const deployIds = [
    ...new Set([
      ...fs.readdirSync('src/projects').map((name) => `dd-${name}`),
      ...fs.readdirSync('deploy').filter((name) => name.startsWith('dd-')),
      'dd-core',
      'dd-test',
    ]),
  ];
  const named = new RegExp(`\\b(${deployIds.join('|')})\\b`);

  it('names no deployment in an orchestration service or in the façade', () => {
    const files = [...ORCHESTRATION.flatMap((root) => filesOf(root, '.js')), FACADE];
    expect(found(files.flatMap(codeLines).filter(({ text }) => named.test(text)))).toEqual([]);
  });

  it('names no deployment in the shared host scripts', () => {
    const files = [...filesOf('deploy/lib', '.sh'), 'deploy/target.sh'];
    expect(found(files.flatMap(codeLines).filter(({ text }) => named.test(text)))).toEqual([]);
  });

  it('gives no pod count in a host script, a workflow, the façade or an orchestration service', () => {
    const files = [
      ...filesOf('deploy', '.sh'),
      ...filesOf('.github/workflows', '.yml'),
      ...filesOf('bin', '.js'),
      ...ORCHESTRATION.flatMap((root) => filesOf(root, '.js')),
      FACADE,
    ];
    const literal =
      /--replicas[ =]+['"]?\d|['"]--replicas['"],\s*['"]?\d|\breplicas:\s*\d|\breplicas\s*(\?\?|\|\|)\s*\d/;
    expect(found(files.flatMap(codeLines).filter(({ text }) => literal.test(text)))).toEqual([]);
  });
});
