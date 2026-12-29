'use strict';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { satisfiesRange } from '@underpostnet/runtime/provider';

const MODULE = new URL('../src/provider.js', import.meta.url).href;

describe('optional packages', () => {
  let scratch;
  let consumer;
  let globalRoot;
  const write = (file, text) => {
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  };
  /** Installs a package that exports `./host` and a CommonJS main, and depends on a package of its own. */
  const install = (modules, version, label = version) => {
    const directory = nodePath.join(modules, '@demo/builder');
    write(nodePath.join(directory, 'package.json'), {
      name: '@demo/builder',
      version,
      exports: { '.': './main.cjs', './host': './host.js' },
    });
    write(nodePath.join(directory, 'main.cjs'), `exports.label = '${label}';`);
    write(
      nodePath.join(directory, 'host.js'),
      `export { default as inner } from 'inner'; export const label = '${label}';`,
    );
    write(nodePath.join(directory, 'node_modules/inner/package.json'), { name: 'inner', main: './index.js' });
    write(nodePath.join(directory, 'node_modules/inner/index.js'), `module.exports = 'inner of ${label}';`);
  };
  /** Runs one operation of the consumer in a process of its own, as a command does. */
  const operate = (operation) => {
    const { stdout, stderr } = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { providerFactory } from ${JSON.stringify(MODULE)};
         const providers = providerFactory({
           root: ${JSON.stringify(pathToFileURL(`${consumer}/`).href)},
           globalRoot: () => ${JSON.stringify(globalRoot)},
         });
         const feature = 'the demo build';
         const load = () => import(${JSON.stringify(pathToFileURL(nodePath.join(consumer, 'feature.js')).href)});
         try { console.log(JSON.stringify({ value: await (${operation})({ providers, feature, load }) })); }
         catch ({ message, code, expected, capability }) { console.log(JSON.stringify({ message, code, expected, capability })); }`,
      ],
      { encoding: 'utf8', cwd: scratch },
    );
    expect(stderr).toBe('');
    return JSON.parse(stdout);
  };
  const build = `async ({ providers, feature, load }) =>
    (await providers.importProvider({ feature, name: '@demo/builder', load })).default`;

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-provider-')));
    consumer = nodePath.join(scratch, 'project/node_modules/consumer');
    globalRoot = nodePath.join(scratch, 'prefix/lib/node_modules');
    write(nodePath.join(consumer, 'package.json'), {
      name: 'consumer',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { '@demo/builder': '^2.1.0', pack: '^1.0.0', required: '^1.0.0' },
      peerDependenciesMeta: { '@demo/builder': { optional: true }, pack: { optional: true } },
    });
    // The import of the package is static in a module the feature loads, as in the client build of the CLI.
    write(
      nodePath.join(consumer, 'feature.js'),
      `import { inner, label } from '@demo/builder/host'; export default [label, inner];`,
    );
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it('stops a feature with the package to install globally, then runs it with the global package', () => {
    expect(operate(build)).toEqual({
      message:
        '[provider] the demo build needs @demo/builder ^2.1.0 (not installed). ' +
        "Install globally, then run the command again: npm install -g '@demo/builder@^2.1.0'",
      code: 'ERR_UNDERPOST_PROVIDER',
      expected: true,
      capability: {
        feature: 'the demo build',
        packages: [{ name: '@demo/builder', range: '^2.1.0', installed: '' }],
        install: "npm install -g '@demo/builder@^2.1.0'",
      },
    });
    install(globalRoot, '2.3.0', 'global');
    expect(operate(build)).toEqual({ value: ['global', 'inner of global'] });
    const required = `({ providers, feature }) => providers.requireProvider({ feature, name: '@demo/builder' }).label`;
    expect(operate(required)).toEqual({ value: 'global' });
  });

  it('names every missing package of a feature in one command', () => {
    const { message, capability } = operate(
      `({ providers, feature }) => providers.requirePackages({ feature, names: ['@demo/builder', 'pack'] })`,
    );
    expect(message).toContain('needs @demo/builder ^2.1.0 (not installed) and pack ^1.0.0 (not installed).');
    expect(capability.install).toBe("npm install -g '@demo/builder@^2.1.0' 'pack@^1.0.0'");
  });

  it('takes the installed package before the global one', () => {
    install(globalRoot, '2.3.0', 'global');
    install(nodePath.join(scratch, 'project/node_modules'), '2.1.0', 'own');
    expect(operate(build)).toEqual({ value: ['own', 'inner of own'] });
  });

  it('refuses a version out of the range, and takes the global one over it', () => {
    install(globalRoot, '1.9.0');
    expect(operate(build).message).toContain('@demo/builder ^2.1.0 (installed: 1.9.0)');
    install(nodePath.join(scratch, 'project/node_modules'), '1.0.0', 'own');
    install(globalRoot, '2.1.0', 'global');
    expect(operate(build)).toEqual({ value: ['global', 'inner of global'] });
  });

  it('keeps a load error of an installed package as it is', () => {
    install(globalRoot, '2.3.0');
    fs.rmSync(nodePath.join(globalRoot, '@demo/builder/node_modules'), { recursive: true });
    const error = operate(build);
    expect(error.code).toBe('ERR_MODULE_NOT_FOUND');
    expect(error.message).toContain("'inner'");
  });

  it('loads only the optional packages the manifest declares', () => {
    const range = (name) => operate(`({ providers }) => providers.providerRange('${name}')`);
    expect(range('@demo/builder')).toEqual({ value: '^2.1.0' });
    for (const name of ['required', 'other'])
      expect(range(name).message).toBe(`[provider] ${name} is not an optional peer dependency of consumer`);
  });
});

describe('version ranges', () => {
  it('reads an exact, caret, tilde or minimum range, and fails closed on any other', () => {
    for (const [version, range, result] of [
      ['0.1.3', '^0.1.0', true],
      ['0.2.0', '^0.1.0', false],
      ['4.9.0', '^4.5.0', true],
      ['5.0.0', '^4.5.0', false],
      ['0.0.4', '^0.0.3', false],
      ['1.2.9', '~1.2.0', true],
      ['1.3.0', '~1.2.0', false],
      ['9.0.0', '>=1.0.0', true],
      ['1.0.0', '1.0.0', true],
      ['1.0.1', '=1.0.0', false],
      ['1.0.0', '*', false],
      ['1.0.0', 'latest', false],
      ['1.0.0', '1.x', false],
      ['1.0.0', '^1.0.0 || ^2.0.0', false],
      ['', '^1.0.0', false],
    ])
      expect(satisfiesRange(version, range), `${version} for ${range}`).toBe(result);
  });
});
