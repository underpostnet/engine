/**
 * The command line of a standalone Builder: `pwa-builder build`, `static`, `bundle` and `browser`, run in an
 * application root without Underpost. Each command names the capabilities it lacks before it starts.
 * @module @underpostnet/pwa-builder/cli
 * @namespace BuilderCli
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { parseArgs } from 'node:util';
import { assertOperation, installBuilderHost, loadApplicationContract } from './builder-host.js';
import { buildClient } from './client-build.js';
import { docsPlanFactory } from './client-build-docs.js';
import { clientBundleHostFilter, pullClientBundle, pushClientBundle } from './client-bundle.js';
import { writeLocalBundle } from './local-bundle.js';
import { installBrowser } from './playwright.js';
import { projectDirectoryFactory } from './project.js';
import { generateStaticPage, staticOptionsFactory, writeStaticConfigTemplate } from './static.js';

const VERSION = fs.readJsonSync(new URL('../package.json', import.meta.url)).version;

const COMMON = {
  root: { type: 'string', description: 'The application root (default: the working directory).' },
  env: { type: 'string', description: 'development or production (default: production).' },
  help: { type: 'boolean', short: 'h', description: 'Prints the help of the command.' },
};

/** The commands, their positional arguments and their options. */
const COMMANDS = Object.freeze({
  build: {
    summary: 'Builds the clients of a deploy configuration into ./public.',
    positionals: '<deploy-id>',
    options: {
      ...COMMON,
      conf: {
        type: 'string',
        description: 'The configuration directory, from the root (default: engine-private/conf/<deploy-id>).',
      },
      'lite-build': {
        type: 'boolean',
        description: 'Keeps the client tree: copies no public tree and clears nothing.',
      },
      'icons-build': { type: 'boolean', description: 'Builds the icons of each client.' },
      ssr: { type: 'boolean', description: 'Rebuilds the SSR views only.' },
      'build-zip': { type: 'boolean', description: 'Writes a zip of each client tree (needs "archive").' },
      split: { type: 'string', description: 'With --build-zip: the part size in MB.' },
      docs: { type: 'string', description: 'skip (default), auto, build or watch (needs "documentation").' },
      'docs-only': { type: 'boolean', description: 'Builds the documentation only (needs "documentation").' },
    },
  },
  static: {
    summary: 'Generates one static page from an SSR component, with the build manifest of its site.',
    positionals: '',
    options: {
      ...COMMON,
      page: { type: 'string', description: 'The SSR component of the page.' },
      'output-path': { type: 'string', description: 'The HTML file to write.' },
      'build-path': { type: 'string', description: 'The base path the site serves at (default: /).' },
      'site-root': { type: 'string', description: 'The directory of the build manifest (default: the output one).' },
      application: { type: 'string', description: 'The application the manifest names.' },
      title: { type: 'string', description: 'The page title.' },
      description: { type: 'string', description: 'The page description.' },
      'site-name': { type: 'string', description: 'The site name.' },
      'head-components': { type: 'string', description: 'Comma-separated SSR head components.' },
      'body-components': { type: 'string', description: 'Comma-separated SSR body components.' },
      'config-file': { type: 'string', description: 'A JSON file of these options.' },
      'generate-config': { type: 'string', description: 'Writes a configuration template to this path.' },
    },
  },
  bundle: {
    summary:
      'Writes the local bundle of the built clients of a deploy to ./build/bundles; push and pull publish and ' +
      'restore a release bundle (they need a host: archive, tasks, release, transport).',
    positionals: '[push|pull] <deploy-id>',
    options: {
      ...COMMON,
      conf: {
        type: 'string',
        description: 'The configuration directory, from the root (default: engine-private/conf/<deploy-id>).',
      },
      out: { type: 'string', description: 'The bundle directory, from the root (default: build/bundles).' },
      hosts: { type: 'string', description: 'Comma-separated hosts (default: every host).' },
      split: { type: 'string', description: 'push: the part size in MB, or none.' },
      release: { type: 'string', description: 'push: the release id.' },
      image: { type: 'string', description: 'push: the runtime image the release deploys.' },
      reference: { type: 'string', description: 'pull: the exact bundle.' },
    },
  },
  browser: {
    summary: 'Installs the Playwright browser of this host, for the journeys of an application.',
    positionals: 'install',
    options: { help: COMMON.help },
  },
});

const camelCase = (name) => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

/**
 * The help of the program, or of one command.
 * @param {string} [command]
 * @returns {string}
 * @memberof BuilderCli
 */
const builderUsage = (command) => {
  if (!COMMANDS[command])
    return [
      `pwa-builder ${VERSION}`,
      '',
      'Usage: pwa-builder <command> [options]',
      '',
      'Commands:',
      ...Object.entries(COMMANDS).map(([name, { summary }]) => `  ${name.padEnd(8)} ${summary}`),
      '',
      'Options:',
      '  -h, --help     Prints this help; `pwa-builder <command> --help` prints the help of a command.',
      '  -v, --version  Prints the version.',
      '',
    ].join('\n');
  const { summary, positionals, options } = COMMANDS[command];
  return [
    `Usage: pwa-builder ${command} ${positionals} [options]`.replace(/\s+\[/, ' ['),
    '',
    summary,
    '',
    'Options:',
    ...Object.entries(options).map(
      ([name, { short, type, description }]) =>
        `  ${`${short ? `-${short}, ` : ''}--${name}${type === 'string' ? ' <value>' : ''}`.padEnd(26)} ${description}`,
    ),
    '',
  ].join('\n');
};

/**
 * Enters the application root and loads its contract. The build reads every path from the application root.
 * @param {string} [root]
 * @returns {Promise<string>} The resolved root.
 */
const enterApplication = async (root) => {
  const resolved = nodePath.resolve(root ?? '.');
  process.chdir(resolved);
  return loadApplicationContract(resolved);
};

const run = {
  build: async ([deployId], values) => {
    if (!deployId) throw new Error('[pwa-builder] build needs a deploy id');
    const env = values.env ?? 'production';
    process.env.NODE_ENV = env;
    const root = await enterApplication(values.root);
    if (values.conf) installBuilderHost({ project: projectDirectoryFactory({ root, conf: values.conf }) });
    const options = {
      docs: values.docs ?? 'skip',
      docsOnly: values['docs-only'],
      buildZip: values['build-zip'],
      iconsBuild: values['icons-build'],
      liteBuild: values['lite-build'],
      ssr: values.ssr,
    };
    await buildClient({
      deployId,
      buildZip: Boolean(values['build-zip']),
      split: values.split ?? '',
      fullBuild: !values['lite-build'],
      iconsBuild: Boolean(values['icons-build']),
      ssrOnly: Boolean(values.ssr),
      docs: docsPlanFactory(options, env),
    });
  },
  static: async (_, values) => {
    if (values['generate-config']) return writeStaticConfigTemplate(values['generate-config']);
    await enterApplication(values.root);
    const options = staticOptionsFactory(
      Object.fromEntries(Object.entries(values).map(([name, value]) => [camelCase(name), value])),
    );
    if (!options.page) throw new Error('[pwa-builder] static needs --page <ssr-component>');
    if (!(await generateStaticPage(options))) throw new Error('[pwa-builder] static: a component path does not exist');
  },
  bundle: async (positionals, values) => {
    const [action, deployId] = ['push', 'pull'].includes(positionals[0]) ? positionals : ['', positionals[0]];
    if (!deployId) throw new Error('[pwa-builder] bundle needs a deploy id');
    const hosts = clientBundleHostFilter(values.hosts ?? '');
    if (!action) {
      const root = await enterApplication(values.root);
      if (values.conf) installBuilderHost({ project: projectDirectoryFactory({ root, conf: values.conf }) });
      assertOperation('bundle');
      const { directory, manifest } = writeLocalBundle({ deployId, root, hosts, out: values.out });
      console.log(`${directory}: ${manifest.files.length} files, sha256 ${manifest.archive.sha256}`);
      return;
    }
    assertOperation(`bundle-${action}`);
    await enterApplication(values.root);
    const common = { deployId, hosts, dev: values.env === 'development' };
    if (action === 'push')
      return pushClientBundle({ ...common, split: values.split, releaseId: values.release, image: values.image });
    return pullClientBundle({ ...common, reference: values.reference });
  },
  browser: async ([action]) => {
    if (action !== 'install') throw new Error('[pwa-builder] browser takes one action: install');
    console.log(await installBrowser());
  },
};

/**
 * Runs one command line.
 * @param {string[]} argv - The arguments after the program name.
 * @param {{out?: Function, error?: Function}} [io] - Where help and failures go.
 * @returns {Promise<number>} The exit code.
 * @memberof BuilderCli
 */
const runBuilderCli = async (argv, { out = console.log, error = console.error } = {}) => {
  const [command, ...rest] = argv;
  if (command === '-v' || command === '--version') return (out(VERSION), 0);
  if (!command || command === '-h' || command === '--help') return (out(builderUsage()), 0);
  if (!COMMANDS[command]) return (error(`[pwa-builder] unknown command "${command}"\n\n${builderUsage()}`), 2);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: COMMANDS[command].options, allowPositionals: true, strict: true });
  } catch (failure) {
    return (error(`[pwa-builder] ${failure.message}\n\n${builderUsage(command)}`), 2);
  }
  if (parsed.values.help) return (out(builderUsage(command)), 0);
  try {
    await run[command](parsed.positionals, parsed.values);
    return 0;
  } catch (failure) {
    error(failure.message);
    return 1;
  }
};

export { COMMANDS, builderUsage, runBuilderCli };
