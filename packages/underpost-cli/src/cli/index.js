import fs from 'fs-extra';
import nodePath from 'node:path';

import { Command, InvalidArgumentError, Option } from 'commander';
import {
  CONFIG_DIR_ENV_KEY,
  WORKSPACE_ENV_KEY,
  bridgeLegacyContainerState,
  ENVIRONMENTS,
  deployEnvFactory,
  enterWorkspace,
  executionContextFactory,
  loadCliEnv,
} from '../server/runtime/environment.js';
import { routeLogsToStderr } from '@underpostnet/runtime/logging';
import { npmGlobalRoot } from '@underpostnet/runtime/process';
import { isOciRuntime } from '@underpostnet/runtime/status';
import { COMMIT_TYPES } from '../server/release/commit-message.js';
import { registerDomainCommand } from './domains.js';
import { TEST_FOOTPRINTS, TEST_PROJECTS, testDomainNames } from '../server/build/testing.js';
import { EXECUTION_PROFILES, profileFromOptionsFactory, setExecutionProfile } from '../server/build/execution.js';
import { SEVERITIES } from '../server/security/socketsecurity.js';
import { runtimeOf } from './namespace.js';
import { DEPLOY_ID_PATTERN } from '../server/network/router.js';
import { readDescriptor, workloadOf } from '../server/release/deployment-descriptor.js';
import { findReleaseDirectory } from '../server/release/private-release.js';
import { readGroup } from '../server/release/release-group.js';

import Underpost from '../index.js';
import UnderpostPermissions from './permissions.js';
import { SHARE_DEFAULTS, shareDirectory } from '../server/ops/shared-directory.js';
import { DEFAULT_MIN_AGE_HOURS } from '../server/ops/temporary-files.js';
import { importProvider } from '../server/runtime/provider.js';
import { temporaryFiles } from './tmp.js';
import { authorizeProcess } from './auth.js';

/** The value of one option, read before the options are parsed: `--name value` or `--name=value`. */
const earlyOptionValue = (argv, name) => {
  const index = argv.findIndex((argument) => argument === name || argument.startsWith(`${name}=`));
  if (index < 0) return '';
  return argv[index] === name ? `${argv[index + 1] ?? ''}` : argv[index].slice(name.length + 1);
};

// The host configuration loads before the options are parsed, so its root is read first.
const configDir = earlyOptionValue(process.argv, '--config-dir');
if (configDir) process.env[CONFIG_DIR_ENV_KEY] = nodePath.resolve(configDir);
loadCliEnv();
bridgeLegacyContainerState();

const program = new Command();

/** Collects a repeated `key=value` option into one object. */
const keyValueOption = (entry, collected = {}) => {
  const index = entry.indexOf('=');
  if (index < 1) throw new InvalidArgumentError(`${entry} is not key=value`);
  return { ...collected, [entry.slice(0, index)]: entry.slice(index + 1) };
};

/** The arguments and options of a client build, for `client` and `pwa build`. */
const clientBuildCommand = (command) =>
  command
    .argument('[deploy-id]', 'The deployment ID to build.', 'dd-default')
    .argument('[sub-conf]', 'The sub-configuration for the build.', '')
    .argument('[host]', 'Comma-separated hosts to filter the build.', '')
    .argument('[path]', 'Comma-separated paths to filter the build.', '')
    .option('--sync-env-port', 'Sync environment port assignments across all deploy IDs')
    .option('--single-replica', 'Build single replica folders instead of full client')
    .option('--build-zip', 'Create zip files of the builds')
    .option('--split <mb>', 'Split generated zip files into parts of the specified size in MB')
    .option('--unzip <build-prefix>', 'Extract a built client zip or split zip parts using the given build prefix')
    .option(
      '--merge-zip <build-prefix>',
      'Merge split ZIP parts back into a single ZIP file for the given build prefix',
    )
    .option('--lite-build', 'Skip full build (default is full build)')
    .option('--icons-build', 'Build icons')
    .option('--ssr', 'Rebuild only SSR views defined in conf.ssr.json, leaving client assets untouched')
    .option(
      '--env <env>',
      'Target environment for the build (e.g. "production", "development"). Falls back to --dev, then NODE_ENV.',
    )
    .option('--dev', 'Sets the development cli context (shorthand for --env development).')
    .option(
      '--docs <mode>',
      'TypeDoc site policy: auto (build in a full production build, keep the published site otherwise), skip, build, or watch (development preview of one client).',
      'auto',
    )
    .option('--docs-only', 'Builds the documentation of the selected clients without their client assets.')
    .option(
      '--docs-profile <profile>',
      'Resource profile of the TypeDoc task: heavy (a shared host) or container (alone in a build container).',
      'heavy',
    )
    .option('--build-id <build-id>', 'Names the build in its logs and TypeDoc events (push-bundle sets it).')
    .action(Underpost.client.callback);

/** The options of a static page generation, for `static` and `pwa static`. */
const staticPageCommand = (command) =>
  command
    .option('--page <ssr-component-path>', 'Build custom static pages.')
    .option('--title <title>', 'Sets a custom title for the static page (deprecated: use --config-file).')
    .option('--output-path <output-path>', 'Sets the output path for the generated static page.')

    // Metadata options
    .option('--description <description>', 'Page description for SEO.')
    .option('--keywords <keywords>', 'Comma-separated keywords for SEO.')
    .option('--author <author>', 'Page author.')
    .option('--theme-color <color>', 'Theme color for mobile browsers.')
    .option('--canonical-url <url>', 'Canonical URL for SEO.')
    .option('--thumbnail <url>', 'Open Graph thumbnail image URL.')
    .option('--locale <locale>', 'Page locale (default: en-US).')
    .option('--site-name <name>', 'Site name for Open Graph.')

    .option('--head-scripts <paths>', 'Comma-separated paths to scripts for head section.')
    .option('--body-scripts <paths>', 'Comma-separated paths to scripts for body section.')
    .option('--styles <paths>', 'Comma-separated paths to stylesheets.')

    .option('--favicon <path>', 'Favicon path.')
    .option('--apple-touch-icon <path>', 'Apple touch icon path.')
    .option('--manifest <path>', 'Web manifest path.')

    .option('--head-components <paths>', 'Comma-separated SSR head component paths.')
    .option('--body-components <paths>', 'Comma-separated SSR body component paths.')

    .option('--build-path <build-path>', 'Sets a custom build path for static documents or assets.')
    .option(
      '--site-root <dir>',
      'Sets the directory the site serves at the build path, where the build writes the underpost.manifest the page links (default: the output directory).',
    )
    .option(
      '--application <name>',
      'Sets the application the build manifest names (default: the page component name). Pages of one site share it.',
    )
    .option('--env <env>', 'Sets the environment for the static build (e.g., "development", "production").')
    .option('--minify', 'Minify HTML output (default: true for production).')
    .option('--no-minify', 'Disable HTML minification.')

    .option('--config-file <path>', 'Path to JSON configuration file.')
    .option('--generate-config [path]', 'Generate a template configuration file.')

    .option('--lang <lang>', 'HTML lang attribute (default: en).')
    .option('--dir <dir>', 'HTML dir attribute (default: ltr).')
    .option('--dev', 'Sets the development cli context')

    .option('--run-sv [port]', 'Serves the output directory to preview the static build (default port: 5000).')

    .action(Underpost.static.callback);

/** The commands whose `--dev` uses the development sandbox: they reach its cluster and data services. */
const SANDBOX_COMMANDS = new Set(['db', 'metadata']);

/** The commands that act on the caller's directory, by command path: they never enter the workspace. */
const CALLER_COMMANDS = new Set([
  'new',
  'clone',
  'fetch',
  'pull',
  'push',
  'sync',
  'discard',
  'init',
  'status',
  'cmt',
  'merge-dependabot',
  'github dispatch',
  'github repo',
  'github repos observed',
  'github repos validate',
  'github repos reconcile',
  'github repos plan',
  'github pr-check',
  'root',
]);

/** The commands that reach no cluster: they resolve no cluster target, so an application workspace runs them. */
const UNTARGETED_COMMANDS = new Set(['new', 'install', 'contract', 'contract run', 'tmp']);

/** The command path of a command: its names below the program, joined by spaces. */
const commandPathOf = (command) => {
  const names = [];
  for (let entry = command; entry && entry !== program; entry = entry.parent) names.unshift(entry.name());
  return names.join(' ');
};

/** The help of `--dev` on those commands. */
const SANDBOX_DEV_HELP =
  'Uses the development sandbox of this host (underpost sandbox up): its cluster, its MongoDB through the sandbox ' +
  'forward, and the development env. Refused when no sandbox runs.';

program.name('underpost').description(`underpost ci/cd cli ${Underpost.version}`).version(Underpost.version);

// The execution profile decides which classes of side effect this run may cause;
// `packages/underpost-cli/src/server/runtime/process.js` enforces it under every call site. It grants no permission:
// `auth` decides who may run the command.
program.option(
  '--execution-profile <profile>',
  `Execution profile: the side-effect classes this run may cause, never a permission. One of: ` +
    `${Object.keys(EXECUTION_PROFILES).join(', ')}.\n` +
    Object.values(EXECUTION_PROFILES)
      .map((profile) => `  ${profile.name.padEnd(16)} ${profile.description}`)
      .join('\n'),
);

// The host configuration of every command, and of every command it starts.
program.option(
  '--config-dir <path>',
  `The host configuration root: the directory of the host configuration store (.env). Default: ` +
    `${CONFIG_DIR_ENV_KEY}, else the global installation of underpost, else the user configuration root.`,
);

// The workspace of every project command: one resolution before its action runs.
program.option(
  '--project-dir <path>',
  'The workspace root of this command. Default: UNDERPOST_PROJECT_DIR of the shell, then the nearest workspace at ' +
    `or above the working directory, then ${WORKSPACE_ENV_KEY} of the host configuration (underpost host set). ` +
    'A project command runs from the workspace root, so its relative paths resolve from there. The repository ' +
    `commands (${[...CALLER_COMMANDS].join(', ')}) act on the working directory.`,
);

// The cluster target of every command: one resolution (Underpost.namespace.target) for each command
// that reaches Kubernetes.
program
  .option(
    '--context <context>',
    'The kubeconfig context this command and each command it starts reach, instead of environments.<env>.context ' +
      'of conf.cluster.json. No kubeconfig changes.',
  )
  .option(
    '--current-context',
    'Reach the current kubeconfig context when conf.cluster.json names no context for the environment. The first ' +
      'change verifies the cluster against environments.<env>.cluster and prints it.',
  );

// Resolved before any action runs: the workspace a project command runs from, the execution profile
// (the root flag, the subcommand's own options, or a legacy bypass flag) and the cluster target of the environment of the command (its
// `[env]` argument, then its options). Both live in the environment, which carries them into nested
// `underpost` invocations. `image` loads one archive into each node runtime it names: its runtime flags
// select no cluster.
/** Set while {@link resolveInvocation} parses: the hook records the invocation and runs nothing. */
let resolving = null;
const RESOLVED = Symbol('resolved');

/** With `--all`, the one argument of a `[deploy-list] [env]` command is the environment. */
const moveEnvironmentArgument = (command) => {
  const { args, registeredArguments } = command;
  if (!command.opts().all || args.length !== 1 || registeredArguments[1]?.name() !== 'env') return;
  if (!ENVIRONMENTS.includes(args[0]))
    command.error(`--all selects every deployment: its argument is one of ${ENVIRONMENTS.join(', ')}, not ${args[0]}`);
  command.processedArgs = ['', args[0]];
};

/** What a lifecycle id deploys, by its prefix: a deployment, a release or a release group. */
const LIFECYCLE_DEPLOY_IDS = Object.freeze({
  'dep-': (id) => workloadOf(readDescriptor(id)),
  'rel-': (id) => nodePath.basename(nodePath.dirname(findReleaseDirectory(id))),
  'grp-': (id) => readGroup(id).deployId,
});

/** The deployment of a lifecycle id; none for an id that this host does not hold, which its command reports. */
const lifecycleDeployIdOf = (word) => {
  try {
    return LIFECYCLE_DEPLOY_IDS[word.slice(0, 4)]?.(word) ?? [];
  } catch {
    return [];
  }
};

/**
 * The deployments a command names: in its arguments, in `--deploy-id` or `--deploy-list`, in the pairs of `--args`, or
 * through a lifecycle id.
 */
const deployIdsOf = (command) => {
  const { deployId, deployList, deployment, args } = command.opts();
  const words = [...command.processedArgs, deployId, deployList, deployment, args]
    .flat()
    .flatMap((value) => (typeof value === 'string' ? value.split(',') : []))
    .map((word) => word.split('=').at(-1).trim());
  return [...new Set([...words.filter((word) => DEPLOY_ID_PATTERN.test(word)), ...words.flatMap(lifecycleDeployIdOf)])];
};

program.hook('preAction', (command, actionCommand) => {
  moveEnvironmentArgument(actionCommand);
  if (resolving) {
    resolving.invocation = {
      path: commandPathOf(actionCommand),
      args: actionCommand.processedArgs,
      options: actionCommand.opts(),
    };
    throw RESOLVED;
  }
  const options = actionCommand.optsWithGlobals();
  // A document, a value or a list on stdout is for another program: every log line goes to stderr.
  if (options.json || options.field || options.ls || options.list || options.storageInspect) routeLogsToStderr();
  const profile = profileFromOptionsFactory(options);
  if (profile) setExecutionProfile(profile);
  const path = commandPathOf(actionCommand);
  const envArgument = actionCommand.registeredArguments.findIndex((argument) => argument.name() === 'env');
  let entry = actionCommand;
  while (entry.parent && entry.parent !== program) entry = entry.parent;
  try {
    if (!CALLER_COMMANDS.has(path) && !UNTARGETED_COMMANDS.has(path))
      enterWorkspace(executionContextFactory({ projectDir: options.projectDir }));
    // The authorization of the selected action, before any side effect: its context gates the protected use cases.
    authorizeProcess({ path, args: actionCommand.processedArgs, options: actionCommand.opts() });
    if (UNTARGETED_COMMANDS.has(path)) return;
    // `--dev` of a command that reaches the data plane uses the development sandbox of this host.
    if (options.dev && SANDBOX_COMMANDS.has(entry.name()) && !options.context && !isOciRuntime())
      options.context = Underpost.sandbox.live().descriptor.kubeContext;
    Underpost.namespace.pin({
      environment: envArgument < 0 ? '' : actionCommand.processedArgs[envArgument],
      options,
      runtime: actionCommand.name() === 'image' ? '' : runtimeOf(options),
      deployIds: deployIdsOf(actionCommand),
    });
  } catch (error) {
    console.error(error.message);
    process.exit(error.expected ? 3 : 1);
  }
});

const newCommand = program
  .command('new')
  .argument('[app-name]', 'The name of the new project.')
  .option('--deploy-id <deploy-id>', 'Create deploy ID conf env files')
  .option('--sub-conf <sub-conf>', 'Create sub conf env files')
  .option(
    '--cluster',
    'Initialize the base cluster deploy folder engine-private/deploy from ./underpost.cluster.config.js: the ' +
      'WireGuard, event and cron conf files and a conf.cluster.json on one of its profiles. Existing files are kept.',
  )
  .option(
    '--placement <profile>',
    'With --cluster: the built-in profile conf.cluster.json selects. recommended (default): one namespace per ' +
      'responsibility for a new cluster; legacy: every resource where it has always run, to adopt an existing cluster.',
    'recommended',
  )
  .option('--build-repos', 'Create deploy ID repositories')
  .option('--build', 'Build the deployment to pwa-microservices-template (requires --deploy-id)')
  .option('--clean-template', 'Clean the build directory (pwa-microservices-template)')
  .option('--sync-conf', 'Sync configuration to private repositories (requires --deploy-id)')
  .option(
    '--purge',
    'Remove the deploy ID from dd.routes, with its conf, its workflows and its repositories beside the engine ' +
      '(requires --deploy-id). Stop its workloads first: it reads no cluster.',
  )
  .option('--dev', 'Sets the development cli context')
  .option(
    '--default-conf',
    'Write the conf manifest of --deploy-id (underpost.config.<deploy-id>.js) or of --conf-workflow-id (underpost.config.js).',
  )
  .option('--conf-workflow-id <workflow-id>', 'Set custom configuration workflow ID for conf generation')
  .option(
    '--template <archive>',
    'With [app-name]: the application template archive, a path or a URL; the project goes into an empty directory.',
  )
  .option(
    '--template-digest <digest>',
    'With --template: the pinned sha256:<hex> of the archive; the manifest beside a local archive by default.',
  )
  .description('Initializes a new Underpost project, service, or configuration.')
  .action(Underpost.repo.new);

// A subcommand option the parent also declares is parsed by the parent; optsWithGlobals merges both.
newCommand
  .command('api')
  .argument('<api-id>', 'Id of the new API: src/api/<api-id> and src/client/services/<api-id>.')
  .option('--from <api-id>', 'Template API the sources are generated from (default: default).')
  .option('--deploy-id <deploy-id>', 'Registers the API in this deployment, as `underpost site add-api` does.')
  .option('--client <client-id>', 'With --deploy-id: adds the API to the services of this client.')
  .option('--host <host>', 'With --deploy-id: registers the API only on the routes of this hostname.')
  .option('--dry-run', 'With --deploy-id: prints the registration plan without writing it.')
  .description('Generates a new API from a template API, and registers it in a deployment when one is named.')
  .action((apiId, options, command) => Underpost.repo.newApi(apiId, command.optsWithGlobals()));

newCommand
  .command('ws')
  .argument('<ws-id>', 'Id of the new WebSocket server: src/ws/<ws-id>.')
  .option('--from <ws-id>', 'Template WebSocket server the sources are generated from (default: default).')
  .option('--deploy-id <deploy-id>', 'Binds the server to routes of this deployment.')
  .option('--host <host>', 'With --deploy-id: hostname of the routes.')
  .option('--paths <paths>', 'With --deploy-id: comma-separated route paths (default: /).')
  .option('--dry-run', 'With --deploy-id: prints the binding plan without writing it.')
  .description(
    'Generates a new WebSocket server from a template server, and binds it to routes when a deployment is named.',
  )
  .action((wsId, options, command) => Underpost.repo.newWs(wsId, command.optsWithGlobals()));

const siteCommand = program
  .command('site')
  .description(
    'Provisions sites in the configuration of a deployment: clients, host/path routes, and the existing APIs and ' +
      'components they use. Each operation prints its change plan and applies it as one change set.',
  );

siteCommand
  .command('create')
  .argument('<host>', 'Site hostname. The site serves www.<host> and redirects <host> to it.')
  .requiredOption('--client <client-id>', 'Id of the new client.')
  .requiredOption('--deploy-id <deploy-id>', 'Deployment the site is created in.')
  .option('--path <path>', 'Route path of both hostnames.', '/')
  .option('--from <client-id>', 'Source client the new client is cloned from.', 'default')
  .option('--from-deploy-id <deploy-id>', 'Deployment of the source client (default: the default template).')
  .option('--replace', 'Replaces different entries at the two site routes.')
  .option('--dry-run', 'Prints the change plan without writing it.')
  .description('Creates a site: a cloned client, its primary route and its redirect route.')
  .action((host, options) => Underpost.site.create(host, options));

siteCommand
  .command('clone-client')
  .argument('<from-client-id>', 'Source client.')
  .argument('<to-client-id>', 'New client.')
  .requiredOption('--deploy-id <deploy-id>', 'Deployment the clone is created in.')
  .option('--from-deploy-id <deploy-id>', 'Deployment of the source client (default: --deploy-id).')
  .option('--replace', 'Replaces different entries at the clone routes.')
  .option('--dry-run', 'Prints the change plan without writing it.')
  .description(
    'Clones a client under a new id: its conf.client.json and conf.ssr.json entries, components, services, SSR ' +
      'components, index module and public assets, and a route next to each route that serves the source client.',
  )
  .action((fromClientId, toClientId, options) => Underpost.site.cloneClient(fromClientId, toClientId, options));

siteCommand
  .command('clone-route')
  .argument('<from-route>', 'Source route, <host>[/path].')
  .argument('<to-route>', 'Target route, <host>[/path].')
  .requiredOption('--deploy-id <deploy-id>', 'Deployment the route is created in.')
  .option('--from-deploy-id <deploy-id>', 'Deployment of the source route (default: --deploy-id).')
  .option('--client <client-id>', 'Client the route serves instead of the source client.')
  .option('--replace', 'Replaces a different entry at the target route.')
  .option('--dry-run', 'Prints the change plan without writing it.')
  .description(
    'Clones a route and its development variants; the database name of a client route reads DB_NAME_<CLIENT>.',
  )
  .action((fromRoute, toRoute, options) => Underpost.site.cloneRoute(fromRoute, toRoute, options));

siteCommand
  .command('add-api')
  .argument('<api-id>', 'Existing API (src/api/<api-id>).')
  .requiredOption('--deploy-id <deploy-id>', 'Deployment.')
  .option('--client <client-id>', 'Adds the API to the services of this client.')
  .option('--host <host>', 'Registers the API only on the routes of this hostname.')
  .option('--dry-run', 'Prints the change plan without writing it.')
  .description(
    'Registers an existing API on every route that serves APIs (a non-empty apis list), in the development ' +
      'variants and replicas of the deployment.',
  )
  .action((apiId, options) => Underpost.site.addApi(apiId, options));

siteCommand
  .command('add-component')
  .argument('<component-id>', 'Component module name (src/client/components/<submodule>/<component-id>.js).')
  .option('--deploy-id <deploy-id>', 'Deployment.')
  .option('--all', 'Every deployment of dd.routes, instead of --deploy-id.')
  .option('--client <client-id>', 'Limits the clients to one.')
  .option('--submodule <submodule-id>', 'Limits the component lists to one submodule.')
  .option('--dry-run', 'Prints the change plan without writing it.')
  .description('Registers a client component in the component lists of the deployment and its replicas.')
  .action((componentId, options) => Underpost.site.addComponent(componentId, options));

const clientCommand = clientBuildCommand(program.command('client')).description(
  'Builds client assets, single replicas, and/or syncs environment ports.',
);

clientCommand
  .command('sync-data-deploy')
  .description(
    'Rebuilds the single-replica folders of every deployment, then syncs the environment ports of all deployments. ' +
      'It exits non-zero when a step fails.',
  )
  .action(async () => {
    await Underpost.client.syncDataDeploy();
  });

program
  .command('start')
  .argument('<deploy-id>', 'The unique identifier for the deployment configuration.')
  .argument('[env]', 'Optional: The environment to start (e.g., "development", "production").', 'development')
  .option('--run', 'Starts application servers and monitors their health.')
  .option('--build', 'Triggers the client-side application build process.')
  .option('--underpost-quickly-install', 'Uses Underpost Quickly Install for dependency installation.')
  .option('--skip-pull-repo-base', 'Skips cloning the engine source repository, uses current workspace code directly.')
  .option(
    '--skip-pull-private-repo',
    'Skips cloning the private configuration repository, uses the engine-private already in the workspace.',
  )
  .option('--skip-full-build', 'Skips the full client bundle build during deployment.')
  .option(
    '--pull-bundle',
    'Restores the client bundle the deployment conf names instead of building the client (pwa bundle pull).',
  )
  .addOption(
    new Option(
      '--channel <channel>',
      'During --build, the source channel the engine source is cloned from: public (engine-<id>) or private (engine-<id>-private).',
    )
      .choices(['public', 'private'])
      .default('public'),
  )
  .action(Underpost.start.callback)
  .description('Initiates application servers, build pipelines, or other defined services based on the deployment ID.');

program
  .command('clone')
  .argument('<repository>', 'The repository: "owner/repo" (GitHub over HTTPS), a clone URL or a path.')
  .argument('[destination]', 'The checkout directory; the repository name (<name>.git with --bare) by default.')
  .option('--branch <branch>', 'Checks out this branch instead of the default one.')
  .option('--depth <depth>', 'Clones a shallow history of this many commits.')
  .option('--sparse <directories>', 'Checks out only these comma-separated directories.')
  .option('--bare', 'Clones the git directory only.')
  .option(
    '--replace',
    'Replaces an existing destination: the clone lands beside it and takes its place once it succeeded.',
  )
  .description('Clones a repository into a directory that does not exist or is empty.')
  .action(Underpost.repo.clone);

program
  .command('fetch')
  .argument('[path]', 'The repository directory.', '.')
  .option('--remote <remote>', 'The remote to fetch.', 'origin')
  .option('--branch <branch>', 'Fetches only this branch.')
  .option('--prune', 'Drops the tracking refs of the branches the remote no longer has.')
  .description('Updates the remote-tracking refs of a repository; the working tree and the branches stay.')
  .action(Underpost.repo.fetch);

program
  .command('pull')
  .argument('[path]', 'The repository directory.', '.')
  .argument('[repository]', 'Pulls from this repository ("owner/repo" or a URL) instead of the tracked remote.')
  .option('--remote <remote>', 'Pulls from this remote instead of the tracked one.')
  .option('--branch <branch>', 'The remote branch; the tracked branch, else the current branch name, by default.')
  .description(
    'Fast-forwards the current branch to a remote branch. Never merges, rebases or replaces: a diverged history fails and nothing changes.',
  )
  .action(Underpost.repo.pull);

program
  .command('push')
  .argument('[path]', 'The repository directory.', '.')
  .argument('[repository]', 'Pushes to this repository ("owner/repo" or a URL) instead of the tracked remote.')
  .option('--remote <remote>', 'Pushes to this remote instead of the tracked one.')
  .option('--branch <branch>', 'The remote branch; the current branch name by default.')
  .option(
    '--force-with-lease',
    'Replaces the remote branch only while it holds what its remote-tracking ref last saw (a configured remote).',
  )
  .option('-f, --force', 'Replaces the remote branch whatever it holds, rewriting its history.')
  .option('--delete <branch>', 'Deletes this branch of the remote, with its remote-tracking ref, instead of pushing.')
  .description('Publishes HEAD to a branch of a remote and logs the published commit.')
  .action(Underpost.repo.push);

program
  .command('sync')
  .argument('<path>', 'The managed checkout; cloned when it holds none.')
  .argument('<repository>', 'The repository: "owner/repo" or a URL.')
  .option('--branch <branch>', 'The branch to land on; the default branch of the repository by default.')
  .option('--dry-run', 'Reports what the replacement would discard and changes nothing.')
  .description(
    'Replaces a managed checkout with the tip of a repository branch: origin is repointed, local commits of the branch, tracked changes and untracked files are discarded, ignored files stay. For deploy checkouts, never for working repositories.',
  )
  .action(Underpost.repo.sync);

program
  .command('discard')
  .argument('<paths...>', 'Repository roots, or directories inside one: only changes under them are discarded.')
  .option('--force', 'Discards the listed changes; without it nothing changes.')
  .option('--ignored', 'Discards ignored files too.')
  .option('--root', 'Refuses a path that is not the root of its repository.')
  .description(
    'Lists the staged, unstaged and untracked changes under each path, with its repository root, and with --force discards them.',
  )
  .action(Underpost.repo.discard);

program
  .command('init')
  .argument('[path]', 'The repository directory, created when missing.', '.')
  .option('--origin <repository>', 'Points origin at this repository ("owner/repo" or a URL).')
  .description(
    'Initializes a repository, or keeps the one there, with the commit identity of GITHUB_USERNAME and GITHUB_EMAIL.',
  )
  .action(Underpost.repo.init);

program
  .command('status')
  .argument('[path]', 'The repository directory.', '.')
  .option('-b, --branch', 'The current branch.')
  .option('--reflog [branch]', 'The reflog of a branch, the current one by default.')
  .option('--contains <commit>', 'The branches that contain a commit.')
  .option('--log [count]', 'The latest commits with their files, and the command that shows their diffs.')
  .option('--unpushed', 'With --log: the commits of HEAD no branch of origin holds, after fetching origin.')
  .option('--diff', 'The word-diff command of the working tree changes.')
  .option('--staged', 'With --diff: of the staged changes.')
  .option('--range <from[,to]>', 'With --diff: between two commits, HEAD by default.')
  .option('--extension <extension>', 'With --diff --range: only files with this extension.')
  .option('--message [nth]', 'The message of the nth latest commit, the last by default.')
  .option('--remote-url', 'The URL of origin, without credentials.')
  .option('--changes', 'Prints "1" when the working tree has staged, unstaged or untracked changes, nothing otherwise.')
  .option('--reachable <repository>', 'Whether a remote repository answers: true or false.')
  .option('--copy', 'Copies the answer to the clipboard instead of printing it.')
  .description('Reads the state of a repository; nothing changes. One query per call; the short status without one.')
  .action(Underpost.repo.status);

program
  .command('cmt')
  .argument('[path]', 'The repository directory.', '.')
  .argument(
    '[type]',
    `The commit type: ${Object.keys(COMMIT_TYPES).join(', ')}, or a custom one with a message.`,
    'feat',
  )
  .argument('[scope]', 'The scope of the commit.')
  .argument('[message]', 'The commit description; the default one of the type otherwise.')
  .option('--empty', 'Commits with nothing staged.')
  .option('--amend', 'Amends the last commit with the staged changes, keeping its message.')
  .option('--copy', 'Copies the message to the clipboard instead of committing.')
  .option(
    '--issue <reference>',
    'Adds the footer Refs: owner/repo#123 of the Issue the commit belongs to; 123 takes the GitHub origin.',
  )
  .option('--types', 'Lists the commit types.')
  .option(
    '--undo [count]',
    'Undoes the last commits, 1 by default, keeping their changes staged; --copy copies the last message.',
  )
  .description('Commits the staged changes with a Conventional Commit message: type(scope): description.')
  .action(Underpost.repo.commit);

program
  .command('merge-dependabot')
  .argument('[path]', 'The repository, or a directory inside it.', '.')
  .option('--base <branch>', 'The branch to merge into; the default branch of origin by default.')
  .description(
    'Fetches origin and merges each origin/dependabot/* branch into the base branch, one at a time, and prints ok or failed for each. Local changes are stashed and come back, with the branch you were on; nothing is pushed.',
  )
  .action(Underpost.repo.mergeDependabot);

const github = program
  .command('github')
  .description('GitHub automation: workflows, repository metadata and pull request checks.');

github
  .command('dispatch')
  .argument('<repository>', 'The repository: "owner/repo" or a GitHub URL.')
  .argument('<workflow>', 'The workflow file name or id.')
  .option('--ref <ref>', 'The ref the workflow runs on; the default branch by default.')
  .option('--input <key=value>', 'A workflow input; repeat for each.', (entry, inputs = []) => [...inputs, entry])
  .description(
    'Dispatches a workflow_dispatch workflow and prints the run GitHub created. Accepted is not completed: follow the run.',
  )
  .action(Underpost.github.dispatch);

github
  .command('repo')
  .argument(
    '[repository]',
    'The repository: "owner/repo" or a GitHub URL; the origin of the working directory by default.',
  )
  .description('Prints the metadata of a repository: default branch, visibility and the permissions of the credential.')
  .action(Underpost.github.repo);

const repos = github
  .command('repos')
  .description(
    'The repositories of the ecosystem: the observed state of an owner, and the desired catalog with its validation, reconciliation and public creation plan. Every command reads only.',
  );

repos
  .command('observed')
  .argument('<owner>', 'A user or organization login.')
  .option('--json', 'Prints the listing as one JSON document.')
  .option(
    '--credential <purpose>',
    'Reads with the credential file of this purpose instead of GITHUB_TOKEN: source-write on the root workstation, ' +
      'release-read on the control host. A fine-grained token lists only the repositories it holds.',
  )
  .description(
    'Lists every repository of an owner that the credential can read: visibility, archived state and default branch. Private repositories appear only to the user or to an organization member; the last line says whether the listing is complete.',
  )
  .action(Underpost.github.reposObserved);

const collect = (value, values = []) => [...values, value];

repos
  .command('validate')
  .requiredOption('--catalog <file>', 'The desired repository catalog (JSON).')
  .option('--json', 'Prints the problems as one JSON document.')
  .description(
    'Checks the desired catalog: its fields, each name against the naming resolver, and the creation, publication and mirror policies. Exits non-zero on a problem.',
  )
  .action(Underpost.github.reposValidate);

repos
  .command('reconcile')
  .requiredOption('--catalog <file>', 'The desired repository catalog (JSON).')
  .option(
    '--observed <file>',
    'An observed listing (repos observed --json) instead of a live one; repeat for each owner.',
    collect,
  )
  .option('--settings', 'Also reads the secret names of each mirror, the required environments and the mirror heads.')
  .option('--json', 'Prints the report as one JSON document.')
  .description(
    'Compares the desired catalog with the observed repositories of its owners and with the repository references of the working directory: missing, unexpected, visibility, renames, mirrors, unconsumed sources, workflow guards, the private repository list and the public creation plan. Exits non-zero on a problem.',
  )
  .action(Underpost.github.reposReconcile);

repos
  .command('plan')
  .option('--create-public', 'Plans the public repositories the catalog allowlists and GitHub lacks.')
  .requiredOption('--catalog <file>', 'The desired repository catalog (JSON).')
  .option('--observed <file>', 'An observed listing instead of a live one; repeat for each owner.', collect)
  .option('--json', 'Prints the plan as one JSON document.')
  .description('Prints a repository plan. A plan only: it creates nothing, and a private repository is never in it.')
  .action(Underpost.github.reposPlan);

github
  .command('pr-check')
  .requiredOption(
    '--branch <branch>',
    'The head branch: a type (feat, chg, fix, chore or exp), a slash and a lowercase kebab-case slug.',
  )
  .requiredOption('--title <title>', 'The title: a Conventional Commit subject, type(scope): description.')
  .option('--body <body>', 'The body: it names the Issue with Closes owner/repo#123, or Refs for one step.', '')
  .description(
    'Checks a pull request against the development lifecycle: branch, title and Issue keyword. Exits 1 when one fails.',
  )
  .action(Underpost.github.prCheck);

staticPageCommand(program.command('static')).description(
  'Manages static build of page, bundles, and documentation with comprehensive customization options.',
);

/** The actions of `pwa bundle`. */
const BUNDLE_ACTIONS = Object.freeze(['local', 'push', 'pull', 'verify', 'prune']);

const pwa = program
  .command('pwa')
  .description(
    'The PWA Builder (@underpostnet/pwa-builder) with the capabilities of the CLI: build, static and bundle. ' +
      'The standalone `pwa-builder` binary runs the same Builder without the CLI.',
  );
clientBuildCommand(pwa.command('build')).description(
  'Prepares a deployment and builds its clients with the Builder, as `client` does.',
);
staticPageCommand(pwa.command('static')).description('Generates one static page and the build manifest of its site.');
pwa
  .command('bundle')
  .argument('<action>', `One of ${BUNDLE_ACTIONS.join(', ')}.`)
  .argument('[hosts]', 'Comma-separated hosts; every host of the deployment by default.', '')
  .option('--deploy-id <deploy-id>', 'The deployment.', 'dd-default')
  .option('--split <mb>', 'push: the part size in MB, or none.')
  .option('--release <release-id>', 'push: the deploy release; v<version>-<engine commit> by default.')
  .option('--image <image>', 'push: the runtime image the release deploys.')
  .option(
    '--bundle <reference>',
    'pull and verify: the exact bundle; the one the deployment conf names by default. prune: the comma-separated ' +
      'bundles to keep.',
  )
  .option('--out <dir>', 'local: the bundle directory, from the working directory; build/bundles by default.')
  .option('--dev', 'Uses the development environment.')
  .description(
    'Writes the local bundle of the built clients of a deployment, or builds and pushes, pulls, verifies or prunes ' +
      'its release bundles.',
  )
  .action(async (action, hosts, options) => {
    if (!BUNDLE_ACTIONS.includes(action))
      throw new Error(`pwa bundle: unknown action "${action}", one of ${BUNDLE_ACTIONS.join(', ')}`);
    const bundle = await importProvider({
      feature: 'the client bundle',
      name: '@underpostnet/pwa-builder',
      load: () => import('../server/build/pwa-builder.js'),
    });
    const { deployId } = options;
    const dev = options.dev === true;
    if (action === 'local')
      return bundle.writeLocalBundle({
        deployId,
        root: process.cwd(),
        hosts: bundle.clientBundleHostFilter(hosts),
        out: options.out,
      });
    if (action === 'push')
      return bundle.pushClientBundle({
        deployId,
        hosts: bundle.clientBundleHostFilter(hosts),
        split: options.split,
        dev,
        releaseId: options.release,
        image: options.image,
      });
    if (action === 'pull')
      return bundle.pullClientBundle({
        deployId,
        hosts: bundle.clientBundleHostFilter(hosts),
        dev,
        reference: options.bundle,
      });
    if (action === 'verify') return bundle.verifyServedClientBundle({ deployId, reference: options.bundle, dev });
    return bundle.pruneClientBundles({ deployId, protect: `${options.bundle ?? ''}`.split(',').filter(Boolean), dev });
  });

const permissionsCommand = program
  .command('permissions')
  .description(
    'Audits and repairs the permissions of the private trees of a workspace: engine-private, .underpost and the ' +
      '.env files of its root. A file is classified by its content; a repair only removes permissions.',
  );

for (const [name, description] of [
  ['audit', 'Reports each entry whose mode or ACL allows more than its class needs. Reads only; exits 3 on a finding.'],
  [
    'repair',
    'Prints the repair plan. With --apply: one transaction under the state root (lock, backup, record, ' +
      'checkpoints), removes the permissions the plan names, audits again and prints the rollback command.',
  ],
]) {
  const operation = permissionsCommand
    .command(name)
    .argument('[paths...]', 'Files or directories; the private trees of the workspace by default.')
    .option('--json', 'Prints JSON.')
    .option(
      '--shared <paths>',
      'Comma-separated directories approved as group collaboration roots: they keep group write, the ' +
        'set-group-ID bit and default ACL entries. A secret in them stays owner-only. Default: none.',
    );
  if (name === 'repair') operation.option('--apply', 'Applies the plan after the backup. Changes host files.');
  operation.description(description).action((paths, options) => UnderpostPermissions.API[name](paths, options));
}
permissionsCommand
  .command('share')
  .argument('<dir>', 'The directory to share.')
  .option('--user <user>', `The user that joins the group, or that --add-user adds; ${SHARE_DEFAULTS.user} by default.`)
  .option('--group <group>', `The group that shares the directory; ${SHARE_DEFAULTS.group} by default.`)
  .option('--add-user', 'Gives the user access to an existing share; changes no owner and no group.')
  .option('--dry-run', 'Prints the commands and changes nothing.')
  .description('Shares a directory with a group of host users: group, owner and default ACL. Changes host files.')
  .action((dir, options) => {
    const result = shareDirectory({
      dir,
      user: options.user,
      group: options.group,
      addUser: options.addUser === true,
      dryRun: options.dryRun === true,
    });
    if (result.dryRun) console.log([...result.plan, 'Dry run: nothing was changed.'].join('\n'));
  });
permissionsCommand
  .command('rollback')
  .argument('<backup-directory>', 'The directory a repair printed.')
  .option('--json', 'Prints JSON.')
  .description('Restores the owners, modes, flags and ACLs of a repair from its backup, then compares them with it.')
  .action((backupDirectory, options) => UnderpostPermissions.API.rollback(backupDirectory, options));

program
  .command('root')
  .option(
    '--json',
    'Prints JSON: the execution context (the package root, the workspace root and its source, the host ' +
      'configuration root, the storage roots and the working directory).',
  )
  .description('Displays the root path of the npm installation.')
  .action((options, command) => {
    const context = executionContextFactory({ projectDir: command.optsWithGlobals().projectDir });
    console.log(options.json ? JSON.stringify(context, null, 2) : npmGlobalRoot());
  });

program
  .command('tmp')
  .option('--apply', 'Removes the unused entries. Without it the command changes nothing.')
  .option(
    '--min-age <hours>',
    'The hours without a change after which an unused entry can go, 1 or more. Lower it only while no build and no ' +
      'release runs.',
    Number,
    DEFAULT_MIN_AGE_HOURS,
  )
  .option('--field <fields>', 'Prints only these fields of every entry, comma-separated: raw values, tab-separated.')
  .option('--table', 'Prints a bordered table.')
  .option('--json', 'Prints one JSON document of every entry.')
  .description(
    'Shows what fills the temporary directories of this host, and the RAM of a /tmp on tmpfs. With --apply: removes ' +
      'the entries no process uses. Root covers the entries of every account.',
  )
  .action(temporaryFiles);

program
  .command('ip')
  .argument('[ips]', 'Optional args comma-separated list of IP to process.')
  .option('--dhcp', 'Fetches and displays the current Dynamic Host Configuration Protocol server IP address.')
  .option('--copy', 'Copies the IP addresses to the clipboard.')
  .option('--ban-ingress-add', 'Adds IP addresses to banned ingress list.')
  .option('--ban-ingress-remove', 'Removes IP addresses from banned ingress list.')
  .option('--ban-ingress-list', 'Lists all banned ingress IP addresses.')
  .option('--ban-ingress-clear', 'Clears all banned ingress IP addresses.')
  .option('--ban-egress-add', 'Adds IP addresses to banned egress list.')
  .option('--ban-egress-remove', 'Removes IP addresses from banned egress list.')
  .option('--ban-egress-list', 'Lists all banned egress IP addresses.')
  .option('--ban-egress-clear', 'Clears all banned egress IP addresses.')
  .option('--ban-both-add', 'Adds IP addresses to both banned ingress and egress lists.')
  .option('--ban-both-remove', 'Removes IP addresses from both banned ingress and egress lists.')
  .option('--block-all-egress', 'Blocks all outbound traffic from this host (keeps established/related connections).')
  .option('--unblock-all-egress', 'Unblocks all outbound traffic and restores default ACCEPT policy.')
  .option('--block-all-ingress', 'Blocks all new inbound traffic to this host (keeps established/related connections).')
  .option('--unblock-all-ingress', 'Unblocks all inbound traffic and restores default ACCEPT policy.')
  .option(
    '--block-ingress-port <ports>',
    'Blocks new inbound traffic on comma-separated TCP ports, leaving the management path reachable.',
  )
  .option('--unblock-ingress-port <ports>', 'Withdraws the port rules --block-ingress-port installed.')
  .option('--mac', 'Prints the MAC address of the main network interface.')
  .option(
    '--tables',
    'Prints the network tables of the host: links, addresses, routes and active NAT flows. A table it cannot read ' +
      'gets a warning and exit code 3.',
  )
  .option(
    '--static-ipv4',
    "Pins the default interface's current IPv4 address, gateway and DNS as a static NetworkManager profile. " +
      'A timer restores the previous profile after 5 minutes unless the new binding is verified.',
  )
  .option(
    '--remove-static-ipv4',
    'Returns the default interface from a static NetworkManager profile to DHCP: the undo of --static-ipv4. ' +
      'The previous profile comes back when the DHCP server gives no lease. A second run changes nothing.',
  )
  .option('--dry-run', 'With --static-ipv4 or --remove-static-ipv4, prints the commands without applying them.')
  .description('Displays the current public machine IP addresses.')
  .action(Underpost.ip.callback);

const clusterCommand = Underpost.namespace
  .options(program.command('cluster'))
  .argument('[pod-name]', 'Optional: Filters information by a specific pod name.')
  .option(
    '--calico-node-internal-ip',
    'Sets the Calico node address of a kubeadm cluster to the Kubernetes node InternalIP and restarts calico-node.',
  )
  .option(
    '--info-capacity',
    'Prints the allocatable CPU and memory of --node-name, or of this node. It changes nothing.',
  )
  .option(
    '--reset',
    'Removes one cluster of this host: the Kind cluster --kind-cluster names, or with --kubeadm or --k3s the state ' +
      'of that runtime.',
  )
  .option(
    '--kind-cluster <name>',
    'For --reset: the one Kind cluster to delete (default kind). The context must be kind-<name> and reach its API ' +
      'server; no other Kind cluster changes.',
  )
  .option(
    '--reset-mongodb',
    `Performs a hard cleanup of only MongoDB-related resources (StatefulSet, PVCs/PVs, Secrets, ConfigMaps, caches) without restarting the whole node. ` +
      `Combined with --mongodb it instead wipes the retained hostPath volumes as part of that deploy, so the replica set starts from empty data. ` +
      `Combined with --reset of a Kind cluster, the MongoDB data of this host goes with the cluster; without it, that data stays.`,
  )
  .option('--mariadb', 'Initializes the cluster with a MariaDB statefulset.')
  .option('--mysql', 'Initializes the cluster with a MySQL statefulset.')
  .option('--mongodb', 'Initializes the cluster with a MongoDB statefulset.')
  .option('--service-host <host>', 'Set custom host/IP for exposed MongoDB and Valkey clients.')
  .option('--postgresql', 'Initializes the cluster with a PostgreSQL statefulset.')
  .option('--kafka', 'Initializes the cluster with the basic Kafka KRaft statefulset in the kafka namespace.')
  .option('--mongodb4', 'Initializes the cluster with a MongoDB 4.4 service.')
  .option(
    '--mongo-express',
    'Deploys the mongo-express web client for inspecting the MongoDB statefulset databases and collections. ' +
      'Reuses the mongodb-secret credentials, and drops them when the deployed mongod runs without --auth. ' +
      'Combine with --node-port to expose it on the node network.',
  )
  .option('--valkey', 'Initializes the cluster with a Valkey service.')
  .option('--ipfs', 'Initializes the cluster with an ipfs-cluster statefulset.')
  .option('--contour', 'Initializes the cluster with Project Contour base HTTPProxy and Envoy.')
  .option(
    '--gateway-api',
    'Initializes the cluster with the Gateway API control plane (CRDs, Envoy Gateway, GatewayClass) used by generated HTTPRoute + QUIC/HTTP3 manifests. ' +
      'With --dev the data plane binds the listener ports on the host network for direct browser access.',
  )
  .option('--gateway-class <name>', 'GatewayClass name to provision (default "eg").')
  .option(
    '--ingress-node <node-name>',
    'Dedicated node for underpost-ingress when both routing stacks coexist. Workload placement flags do not move it.',
  )
  .option(
    '--node-port',
    'Exposes enabled ready services (e.g. MongoDB 4.4, Valkey) to the host/public network via their NodePort Service manifest.',
  )
  .option(
    '--node-name <k8s-node-name>',
    'The Kubernetes node of every resource this run installs; overrides the scheduling of conf.cluster.json.',
  )
  .option(
    '--cert-manager',
    "Installs cert-manager and reconciles the Let's Encrypt ClusterIssuer (node bin tls issuer reconcile).",
  )
  .option('--dedicated-gpu', 'Initializes the cluster with dedicated GPU base resources and environment settings.')
  .option('--kind', 'Acts on a Kind cluster: the default without --kubeadm and --k3s.')
  .option('--kubeadm', 'Initializes the cluster using kubeadm for control plane management.')
  .option(
    '--pod-network-cidr <cidr>',
    'Sets custom pod network CIDR for kubeadm cluster initialization (defaults to "192.168.0.0/16").',
  )
  .option(
    '--control-plane-endpoint <endpoint>',
    'The <host>:<port> of the API server for kubeadm cluster initialization. Without it, kubeadm uses the ' +
      'advertise address of this host.',
  )
  .option(
    '--grafana',
    'Initializes the cluster with the observability stack (Prometheus, Alertmanager, Blackbox Exporter, Grafana). ' +
      'Equivalent to --prom; both converge the one stack.',
  )
  .option(
    '--prom',
    'Initializes the cluster with the observability stack. It scrapes the pods of each deploy in conf.server.json.',
  )
  .option('--dev', 'Initializes a development-specific cluster configuration.')
  .option('--list-pods', 'Displays detailed information about all pods.')
  .option('--pull-image', 'Sets an optional associated image to pull during initialization.')
  .option(
    '--init-host',
    'Installs the host tools of the cluster runtime named by --kubeadm or --k3s, or of every runtime (docker, podman, cri-o, kind, kubeadm, helm).',
  )
  .option(
    '--kubernetes-version <version>',
    'With --init-host: installs exactly this kubelet, kubeadm and kubectl version (1.<minor>.<patch>).',
  )
  .option('--crio-version <version>', 'With --init-host: installs exactly this cri-o version.')
  .option('--uninstall-host', 'Uninstalls all host components installed by init-host.')
  .option('--config', 'Sets the base Kubernetes node configuration.')
  .option('--chown', 'Sets the appropriate ownership for Kubernetes kubeconfig files.')
  .option(
    '--access <file>',
    'Merges the access to a further cluster into the kubeconfig of this account; - reads stdin. The current context ' +
      'stays. baremetal --cluster-access sends it to a node.',
  )
  .option('--k3s', 'Initializes the cluster using K3s (Lightweight Kubernetes).')
  .option('--remove-volume-host-paths', 'Removes specified volume host paths after execution.')
  .option(
    '--reset-mode <mode>',
    'Reset mode for --reset --k3s: "drain" (stop services, keep K3s installed) or "full" (uninstall + cleanup). Default: "full".',
  )
  .option(
    '--namespace <namespace>',
    'The namespace of the workloads; without it, engine-private/deploy/conf.cluster.json places them. ' +
      'Each other resource takes its --namespace-<resource> option.',
  )
  .option('--replicas <replicas>', 'Sets a custom number of replicas for statefulset deployments.')
  .action(Underpost.cluster.init)
  .description('Manages Kubernetes clusters, defaulting to Kind cluster initialization.');

clusterCommand
  .command('lifecycle')
  .argument(
    '<operation>',
    'status: each node, each reference to the API server endpoint and the stages a plan needs, or with a plan id its ' +
      'steps and the last log lines of the step it reached; prepare: write the ' +
      'bindings and the node document a rename plan needs; plan: sign a plan of the selected stages; apply: run a ' +
      'signed plan; resume: continue a plan whose run stopped; abort: end such a plan and return its drained nodes to ' +
      'service; report: the steps and verification of a plan, signed ' +
      'once it is complete; finish: retire the old name after a complete rename plan.',
  )
  .argument('[plan-id]', 'For status, apply, resume, abort, report and finish: the plan.')
  .option('--env <env>', 'The environment of conf.cluster.json: production (the default), development or test.')
  .option(
    '--normalize-endpoint',
    'For plan: move the API server endpoint to the management address of the control plane.',
  )
  .option(
    '--upgrade-baseline <mode>',
    'For plan: upgrade the Rocky Linux 9 packages of each node. live: only packages that need no reboot, and ' +
      'never a reboot. reboot: every package, then one drain, reboot and uncordon per node, workers first.',
  )
  .option(
    '--upgrade-calico <target>',
    'For plan: upgrade the Calico that the Tigera operator installed, from pinned manifests. latest: the newest ' +
      'pinned release tested with the running Kubernetes; or one pinned 3.<minor>.<patch> release. With ' +
      '--upgrade-kubernetes it runs first, and the Kubernetes path counts on its release.',
  )
  .option(
    '--upgrade-kubernetes <target>',
    'For plan: upgrade Kubernetes and CRI-O one minor at a time. latest: the newest release every node can reach ' +
      'within the tested range of Calico; or one 1.<minor>.<patch> release.',
  )
  .option(
    '--rename-node <from=to>',
    'For prepare and plan: rename the control plane and its Kubernetes node, re-pin its workloads and local volumes, and keep ' +
      'the CA, etcd and WireGuard identity. A plan of its own, after the endpoint stage.',
  )
  .option(
    '--delete-emptydir-data',
    'For plan, with a stage that drains a node: let each drain delete the emptyDir data of the workloads the plan ' +
      'names. The plan lists each pod and its volumes. Without it, such a pod stops the plan.',
  )
  .option(
    '--follow',
    'For status with a plan id: read again every 15 seconds and print the new log lines, until the run ends.',
  )
  .option('--dry-run', 'For prepare and finish: print the changes and write nothing.')
  .option('--master-key <file>', 'For prepare, plan, report and finish: the master key that signs.')
  .option('--json', 'Prints JSON.')
  .description(
    'The lifecycle of a kubeadm cluster as one signed plan of typed steps. status and plan change no node; prepare ' +
      'and finish change only engine-private; apply ' +
      'runs each step on the executor of its node from the state the plan recorded, after a backup; abort runs only ' +
      'the uncordon steps of the plan. It never ' +
      'regenerates the cluster CA, replaces a credential, resets kubeadm, recreates an etcd member, downgrades ' +
      'Kubernetes or moves Rocky Linux to another major release.',
  )
  .action(Underpost.lifecycle.callback);

Underpost.namespace
  .options(program.command('deploy'))
  .argument('[deploy-list]', 'A comma-separated list of deployment IDs (e.g., "dd-core,dd-test").')
  .argument('[env]', 'Optional: The environment for deployment (e.g., "development", "production").', 'development')
  .option('--all', 'Every deploy id of dd.routes, instead of the deploy list: deploy --all production --ls.')
  .option(
    '--ls',
    'Lists the Deployments of the deploy list as plain text and changes nothing: deploy id, kind, name, state, reason, ' +
      'ready pods, image and hosts. The reason is serving, not-ready, standby, unrouted or absent; --all adds the ' +
      'Deployments no deploy id declares, with the reason undeclared.',
  )
  .option('--active', 'With --ls: only the Deployments that take the traffic with a ready pod.')
  .option('--inactive', 'With --ls: only the Deployments that serve nothing, and the declared ones that are absent.')
  .option(
    '--logs <deployment>',
    'Prints the log of each container of one Deployment of the deploy list, a DEPLOYMENT of --ls, and changes nothing.',
  )
  .option('--tail <lines>', 'With --logs: the last lines of each container, 100 by default.')
  .option('--follow', 'With --logs: also print the new lines, until the containers end or 15 minutes pass.')
  .option(
    '--field <names>',
    'With --ls: prints only these fields, comma-separated: raw values, tab-separated, distinct, with no head. Also ' +
      'gives colour, e.g. --ls --inactive --field deployment.',
  )
  .option('--table', 'With --ls: prints a bordered table.')
  .option('--json', 'With --ls: prints one JSON document.')
  .option('--remove', 'Deletes specified deployments and their associated services.')
  .option('--sync', 'Synchronizes deployment environment variables, ports, and replica counts.')
  .option('--info-router', 'Displays the current router structure and configuration.')
  .option('--node <node>', 'Sets optional node for deployment operations.')
  .option(
    '--ingress-node <node-name>',
    'Explicitly relocates the shared host-network ingress; ordinary --node placement never moves it.',
  )
  .option(
    '--ssh-key-path <path>',
    "Private key path for node SSH operations. Currently used when shipping a hostPath volume to a remote target node over SSH. Empty uses the key of the node's peer connection.",
  )
  .option(
    '--build-manifest',
    'Builds Kubernetes YAML manifests: deployments, services, volumes, Gateways, routes and proxies.',
  )
  .option(
    '--sync-static',
    'Places the SSR status pages and intercepted contexts in the gateway static utility tree, so the edge serves them instead of the application pods. Prefers the running workload of the serving colour (or of --versions) and falls back to this checkout, so it can seed the tree before the deployment exists and refresh it once the deployment is Ready. Every traffic switch runs it from the colour it routes to.',
  )
  .option('--replicas <replicas>', 'Sets a custom number of replicas for deployments.')
  .option('--image <image>', 'Sets a custom image for deployments.')
  .option('--versions <deployment-versions>', 'A comma-separated list of custom deployment versions.')
  .option('--traffic <traffic-versions>', 'A comma-separated list of custom deployment traffic weights.')
  .option(
    '--timeout-response <duration>',
    'Sets HTTPProxy per-route response timeout (e.g., "1s", "300ms", "infinity").',
  )
  .option('--timeout-idle <duration>', 'Sets HTTPProxy per-route idle timeout (e.g., "10s", "infinity").')
  .option('--retry-count <count>', 'Sets HTTPProxy per-route retry count (e.g., 3).')
  .option('--retry-per-try-timeout <duration>', 'Sets HTTPProxy retry per-try timeout (e.g., "150ms").')
  .option('--disable-update-deployment', 'Disables updates to deployments.')
  .option(
    '--disable-runtime-probes',
    'Deprecated compatibility flag; readiness probes remain mandatory. Use --tcp-probes for legacy workloads.',
  )
  .option('--tcp-probes', 'Generates legacy TCP socket probes instead of HTTP internal-status probes (migration).')
  .option('--disable-update-proxy', 'Disables updates to proxies.')
  .option('--disable-deployment-proxy', 'Disables proxies of deployments.')
  .option('--gateway-class <name>', 'GatewayClass name for generated Gateway manifests (default "eg").')
  .option(
    '--disable-http3',
    'Omits the QUIC/HTTP3 listener config and the Alt-Svc advertisement from Gateway API manifests.',
  )
  .option('--quic-port <port>', 'UDP port advertised for QUIC/HTTP3 in generated Gateway API manifests (default 443).')
  .option('--disable-update-volume', 'Disables updates to volume mounts during deployment.')
  .option('--kubeadm', 'Enables the kubeadm context for deployment operations.')
  .option('--k3s', 'Enables the k3s context for deployment operations.')
  .option('--kind', 'Enables the kind context for deployment operations.')
  .option('--git-clean', 'Runs git clean on volume mount paths before copying.')
  .option('--disable-update-underpost-config', 'Disables updates to Underpost configuration during deployment.')
  .option(
    '--namespace <namespace>',
    'The namespace of the application workloads; without it, engine-private/deploy/conf.cluster.json places them.',
  )
  .option('--cmd <cmd>', 'Custom initialization command for deployment (comma-separated commands).')
  .option(
    '--skip-full-build',
    'Skip client bundle rebuild; container will pull pre-built bundle via pull-bundle instead.',
  )
  .option(
    '--pull-bundle',
    'Explicitly pull the pre-built client bundle from Cloudinary inside the container. Use together with --skip-full-build.',
  )
  .option(
    '--image-pull-policy <policy>',
    'Override container imagePullPolicy in the generated deployment manifest (Always, IfNotPresent, Never). Defaults to Never for localhost/ images and IfNotPresent otherwise.',
  )
  .option(
    '--deployment <deployment-id>',
    'The deployment descriptor of the manifest: its image digest, immutable ConfigMap and Secret, and pod command. Required for production.',
  )
  .description('Manages application deployments, defaulting to deploying development pods.')
  .action(Underpost.deploy.callback);

// The four domains are registered from one factory, so their action list and their option list
// exist exactly once. Adding a verb or a flag here adds it to all four; there is no place to add
// one to a single domain.
for (const domain of [
  {
    name: 'secret',
    description: 'Workload secret store: SOPS/Age encrypted credentials projected as Kubernetes Secrets.',
    api: () => Underpost.secret,
  },
  {
    // The only store-owning domain: `host get|set|delete|list` reads and writes the host
    // configuration store this domain already owns end to end, so there is no second command
    // addressing the same file. Container status is not here — it is `underpost state`.
    name: 'host',
    description: 'Host configuration: the node-level operational environment shared by the cluster.',
    api: () => Underpost.host,
    store: true,
  },
  {
    name: 'app',
    description: "Application environment: one deployment's runtime configuration.",
    api: () => Underpost.app,
  },
  {
    // The runtime monitoring / telemetry layer. Unlike the other three it has no durable
    // source — an observation is only true of a running container — so its `load` collects from
    // the live workload and its `publish` exports off-cluster. Its store is the container state
    // store, never the host domain's: different owner, different lifetime.
    name: 'state',
    description: 'Runtime state: live container execution state, health and metrics, exported off-cluster.',
    api: () => Underpost.state,
    store: true,
  },
])
  registerDomainCommand(program, domain);

program
  .command('image')
  .option(
    '--build',
    'Builds a Docker image using Podman, optionally saves it as a tar archive, and loads it into a specified Kubernetes cluster (Kind, Kubeadm, or K3s).',
  )
  .option(
    '--ls',
    'Lists the images each node runtime holds as plain text: node, image, tag, id, size, state and the pods that use ' +
      'it. The state is active (a container uses it, running or not), pinned (the runtime needs it) or inactive.',
  )
  .option('--active', 'With --ls: only the images in use, pinned ones included.')
  .option('--inactive', 'With --ls: only the images nothing uses.')
  .option(
    '--prune',
    'Removes the images nothing uses and prints the result of each. It keeps localhost/ images, which no registry ' +
      'gives back, and the default image of the workloads and the CronJobs.',
  )
  .option(
    '--include-local',
    'With --prune: also removes the localhost/ images nothing uses, except the images of the active, rollback and ' +
      'incoming private releases that the lifecycle store of this host records. Remove one of those with --rm <id>.',
  )
  .option(
    '--active-only',
    'With --prune --include-local: keeps the images of the active private releases alone; a rollback or an incoming ' +
      'release must transfer its images again.',
  )
  .option(
    '--keep-release <list>',
    'With --prune --include-local: the retention the requesting host computed, as <release id>=<active|rollback|' +
      'incoming> pairs or none. The host that runs the prune sends it to each other node.',
  )
  .option('--dry-run', 'With --prune: prints what it removes and changes nothing.')
  .option(
    '--field <names>',
    'With --ls or --prune: prints only these fields, comma-separated: raw values, tab-separated, distinct, with no ' +
      'head. --ls also gives digest, e.g. --ls --inactive --field id.',
  )
  .option('--table', 'With --ls or --prune: prints a bordered table.')
  .option('--json', 'With --ls or --prune: prints one JSON document.')
  .option('--rm <image-id>', 'Removes an image from each node runtime, by id or reference.')
  .option('--path [path]', 'The path to the Dockerfile directory.')
  .option('--image-name [image-name]', 'Sets a custom name for the Docker image.')
  .option('--image-out-path [image-out-path]', 'Sets the output path for the tar image archive.')
  .option('--dockerfile-name [dockerfile-name]', 'Sets a custom name for the Dockerfile.')
  .option('--target <stage>', 'With --build: the build stage to stop at, for a multi-stage Dockerfile.')
  .option(
    '--build-arg <key=value>',
    'With --build or --release --path: a build argument; repeat for each. It stays in the image metadata: never a credential.',
    keyValueOption,
  )
  .option(
    '--build-secret-env <id=variable>',
    'With --build: a build secret whose value the CLI reads from this environment variable; repeat for each. ' +
      'It reaches the build as a 0600 file and never the image. A --release build gets none.',
    keyValueOption,
  )
  .option('--podman-save', 'Exports the built image as a tar file using Podman.')
  .option('--pull-base', 'Ensures the baseline images (rockylinux/rockylinux:9) on the host; --build ensures them too.')
  .option('--spec', 'With --ls: lists the images the pod specifications name instead.')
  .option('--namespace <namespace>', 'Kubernetes namespace for image operations (defaults to "default").')
  .option('--kind', 'Set kind cluster env image context management.')
  .option('--kubeadm', 'Set kubeadm cluster env image context management.')
  .option('--k3s', 'Set k3s cluster env image context management. On a hypervisor: the K3s of each of its VMs.')
  .option('--docker-compose', 'Load the built image tar into the local Docker store for Docker Compose availability.')
  .option(
    '--nodes <node-names>',
    'Comma-separated Kubernetes nodes that --ls, --prune, --rm, --pull-dockerhub, --digest, --release and --import-tar ' +
      'act on, reached through their node identity in engine-private/deploy/nodes, or for a VM through its hypervisor. ' +
      'A service key runs the first three as signed requests. Empty, with no --deploy-id, acts on this host, on ' +
      'kind-worker with --kind, or on the VMs of a hypervisor with --k3s.',
  )
  .option(
    '--deploy-id <deploy-id>',
    'Selects the nodes that run the pods of this deployment, as conf.cluster.json places them; --nodes keeps the ' +
      'named ones. It filters nodes, not images.',
  )
  .option('--ssh-key-path <path>', 'Replaces the registered SSH key of each --nodes peer.')
  .option('--reset', 'Performs a build without using the cache.')
  .option('--dev', 'Use development mode.')
  .option('--pull-dockerhub <dockerhub-image>', 'Sets a custom Docker Hub image for base image pulls.')
  .option(
    '--release',
    'Container release: print the digest of the image for --revision, pulled from CI (latest) or, with --path, built here, on each --nodes runtime.',
  )
  .option('--revision <sha>', 'With --release: the exact source revision.')
  .option('--digest <reference>', 'Pulls an image reference on each node runtime and prints the digest they share.')
  .option(
    '--import-tar <tar-path>',
    'Load a pre-built image tar archive (e.g. ./image-v1.0.0.tar) into the enabled target(s) without building. Combine with --kind, --kubeadm, --k3s and/or --docker-compose; the archive is loaded into each enabled one.',
  )
  .description('Manages Docker images, including building, saving, and loading into Kubernetes clusters.')
  .action(async (options) => {
    if (options.prune) routeLogsToStderr();
    const buildInputs = {
      buildArgs: options.buildArg,
      buildSecrets: Object.fromEntries(
        Object.entries(options.buildSecretEnv ?? {}).map(([id, variable]) => [id, process.env[variable]]),
      ),
    };
    if (options.rm) await Underpost.image.rm({ ...options, imageName: options.rm });
    if (options.ls) await Underpost.image.list(options);
    if (options.prune) await Underpost.image.prune(options);
    if (options.pullBase) Underpost.image.ensureBaseImages();
    if (options.build) Underpost.image.build({ ...options, ...buildInputs });
    if (options.importTar) Underpost.image.importTar(options);
    if (options.release) Underpost.image.release({ ...options, buildArgs: options.buildArg });
    if (options.digest) Underpost.image.digest({ ...options, reference: options.digest });
    if (options.pullDockerhub)
      Underpost.image.pullDockerHubImage({ ...options, dockerhubImage: options.pullDockerhub });
  });

program
  .command('install')
  .description(
    'Installs the dependencies of the application in the working directory from its own lockfile, with npm ci. ' +
      'It refuses an application with no lockfile or a lockfile that does not match its manifest.',
  )
  .option('--omit-dev', 'Installs the runtime dependencies only, as a runtime image does.')
  .action(async (options) =>
    (await import('../server/release/application-template.js')).installApplication({ omitDev: options.omitDev }),
  );

const dbCommand = Underpost.namespace
  .options(program.command('db'))
  .argument('[deploy-list]', 'A comma-separated list of deployment IDs (e.g., "dd-core,dd-test").')
  .option('--all', 'Every deploy id of dd.routes, instead of the deploy list.')
  .option('--export', 'Backs up every database of each deployment to the object store.')
  .option('--import', 'Restores a backup of each deployment (default: the newest available one).')
  .option('--backup <backup-id>', 'Selects the backup that --import, --verify or --inspect reads.')
  .option(
    '--list',
    'Lists the backups of each deployment as plain text, newest first: deploy id, backup id (the UTC time it ' +
      'started), state, size and the result of its last verification.',
  )
  .option(
    '--restore-point',
    'With --list: only the newest available backup of each deployment that passed its last verification.',
  )
  .option(
    '--field <names>',
    'With --list: prints only these fields, comma-separated: raw values, tab-separated, distinct, with no head, ' +
      'e.g. --list --restore-point --field id.',
  )
  .option('--table', 'With --list: prints a bordered table.')
  .option('--json', 'With --list: prints one JSON document.')
  .option(
    '--inspect',
    'Prints one backup from its manifest, without reading its data: when it was taken, its last verification, and ' +
      'each stream with the collections, documents and indexes it holds. Reads --backup, or the newest available ' +
      'backup; --hosts and --paths keep the streams of those databases.',
  )
  .option(
    '--rename-database <from:to>',
    'With --import or --inspect, restores each database whose name is <from>, or starts with <from>-, under <to>: ' +
      'example-shop:shop restores example-shop-content as shop-content. A renamed collection gets a new ' +
      'UUID. Comma-separated pairs.',
  )
  .option('--verify', 'Reads every part of a backup and checks its checksums, seal and archive inventory.')
  .option(
    '--restore-test',
    'With --verify, restores the backup into an isolated mongod and compares it with its manifest.',
  )
  .option('--prune', 'Removes the backups that the retention policy no longer keeps.')
  .option('--keep <n>', 'With --prune, the number of available backups to keep, newest first.', (value) =>
    parseInt(value, 10),
  )
  .option('--dry-run', 'With --prune, reports what it would remove and removes nothing.')
  .option(
    '--pod-name <pod-name>',
    'Comma-separated list of pod names or patterns (supports wildcards like "mariadb-*").',
  )
  .option('--all-pods', 'With --stats, reads every matching pod instead of one.')
  .option('--primary-pod', 'Reads dumps from the MongoDB primary instead of a secondary.')
  .option('--stats', 'Display database statistics (collection/table names with document/row counts).')
  .option('--collections <collections>', 'Comma-separated list of database collections to operate on.')
  .option(
    '--out-path <out-path>',
    'Writes or reads plain archives in this local directory instead of the object store.',
  )
  .option('--drop', 'Drops each collection before restoring it.')
  .option('--preserveUUID', 'Preserves collection UUIDs on restore (requires --drop).')
  .option('--hosts <hosts>', 'Comma-separated list of database hosts to filter operations.')
  .option('--paths <paths>', 'Comma-separated list of paths to filter database operations.')
  .option(
    '--forward-primary',
    'Holds a forward to the MongoDB primary of one deployment until SIGINT or SIGTERM. Needs --endpoint-file.',
  )
  .option(
    '--endpoint-file <file>',
    'With --forward-primary: receives {"host":"127.0.0.1:<port>"} (mode 0600) once the forward listens, and goes ' +
      'when it ends.',
  )
  .option(
    '--snapshot <database>',
    'Captures one MongoDB database of one deployment from its primary, in a client pod: prints one JSON document ' +
      'with the replica set identity, the dbHash and the mongodump archive (gzip) it writes into --out-path.',
  )
  .option(
    '--db-hash <database>',
    'Prints the dbHash of one MongoDB database of one deployment, read from its primary, as one JSON document.',
  )
  .option(
    '--namespace <namespace>',
    'The namespace of the workloads; without it, engine-private/deploy/conf.cluster.json places them. ' +
      'Each database takes its --namespace-<resource> option.',
  )
  .option(
    '--clean-fs-collection',
    'Cleans orphaned File documents from collections that are not referenced by any models.',
  )
  .option(
    '--clean-fs-dry-run',
    'Dry run mode - shows what would be deleted without actually deleting (use with --clean-fs-collection).',
  )
  .option(
    '--migrate-stable-slugs',
    'Assigns every Document its public URL slug (stableSlug) and builds the unique index; idempotent, one-shot.',
  )
  .option('--dev', SANDBOX_DEV_HELP)
  .option('--kubeadm', 'Enables the kubeadm context for database operations.')
  .option('--kind', 'Enables the kind context for database operations.')
  .option('--k3s', 'Enables the k3s context for database operations.')
  .option(
    '--init-replica-set',
    'Initializes the MongoDB replica set of the cluster and keeps its data; takes no deploy list.',
  )
  .description(
    'Manages MariaDB and MongoDB databases: sealed backups in the object store, restores, verification and restore drills, retention, statistics, and collection operations.',
  )
  .action(Underpost.db.callback);

/** Adds the deployment, host, path and database selectors of one side of a collection operation. */
const collectionSelectors = (command, prefix, side) =>
  command
    .option(`--${prefix}deploy-id <deploy-id>`, `The deployment of the ${side}.`)
    .option(`--${prefix}host <host>`, `The host of the ${side}, as the deployment declares it.`)
    .option(`--${prefix}path <path>`, `The path of the host. Needed when several paths of the host declare a database.`)
    .option(`--${prefix}database <database>`, `Uses this database for the ${side} instead of the configured one.`);

const collectionAction = (operation) => (name, options, command) =>
  Underpost.db.collection.run(operation, name, command.optsWithGlobals());

const batchSizeOption = ['--batch-size <n>', 'Documents in one batch (default 500).', (value) => parseInt(value, 10)];
const allowMissingFilesOption = [
  '--allow-missing-files',
  'Copies a reference to a File the source lacks as it is. The plan and the result count each one.',
];

const collectionCommand = dbCommand
  .command('collection')
  .description(
    'Inspects, clones, moves, renames and empties one application collection with the File documents it references. ' +
      'Each command prints its plan; --apply writes. Credentials never appear in the output. Outside a container ' +
      'the command reaches the MongoDB primary through a port-forward; with --dev, the MongoDB of the development sandbox.',
  );

collectionSelectors(
  collectionSelectors(
    collectionCommand.command('inspect').argument('<collection>', 'The collection, or the API whose model owns it.'),
    '',
    'collection',
  ),
  'target-',
  'target',
)
  .option(...batchSizeOption)
  .description(
    'Reports a collection: documents, indexes, File references, missing Files and relationships. With --target-host, ' +
      'also reports the target. Reads only.',
  )
  .action(collectionAction('inspect'));

collectionSelectors(
  collectionSelectors(
    collectionCommand.command('clone').argument('<collection>', 'The collection, or the API whose model owns it.'),
    'source-',
    'source',
  ),
  'target-',
  'target (default deployment: the source deployment)',
)
  .option(
    '--source-backup-id <backup-id>',
    'Reads the source from this backup of the source deployment. The backup and the live source stay unchanged.',
  )
  .option(
    '--aggregate <apis>',
    'Comma-separated APIs whose documents the collection references go with it, with their File documents.',
  )
  .option('--disable-file-sync', 'Copies no File document. The target must already hold each referenced File.')
  .option(...allowMissingFilesOption)
  .option(...batchSizeOption)
  .option('--apply', 'Copies the collection. Without it, the command prints the plan only.')
  .description(
    'Copies a collection to a target with its _id values, indexes and referenced File documents, then verifies the ' +
      'target. The source stays unchanged. An interrupted clone resumes when the same command runs again.',
  )
  .action(collectionAction('clone'));

collectionSelectors(
  collectionSelectors(
    collectionCommand.command('move').argument('<collection>', 'The collection, or the API whose model owns it.'),
    'source-',
    'source',
  ),
  'target-',
  'target (default deployment: the source deployment)',
)
  .option(
    '--aggregate <apis>',
    'Comma-separated APIs whose documents the collection references go with it, with their File documents.',
  )
  .option('--disable-file-sync', 'Copies no File document. The target must already hold each referenced File.')
  .option(...allowMissingFilesOption)
  .option(...batchSizeOption)
  .option('--apply', 'Copies and verifies the collection. Without it, the command prints the plan only.')
  .option(
    '--confirm-source-delete',
    'With --apply, after the verification, drops the source collection and deletes the source File documents that ' +
      'no registered collection references. Stop writes to the source first.',
  )
  .description('Moves a collection: clones and verifies it, then deletes the source only with --confirm-source-delete.')
  .action(collectionAction('move'));

collectionSelectors(
  collectionCommand
    .command('rename')
    .argument('<collection>', 'The collection, or the API whose model owns it.')
    .requiredOption('--to <name>', 'The new collection name.'),
  '',
  'collection',
)
  .option('--apply', 'Renames the collection. Without it, the command prints the plan only.')
  .description(
    'Renames a collection inside its database. Documents, ids and indexes stay; an existing target name is refused. ' +
      'Update the model or its configuration to read the new name.',
  )
  .action(collectionAction('rename'));

collectionSelectors(
  collectionCommand.command('empty').argument('<collection>', 'The collection, or the API whose model owns it.'),
  '',
  'collection',
)
  .option(...batchSizeOption)
  .option('--apply', 'Empties the collection. Without it, the command prints the plan only.')
  .description(
    'Deletes every document of a collection and keeps the collection and its indexes, then deletes each File ' +
      'document they referenced that no registered collection references. An interrupted empty resumes when the ' +
      'same command runs again.',
  )
  .action(collectionAction('empty'));

program
  .command('metadata')
  .argument('[deploy-id]', 'The deployment ID to manage metadata.')
  .argument('[host]', 'The host to manage metadata.')
  .argument('[path]', 'The path to manage metadata.')
  .option('--import', 'Imports from local storage.')
  .option('--export', 'Exports to local storage.')
  .option('--crons', 'Apply to cron data collection')
  .option('--instances', 'Apply to instance data collection')
  .option('--generate', 'Generate cluster metadata')
  .option('--itc', 'Apply under container execution context')
  .option('--dev', SANDBOX_DEV_HELP)
  .description('Manages cluster metadata operations, including import and export.')
  .action(Underpost.db.clusterMetadataBackupCallback);

Underpost.namespace
  .options(program.command('cron'))
  .argument(
    '[deploy-list]',
    'A comma-separated list of deployment IDs (e.g., "default-a,default-b"). In manifest modes its first entry is the manifest owner deploy-id.',
  )
  .argument(
    '[job-list]',
    `A comma-separated list of job IDs. Options: ${Underpost.cron.getJobsIDs()}. Defaults to all available jobs, and restricts which jobs are generated in manifest modes.`,
  )
  .option('--generate-k8s-cronjobs', 'Generates Kubernetes CronJob YAML manifests from cron configuration.')
  .option('--apply', 'Generates and applies K8s CronJob manifests to the cluster via kubectl (never runs jobs).')
  .option(
    '--setup-start',
    'Updates deploy-list package.json start script and generates+applies its K8s CronJob manifests.',
  )
  .option(
    '--namespace <namespace>',
    'The namespace of the CronJobs; the operations namespace of conf.cluster.json by default. A copy stays suspended ' +
      'while another namespace runs its schedule.',
  )
  .option('--image <image>', 'Custom container image for the CronJob pods.')
  .option(
    '--node-name <node-name>',
    'Pins the CronJob pods to this node via a kubernetes.io/hostname nodeSelector. ' +
      'With --apply, defaults to this machine when the cluster knows it as a node, because the pods mount its checkout.',
  )
  .option('--cmd <cmd>', 'Optional pre-script commands to run before cron execution.')
  .option('--dev', 'Use local ./ base path instead of global underpost installation.')
  .option('--k3s', 'Use k3s cluster context (apply directly on host).')
  .option('--kind', 'Use kind cluster context (apply via kind-worker container).')
  .option('--kubeadm', 'Use kubeadm cluster context (apply directly on host).')
  .option('--dry-run', 'Preview cron jobs without executing them.')
  .option(
    '--create-job-now',
    'Creates a Job from each CronJob on the cluster now (implies manifest mode; combine with --apply to publish first).',
  )
  .description('Manages cron jobs: execute jobs directly or generate and apply K8s CronJob manifests.')
  .action(Underpost.cron.callback);

program
  .command('fs')
  .argument('[path]', 'Selects one file or all files below a directory. Required unless --tracked is set.')
  .option('--rm', 'Deletes selected remote assets and their manifest entries.')
  .option('--git', 'Restricts filesystem selection to Git-tracked files. Does not change Git state.')
  .option('--recursive', 'Compatibility option. Directories always select files recursively.')
  .option(
    '--tracked',
    'Selects only manifest entries. An optional path limits their scope. An upload with no matching entry selects the local files.',
  )
  .requiredOption('--deploy-id <deploy-id>', 'Selects the deployment configuration.')
  .option('--pull', 'Downloads selected manifest assets. Use --tracked to restore missing local files.')
  .option('--omit-unzip', 'With --pull, keeps the downloaded .zip file and skips extraction.')
  .option('--force', 'Overwrites remote uploads or local downloads. Does not change selection.')
  .option('--storage-id <sub-id>', 'Selects storage.<sub-id>.json. The default is storage.json.')
  .option('--key <path>', 'Selects one exact manifest key within the path scope and filters.')
  .option('--from-key <path>', 'Starts an inclusive range in manifest key order.')
  .option('--to-key <path>', 'Ends an inclusive range. The default start is the first manifest key.')
  .option('--key-regex <pattern>', 'Filters manifest keys by a JavaScript regular expression.')
  .description('Uploads, pulls, or deletes Cloudinary assets and synchronizes the selected storage manifest.')
  .action(Underpost.fs.callback);

program
  .command('monitor')
  .argument(
    '[deploy-id]',
    'A comma-separated list of deployment IDs to monitor. With the observability flags it selects which deploys are ' +
      'scraped; by default dd.cron and every deploy of dd.routes.',
  )
  .argument('[env]', 'Optional: The environment to monitor (e.g., "development", "production").', 'development')
  .option('--all', 'Every deploy id of dd.routes, instead of the deploy list.')
  .option('--ms-interval <ms-interval>', 'Sets a custom millisecond interval for monitoring checks.')
  .option('--now', 'Executes the monitor script immediately.')
  .option('--single', 'Disables recurrence, running the monitor script only once.')
  .option(
    '--replicas <replicas>',
    'Sets the replicas of the manifest a promotion renders. Defaults to the replicas of the colour it routes to.',
  )
  .option('--type <type>', 'Sets a custom monitor type.')
  .option('--sync', 'Synchronizes with current proxy deployments and traffic configurations.')
  .option('--namespace <namespace>', 'Sets the Kubernetes namespace for the deployment. Defaults to "default".')
  .option('--timeout-response <duration>', 'Sets HTTPProxy per-route response timeout (e.g., "5s").')
  .option('--timeout-idle <duration>', 'Sets HTTPProxy per-route idle timeout (e.g., "10s", "infinity").')
  .option('--retry-count <count>', 'Sets HTTPProxy per-route retry count (e.g., 3).')
  .option('--retry-per-try-timeout <duration>', 'Sets HTTPProxy retry per-try timeout (e.g., "150ms").')
  .option('--versions <deployment-versions>', 'Specifies the deployment versions to monitor. eg. "blue,green", "green"')
  .option('--ready-deployment', 'Run in ready deployment monitor mode.')
  .option('--promote', 'Promotes the deployment after monitoring.')
  .option(
    '--observability',
    'Deploys or converges the cluster observability stack (Prometheus, Alertmanager, Blackbox Exporter, Grafana), ' +
      'ensuring the Gateway API metrics source and local-path storage provisioner are ready.',
  )
  .option(
    '--sync-prom',
    'Regenerates the scrape configuration, alert rules and Alertmanager route from the live deploy configuration ' +
      'and event registry, applies Grafana admin credentials, then reloads or rolls only the affected component.',
  )
  .option(
    '--metrics-access <file>',
    'Stores the access of Prometheus to the LXD metrics of a hypervisor; - reads stdin. baremetal --cluster-access ' +
      'sends it to the control node, and the next sync of the stack uses it.',
  )
  .option('--events <event-ids>', 'Comma-separated event ids to provision; empty provisions every registered event.')
  .option(
    '--webhook-url <url>',
    'URL Alertmanager delivers events to (defaults to the node address of `event --serve`).',
  )
  .option('--extra-targets <targets>', 'Comma-separated additional "host:port" scrape targets.')
  .option(
    '--metrics-server',
    'Installs the Kubernetes metrics-server (kubectl top / HPA resource API). Skipped on K3s, which bundles its own, unless --force.',
  )
  .option(
    '--cockpit',
    'Installs and enables the Cockpit KVM dashboard on this host (cockpit, cockpit-machines, libvirt) and opens its firewall service.',
  )
  .option('--cockpit-stop', 'Stops and disables the Cockpit KVM dashboard and closes its firewall service.')
  .option(
    '--grafana-host <host>',
    'Publishes Grafana at https://<host>/grafana through the edge Gateway that already serves that hostname.',
  )
  .option('--node-port', "Publishes Grafana on the node's LAN address (port 32300).")
  .option('--expose-grafana', 'Republishes Grafana with --grafana-host / --node-port without redeploying the stack.')
  .option(
    '--webhook-token',
    'Prints the shared event webhook token, to persist as UNDERPOST_EVENT_TOKEN in the host configuration.',
  )
  .option(
    '--prune-series',
    'Deletes Prometheus series of targets the current configuration no longer renders (retired domains and probes). ' +
      'Runs after --sync-prom when both are given.',
  )
  .option('--dry-run', 'With --prune-series, lists the retired series without deleting them.')
  .option(
    '--node-name <k8s-node-name>',
    'The node of the monitoring workloads; overrides the scheduling of conf.cluster.json. Moving Grafana deletes ' +
      'and recreates its node-local data.',
  )
  .option('--kubeadm', 'Treats the cluster as kubeadm when resolving node and host addresses.')
  .option('--kind', 'Treats the cluster as Kind (Docker nodes) when resolving node and host addresses.')
  .option('--k3s', 'Treats the cluster as K3s when resolving node and host addresses.')
  .option('--force', 'Confirms an install that would replace a bundled component (e.g. --metrics-server on K3s).')
  .option('--dev', 'Sets the development cli context (scrapes over HTTP, defaults the cluster type to Kind).')
  .description('Manages health server monitoring, the cluster observability stack, and host dashboards.')
  .action(Underpost.monitor.callback);

program
  .command('event')
  .argument('[event-id]', `The operational event to dispatch. Options: ${Object.keys(Underpost.event.EVENTS)}.`)
  .option(
    '--deploy',
    'Merges the event into the set already deployed in the cluster and republishes the monitoring configuration.',
  )
  .option('--undeploy', 'Removes the event from the deployed set and republishes without it.')
  .option(
    '--suspend-events <state-file>',
    'Saves the exact deployed event set and temporarily republishes observability without event probes or alerts.',
  )
  .option(
    '--resume-events <state-file>',
    'Restores and resynchronizes the exact event set saved by --suspend-events, then removes the state file.',
  )
  .option('--serve', 'Runs the Alertmanager webhook receiver in the foreground (use --service to supervise it).')
  .option(
    '--service',
    'Installs the receiver on a WireGuard control node as the underpost-event systemd unit. ' +
      'It remains available while the tunnel is down.',
  )
  .option('--service-stop', 'Stops, disables and removes the underpost-event systemd unit.')
  .option(
    '--service-status',
    'Reports whether the underpost-event unit is active and enabled, and its latest dispatches and notification outcomes.',
  )
  .option(
    '--service-check',
    'Checks that this account repairs and reports every event: its linked keys reach each target and it reads each ' +
      'notification secret. --service runs it as the dispatcher account.',
  )
  .option('--list', 'Lists the registered events with their resolved probe targets.')
  .option('--port <port>', 'Listening port for --serve and the generated unit (default: 39099).')
  .option('--cooldown-ms <ms>', 'Minimum interval between two dispatches of one event in --serve (default: 10000).')
  .option(
    '--spoke <spoke-id>',
    'Spoke to remediate when dispatching wireguard-spoke-down by hand; a webhook takes it from the alert labels.',
  )
  .option(
    '--nodes <node-names>',
    'Comma-separated node documents to act on — hubs for wireguard-server-down, peers for wireguard-spoke-down. ' +
      'Empty covers every registered hub, or every peer of this node hub.',
  )
  .option('--namespace <namespace>', 'Kubernetes namespace holding the observability stack. Defaults to "default".')
  .option('--webhook-url <url>', 'URL Alertmanager delivers to, written into the generated route with --deploy.')
  .option('--dev', 'Sets the development cli context.')
  .option('--dry-run', 'Reports the remediation the event would run without executing it.')
  .option('--no-notify', 'Skips the operational alert declared in engine-private/deploy/conf.event.json.')
  .option(
    '--e2e-test',
    'Rehearses the event against the live edge: breaks the real subject, waits for the probe to fail, ' +
      'runs the remediation, and verifies the notification was actually sent.',
  )
  .description('Dispatches operational events and provisions the monitoring rules that trigger them.')
  .action(Underpost.event.callback);

program
  .command('ssh')
  .argument(
    '[node-id]',
    'Log in to this fleet node as a person: the account binding of this user on the node, the login key linked on ' +
      'this host and the pinned host key. It refuses a service binding and takes no password.',
  )
  .option('--user <user>', 'The Unix account (default: root; with a node id, the account of your binding).')
  .option('--password <password>', 'For --user-add: the account password; generated unless --disable-password.')
  .option('--port <port>', 'Sets custom ssh port')
  .option('--filter <filter>', 'For --user-ls: filters the users and groups.')
  .option('--groups <groups>', 'For --user-add: comma-separated Unix groups; none by default.')
  .option(
    '--user-add',
    'Creates the Unix account and its ~/.ssh. Its login key and sudoers privilege come from its account binding (auth reconcile).',
  )
  .option('--user-remove', 'Removes the Unix account and its sudoers files.')
  .option('--user-ls', 'Lists the Unix users and groups.')
  .option(
    '--start',
    'Starts the SSH service of this host for an existing account; it authorizes no key and grants no sudo.',
  )
  .option('--reset', 'Resets ssh configuration and deletes all stored credentials.')
  .option('--keys-list', 'Lists all ssh keys from current private keys file storage.')
  .option('--hosts-list', 'Lists all ssh hosts from current private keys file storage.')
  .option('--disable-password', 'Disables password authentication for the SSH session.')
  .option('--stop', 'Stops the SSH service.')
  .option('--status', 'Checks the status of the SSH service.')
  .description(
    'Manages the local SSH service and Unix accounts. The account bindings of the policy own login keys, sudoers rules and ' +
      'connections: node bin auth users add, then node bin auth reconcile.',
  )
  .action(Underpost.ssh.callback);

// `underpost wireguard` and `underpost haproxy` are two entrypoints onto one
// subsystem: the L3 transport and the gateway in front of it are configured from
// the same deploy state, so they share a single option set and a single action
// rather than drifting into two half-overlapping command surfaces.
const edgeCommandFactory = (name, description) =>
  program
    .command(name)
    .option(
      '--deploy-id <deploy-id>',
      'Deploy IDs whose conf.server.json/conf.instances.json define the routes. ' +
        'Accepts one id or a comma-separated list; defaults to every deploy of dd.routes, ' +
        'because the edge holds one pair of map files for the whole cluster.',
    )
    .option('--interface <name>', 'WireGuard interface name (default: "wg0").')
    .option('--wireguard-install', 'Installs the wireguard-tools, haproxy and iptables host packages.')
    .option(
      '--wireguard-key',
      'Creates the key pair of this machine once and prints its public key. Needs no node document, so a ' +
        'new machine runs it before it enrolls. The private key stays in /etc/wireguard.',
    )
    .option('--wireguard-setup', 'Generates keys, builds the interface config, and applies local network rules.')
    .option('--node-config', 'Writes a node identity under deploy/nodes, named after the machine it describes.')
    .option(
      '--node-name <node-name>',
      'Node record to write; defaults to this hostname, which is what runtime commands resolve their identity by.',
    )
    .option(
      '--node-role <role>',
      'Machine role: hub, control, worker or workstation. A workstation is a WireGuard peer for human ' +
        'work: not a Kubernetes node, not synced or repaired by the fleet, and limited by the hub to the ' +
        'workstation port of fleet peers.',
    )
    .option('--hub-host <ipv4>', 'Static public IPv4 key of the hub topology this node belongs to.')
    .option('--port <port>', 'WireGuard UDP listening port (default: 51820).')
    .option(
      '--cidr <cidr>',
      'Hub interface address on a hub; overlay subnet routed through the hub on every other role.',
    )
    .option(
      '--peer-ip <ip>',
      'Tunnel address used by --peer-add (the lowest free address of the hub network by default) or to update the ' +
        'selected node during setup.',
    )
    .option('--peer-id <peer-id>', 'Topology peer represented by a node identity of any role but hub.')
    .option('--ssh-port <port>', 'For --node-config: the sshd port of the node, when it is not 22.')
    .option(
      '--node-capabilities <list>',
      'For --node-config: the capabilities the node document assigns, which no role holds: baremetal-provisioning ' +
        'makes the machine a MAAS provisioning controller or a boot service, nfs-root-storage makes a worker an NFS ' +
        'target of network-root nodes; none removes them.',
    )
    .option(
      '--provisioning-workflow <profile-id>',
      'With --peer-add --build-conf: also records the node document of the peer with this workflow profile of ' +
        'conf.baremetal.json, the input of its commissioning plan. Needs --node-name and --node-role. ' +
        '"baremetal <node> --maas-reconcile" then records the MAC and the management address MAAS gives.',
    )
    .option(
      '--provisioning-mac <mac-list>',
      'With --provisioning-workflow: the comma-separated MAC addresses of the machine, the wired NIC first. ' +
        'Optional: --maas-reconcile takes the MAC MAAS observes.',
    )
    .option(
      '--provisioning-disk-action <action>',
      'With --provisioning-workflow of an iso-ram profile: wipe-and-install, the explicit approval to wipe and ' +
        'install the disk the plan selects.',
    )
    .option(
      '--provisioning-model <model>',
      'With --provisioning-workflow of a chroot-container profile: the hardware model of the machine, one that the ' +
        'boot adapter of the profile supports.',
    )
    .option(
      '--provisioning-nfs-target <node-id>',
      'With --provisioning-workflow of a chroot-container profile: the worker that stores and exports the NFS root. ' +
        'nfsTargets of conf.baremetal.json must permit it.',
    )
    .option(
      '--provisioning-nfs-mount-point <path>',
      'With --provisioning-nfs-target: the mount point of the storage of that worker.',
    )
    .option(
      '--provisioning-network-mode <mode>',
      'With --provisioning-workflow of a chroot-container profile: how the boot firmware gets its address, dhcp ' +
        '(default) or static.',
    )
    .option('--public-key <key>', 'Public key used by off-host topology authoring or --peer-add.')
    .option(
      '--peer-add <peer-id>',
      'Registers a spoke and applies it to the running hub without a restart. It refuses a key, an address or an ' +
        'allowed IP another peer holds. With --build-conf and no --public-key it records the spoke off-host only.',
    )
    .option('--peer-remove <peer-id>', 'Removes a peer from the selected topology and running hub.')
    .option('--allowed-ips <cidrs>', 'Comma-separated CIDRs routed to the spoke (e.g. "10.0.0.2/32,192.168.10.0/24").')
    .option('--hosts <hosts>', 'Comma-separated hostnames bound to the spoke, overriding instance resolution.')
    .option('--instances <instances>', 'Comma-separated conf.instances.json ids bound to the spoke.')
    .option(
      '--management-host <host>',
      'Stable LAN or management address used to repair this peer when its tunnel address is unavailable.',
    )
    .option('--default', 'Marks the spoke as the fallback for hostnames that match no other binding.')
    .option('--haproxy-setup', 'Installs HAProxy, publishes the current routes, and enables the daemon.')
    .option('--haproxy-sync', 'Recompiles the SNI/Host maps from deploy config and hot-reloads HAProxy.')
    .option(
      '--status',
      'Prints the whole edge context without changing anything: role, interface, tunnel address, ' +
        'public key, daemon states, peers with their bindings and link health, and the resolved routing.',
    )
    .option(
      '--build-conf',
      'Writes only engine-private/deploy/conf.wireguard.json and touches no host state. ' +
        'Combine with --wireguard-setup / --peer-add / --peer-remove to author the topology off-box; ' +
        'alone it normalizes and validates the existing topology.',
    )
    .option(
      '--forward-proxy-server',
      'Ensures the hub HTTP/CONNECT forward proxy runs as the underpost-forward-proxy systemd service, ' +
        'bound to the tunnel address only (default port 1080), and returns. Authenticates every request with ' +
        'FORWARD_PROXY_API_KEY, so spokes can reach the internet through the VPS public address. Idempotent: ' +
        're-running converges on the one service and restarts it only when the unit actually changed.',
    )
    .option(
      '--forward-proxy-listen',
      'Runs the forward proxy listener in the foreground. The underpost-forward-proxy unit that ' +
        '--forward-proxy-server writes starts it.',
    )
    .option(
      '--forward-proxy-server-host <host>',
      'Address the forward proxy binds, overriding the selected hub tunnel address.',
    )
    .option('--forward-proxy-server-port <port>', 'Port the forward proxy binds (default: 1080).')
    .option(
      '--ssh-forward-port <port>',
      'Publishes the default spoke SSH port on this public TCP port of the hub, so CI with no fixed ' +
        'address can reach the cluster node (e.g. 2222). "0" closes it. Stored in hub topology.',
    )
    .option(
      '--sync',
      'Converges every selected node through its executor, as the fleet-sync binding of root there: the pinned ' +
        'engine and engine-private commits, the policy, its confirmation, the host source records and the steps ' +
        'of the node role. The canary runs first; the fleet stops at the first node that fails.',
    )
    .option(
      '--confirm',
      'Renews the policy confirmation of each selected node without a deployment: an account there acts only while ' +
        'the confirmation is fresh enough for the operation (1h sensitive, 24h write, 7d read).',
    )
    .option('--canary <node-name>', 'The node --sync converges first; the others follow only when it succeeds.')
    .option(
      '--console-account <file>',
      'With --sync: gives the console account of the policy, and each administrator the file names, its password on ' +
        'every selected node. One <user>:<SHA-512 crypt hash> line for each account.',
    )
    .option(
      '--nodes <node-names>',
      'Comma-separated node documents --sync, --cmd, --node-exporter and --connect-uri act on. ' +
        'Empty covers every hub and every peer of this node hub.',
    )
    .option(
      '--connect-uri',
      'Prints the SSH command that reaches each node named by --nodes: the account and linked ssh-login key the ' +
        'policy gives this host for the node document and its management address. Empty --nodes lists ' +
        'the whole fleet.',
    )
    .option('--copy', 'Copies the --connect-uri or --wireguard-key output to the clipboard instead of printing it.')
    .option(
      '--cmd <command>',
      'One Underpost CLI invocation (words without the program name, e.g. "auth whoami") to send to the executor of ' +
        'each selected node. Each node decides it for the fleet-sync binding, which never runs a root-only operation ' +
        'such as auth reconcile.',
    )
    .option(
      '--node-exporter',
      'Provisions the host metrics collector as a systemd service on the selected hubs and hypervisors, bound to ' +
        'their tunnel address, so machines outside the cluster report hardware metrics like every cluster node.',
    )
    .option(
      '--node-exporter-host <address>',
      'With --node-exporter: installs the collector on this node, bound to this tunnel address.',
    )
    .option(
      '--repo-engine <repo>',
      'The private control-plane source --sync pulls from, as owner/repo or a clone URL. Defaults to ' +
        'engine-control-private of the configured account; no other repository is accepted.',
    )
    .option(
      '--repo-engine-private <repo>',
      'The private configuration --sync pulls from, as owner/repo or a clone URL. Defaults to engine-private of ' +
        'the configured account; no other repository is accepted.',
    )
    .option(
      '--expect-engine-head <commit>',
      'Required by --sync: the control-plane commit a reviewed publication produced; a tip that moved stops the sync.',
    )
    .option(
      '--expect-engine-private-head <commit>',
      'Required by --sync: the engine-private commit a reviewed publication produced; a tip that moved stops the sync.',
    )
    .option(
      '--branch <branch>',
      'Required by --sync: the one release channel of both private repositories; it must exist on both, and the ' +
        'local engine-private must track it. No branch is inferred.',
    )
    .option(
      '--config-only',
      'With --sync: sends a new engine-private commit with the control plane the fleet runs. The channel and the ' +
        'control-plane commit come from the last fleet sync of this host, and the engine-private commit from its ' +
        'checkout, which must be clean and published. It replaces --branch and both --expect options.',
    )
    .option('--wireguard-start', 'Enables and starts wg-quick@<interface> and the QUIC forward.')
    .option('--wireguard-restart', 'Restarts wg-quick@<interface> and restores the hub QUIC forward.')
    .option('--wireguard-stop', 'Tears down the interface and removes its transient packet rules.')
    .option('--check', 'Waits for an active interface and a fresh handshake with its required peer.')
    .option('--check-timeout <seconds>', 'Maximum wait for --check (default: 30).')
    .option('--expected-role <role>', 'Refuses setup/restart/check unless this host has the expected node role.')
    .option('--expected-id <peer-id>', 'Refuses setup/restart/check unless this node represents the expected peer id.')
    .option('--wireguard-reset', 'Removes generated host state, keeping keys, topology and node identity.')
    .option('--wireguard-reinstall', 'Full purge, package reinstall and re-key; updates the selected topology key.')
    .option('--dry-run', 'Prints the files and commands the run would apply, without touching the host.')
    .description(description)
    .action(Underpost.wireguard.callback);

edgeCommandFactory(
  'wireguard',
  'Manages the WireGuard L3 hub-and-spoke transport and the HAProxy edge gateway in front of it.',
);
edgeCommandFactory(
  'haproxy',
  'Manages the HAProxy edge gateway over the WireGuard transport (same subsystem as `underpost wireguard`).',
);

program
  .command('vultr')
  .argument('[deploy-list]', 'A comma-separated list of deployment IDs, logged for attribution.')
  .option('--instance-id <instance-id>', 'Vultr instance id to meter (default: VULTR_INSTANCE_ID).')
  .option('--api-key <api-key>', 'Vultr API key (default: VULTR_API_KEY). Prefer the environment over this flag.')
  .option(
    '--threshold <ratio>',
    'Fraction of the plan quota that triggers the egress block; "0.80" and "80" are both accepted (default: 0.80).',
  )
  .option('--metric <metric>', '"total" (incoming + outgoing, default) or "outgoing" for egress alone.')
  .option('--month <yyyy-mm>', 'Billing month to sum (default: the current UTC month).')
  .option('--all-dates', 'Sum every daily bucket the API returns instead of scoping to one month.')
  .option('--host <ip>', 'Edge VPS to block (default: VULTR_VPS_IP, then DEFAULT_SSH_HOST).')
  .option('--user <user>', 'SSH user on the edge VPS (default: VULTR_SSH_USER, then "underpost-egress").')
  .option(
    '--key-path <path>',
    'SSH private key (default: the projected Secret of the pod, else the account binding of the edge VPS).',
  )
  .option('--port <port>', 'SSH port on the edge VPS (default: VULTR_SSH_PORT, then DEFAULT_SSH_PORT, then 22).')
  .option('--force', 'Re-apply the egress block even if it was already applied for this cycle.')
  .option('--auto-unblock', 'Restore egress automatically once consumption falls back under the threshold.')
  .option('--dry-run', 'Reports the consumption and the action it would take, without touching the edge VPS.')
  .description('Meters the edge VPS bandwidth against its Vultr plan quota and blocks egress before overage accrues.')
  .action(Underpost.vultr.callback);

Underpost.namespace
  .options(program.command('sandbox'))
  .argument(
    '<operation>',
    'up: create the Kind cluster when it is missing, provision MongoDB and Valkey when they are missing, and hold ' +
      'their loopback forwards until Ctrl+C; dev: up, then the API, client and path proxy development servers of ' +
      '--deploy-id; status: the identity, session and service checks (JSON); down: stop the session and keep the ' +
      'cluster; reset: stop the session and delete the Kind cluster.',
  )
  .argument('[cluster-name]', 'The Kind cluster of the Development Sandbox.', 'kind')
  .option(
    '--namespace <namespace>',
    'The namespace of the sandbox services; without it, the development section of conf.cluster.json places each one.',
  )
  .option(
    '--reset-mongodb',
    'For reset: also removes the MongoDB data of the cluster from this host. Without it, that data stays and the ' +
      'next up starts on it.',
  )
  .option('--ipfs', 'For up: also provision and expose the IPFS Cluster (API 5001, Cluster API 9094, gateway 8080).')
  .option('--deploy-id <deploy-id>', 'For dev: the deployment (default dd-default).')
  .option('--sub-conf <sub-conf>', 'For dev: the server sub-configuration (default local).')
  .option('--host <host>', 'For dev: the host (default default.net).')
  .option('--path <path>', 'For dev: the route path (default /).')
  .option('--client-host-port <host:port>', 'For dev: the client development server (default localhost:4004).')
  .option('--conf-server-path <file>', 'For dev: writes the sub-configuration of --host and --path from this conf.')
  .option('--dev-proxy-port-offset <offset>', 'For dev: writes DEV_PROXY_PORT_OFFSET to the development env file.')
  .option('--tls', 'For dev: serves the path proxy over TLS.')
  .description(
    'The Development Sandbox: a local Kind cluster with MongoDB and Valkey, exposed on 127.0.0.1. Only reset removes ' +
      'a cluster or data, and nothing stops a process the sandbox did not start.',
  )
  .action(Underpost.sandbox.callback);

Underpost.namespace
  .options(program.command('namespace'))
  .argument(
    '<operation>',
    'target: the cluster target (environment, context, kubeconfig, runtime, profile) against the live cluster, the ' +
      'identity to declare in environments.<env>.cluster and what refuses a change (exit 3 when refused); ' +
      'status: the cluster, the placement, the state of each resource and endpoint, the blockers and the next command; ' +
      'resolve: the namespace, node, context and source of each placed resource; env: shell assignments for deploy ' +
      'scripts; profile list, profile show ' +
      '<profile>: the placement profiles; nodes, nodes audit: the node groups against the node records and the ' +
      'cluster; nodes identify <record>: record the Kubernetes node and the architecture of a node record; ' +
      'nodes assign <record>, nodes unassign <record>: add a node record to the --group of the environment, or take it out; ' +
      'audit: compare the cluster and the deployment endpoints with the placement (exit 3 on an error); ' +
      'capture: save a read-only, sanitized record of the live cluster; adopt: the placement a capture observes, ' +
      'written with --write-config; plan: plan the migration from a capture to --target; migrate: recreate each unit ' +
      'of a plan in its destination, or one --resource; reconcile: create and label the missing namespaces Underpost owns; repair: reconcile, and suspend the ' +
      'duplicate CronJobs outside the operations namespace. Every change is a server dry run unless --apply.',
  )
  .argument(
    '[action]',
    'For resolve: one placed resource; for profile: list or show; for nodes: audit, identify, assign or unassign.',
  )
  .argument(
    '[name]',
    'For profile show: a profile; for nodes identify, assign and unassign: a node record of engine-private/deploy/nodes.',
  )
  .option('--namespace <namespace>', 'The legacy namespace override of the workloads.')
  .option(
    '--deploy-id <deploy-id>',
    'For resolve and env: the deployment whose workloads to place, which a migration can move alone.',
  )
  .option('--dev', 'Reads the development section of engine-private/deploy/conf.cluster.json.')
  .option('--env <env>', 'Reads the section of this environment: production, development or test.')
  .option('--json', 'Prints JSON.')
  .option('--capture <id>', 'For adopt and plan: a capture id, or latest (the default).')
  .option('--map <resource=namespace,...>', 'For adopt: the namespace of a resource that runs in more than one.')
  .option('--write-config', 'For adopt: write the section to conf.cluster.json, after a backup of the file.')
  .option('--target <target>', 'For plan: recommended (the default), legacy, another profile or configured.')
  .option('--kubernetes-node <node>', 'For nodes identify: the Kubernetes node of the record.')
  .option('--group <group>', 'For nodes assign and unassign: the node group, for example workers.')
  .option('--plan <id>', 'For migrate: a plan id, or latest (the default).')
  .option(
    '--resource <unit>',
    'For migrate: the one unit to run, for example datastores/mongodb, workloads/dd-core or platform.',
  )
  .option('--list', 'For migrate: the units of the plan in execution order, with their status.')
  .option('--status', 'For migrate: the plan, what each unit deletes, keeps and installs, and its journal.')
  .option(
    '--verify',
    'For migrate: the status of each unit, or of --resource, and its source cleanup, from the live cluster.',
  )
  .option('--resume', 'For migrate: run each unit a run left in progress.')
  .option(
    '--confirm-destructive',
    'For migrate: accept that a unit deletes or discards data. Underpost backs up, copies and restores none.',
  )
  .option('--dry-run', 'Previews each change, the adoption, or the next operation of each unit. The default.')
  .option(
    '--apply',
    'For reconcile, repair and migrate: make the changes, then verify them; for nodes identify: write the record; ' +
      'for nodes assign and unassign: write conf.cluster.json, after a backup of the file.',
  )
  .description(
    'Kubernetes placement from engine-private/deploy/conf.cluster.json: the context, the DNS domain and the namespace ' +
      'of each resource, the live cluster against it, and its migration. Capture is not a backup. Only migrate ' +
      'moves a resource: it deletes the source installation, installs it again in its destination and restarts its ' +
      'consumers, one unit at a time; until a unit is ready in its destination every command reaches its source. ' +
      'Nothing here deletes a namespace or rewrites an environment file.',
  )
  .action(Underpost.namespace.callback);

// The operational domains of the routing share one selector surface.
const routingCommandFactory = (name) =>
  Underpost.namespace
    .options(program.command(name))
    .option('--env <env>', 'The environment: production (the default), development or test. A change needs it.')
    .option('--deploy-id <deploy-ids>', 'Comma-separated deployments of dd.routes: each host each one declares.')
    .option('--host <hosts>', 'Comma-separated hosts, each with the one deployment that declares it.')
    .option('--all', 'For a change: every deployment of dd.routes.')
    .option('--dry-run', 'Previews each change as a server dry run. The default.')
    .option('--apply', 'Makes the changes, then reads the cluster again to verify them.')
    .option('--json', 'Prints JSON.');

routingCommandFactory('tls')
  .argument(
    '<operation>',
    'status: the TLS mode, the issuer and the state of each host; audit: the findings (exit 3 on an error); ' +
      'reconcile: the issuer, the TLS Secret and the Certificate of each host; renew: issue the certificate of ' +
      'each --host again; issuer: the ACME ClusterIssuer.',
  )
  .argument('[action]', 'For issuer: status (the default) or reconcile.')
  .description(
    'TLS lifecycle: the ACME ClusterIssuer, the cert-manager Certificates, the TLS Secrets and self-signed TLS of ' +
      'the hosts the deployments declare. environments.<env>.tls of conf.cluster.json sets the mode. It never ' +
      'deletes a Certificate or a TLS Secret to renew it, and never changes a workload.',
  )
  .action(Underpost.tls.callback);

routingCommandFactory('ingress')
  .argument(
    '<operation>',
    'status: the routing object of each deployment and the listeners and routes of each host; audit: the ' +
      'findings (exit 3 on an error); reconcile: remove the stale routing of the deployments; gateway: whether the ' +
      'Gateway API data plane serves (exit 3 when not); refresh: the shared host-network ingress, with --apply; ' +
      'hosts: the /etc/hosts entries of the hosts, written with --apply.',
  )
  .option('--ingress-node <node-name>', 'For refresh: the node of the shared host-network ingress.')
  .description(
    'Routing: which deployment declares each host, the Gateway or HTTPProxy that serves it, and the routing objects ' +
      'a deployment leaves where it no longer runs. It never removes a shared object or one it cannot prove it owns.',
  )
  .action(Underpost.ingress.callback);

Underpost.namespace
  .options(program.command('run'))
  .argument('<runner-id>', `The runner ID to run. Options: ${Underpost.run.RUNNERS}.`)
  .argument('[path]', 'The input value, identifier, or path for the operation.')
  .option(
    '--cmd <command-list>',
    'For sync: the container command; for deploy-job: the comma-separated container command.',
  )
  .option('--args <lines>', 'For deploy-job: the comma-separated script lines the command runs.')
  .option('--dev', 'Refused: every runner names its environment with --env.')
  .option(
    '--env <environment>',
    'The environment of the target: production, development or test (deploy-state, promote, instance-promote, ' +
      'sync, instance). For template-deploy: validation, development or production: where a deployment applies.',
  )
  .option('--build', 'For instance-build-manifest: builds the image of the project and loads it into the cluster.')
  .option(
    '--replicas <replicas>',
    'Pods of each workload. sync keeps the count of the colour that serves without it; instance needs it; ' +
      'promote takes none.',
  )
  .option('--pod-name <pod-name>', 'Optional: Specifies the pod name for execution.')
  .option('--node-name <node-name>', 'Optional: Specifies the node name for execution.')
  .option(
    '--ssh-key-path <path>',
    'Optional: replaces the registered SSH key of each remote workload node, for volume shipping, image releases and pre-pulls.',
  )
  .option(
    '--expose-container-ports <ports>',
    'Comma-separated Service/container ports; multiple matched resources consume values by resource index.',
  )
  .option(
    '--expose-host-ports <ports>',
    'Comma-separated host ports paired with container ports by resource/port index.',
  )
  .option('--local-proxy', 'Starts the development path proxy after the expose runner creates its port-forwards.')
  .option('--etc-hosts', 'Enables etc-hosts context for the runner execution.')
  .option('--volume-host-path <volume-host-path>', 'Optional: Specifies the volume host path for test execution.')
  .option('--volume-mount-path <volume-mount-path>', 'Optional: Specifies the volume mount path for test execution.')
  .option('--volume-type <volume-type>', 'Optional: Specifies the volume type for test execution.')
  .option('--image-name <image-name>', 'Optional: Specifies the image name for test execution.')
  .option(
    '--source-revision <sha>',
    'For instance: run the image released for this exact source revision, by digest (CI image latest, or a build from --build-path).',
  )
  .option('--build-path <dir>', 'For instance with --source-revision: build that image from this checkout on the host.')
  .option('--image <image>', 'Container image a development sync or a deploy runs. A deployment names its own.')
  .option('--runtime-image <name>', 'Refused: the catalog of each deployment declares the datastores of cluster.')
  .option('--versions <deployment-versions>', 'Refused: sync and cluster deploy the colour their plan selects.')
  .option('--container-name <container-name>', 'Optional: Specifies the container name for test execution.')
  .option('--namespace <namespace>', 'Optional: Specifies the namespace for test execution.')
  .option('--tty', 'Enables TTY for the container in deploy-job.')
  .option('--stdin', 'Keeps STDIN open for the container in deploy-job.')
  .option('--restart-policy <policy>', 'Sets the restart policy for the job in deploy-job.')
  .option('--runtime-class-name <name>', 'Sets the runtime class name for the job in deploy-job.')
  .option('--image-pull-policy <policy>', 'Sets the image pull policy for the job in deploy-job.')
  .option('--api-version <version>', 'Sets the API version for the job manifest in deploy-job.')
  .option(
    '--labels <labels>',
    'Optional: Specifies a comma-separated list of key-value pairs for labels (e.g., "app=my-app,env=prod").',
  )
  .option('--claim-name <name>', 'Optional: Specifies the claim name for volume mounting in deploy-job.')
  .option(
    '--kind-type <kind-type>',
    'Specifies the kind of Kubernetes resource (e.g., Job, Deployment) for deploy-job.',
  )
  .option('--force', 'Forces operation, overriding any warnings or conflicts.')
  .option('--tls', 'Enables TLS for the runner execution.')
  .option(
    '--reset',
    'For cluster: plans the removal of the cluster runtime of this host; it runs no data operation and takes ' +
      '--confirm-reset. For instance-build-manifest --build: removes the earlier image first.',
  )
  .option(
    '--confirm-reset <token>',
    'For cluster --reset: the token of the cluster and plan the reset removes; --dry-run prints it.',
  )
  .option('--allow-production-reset', 'For cluster --reset: the second approval a production reset needs.')
  .option('--host-network', 'Enables host network mode for the runner execution.')
  .option('--requests-memory <requests-memory>', 'Requests memory limit for the runner execution.')
  .option('--requests-cpu <requests-cpu>', 'Requests CPU limit for the runner execution.')
  .option('--limits-memory <limits-memory>', 'Sets memory limit for the runner execution.')
  .option('--limits-cpu <limits-cpu>', 'Sets CPU limit for the runner execution.')
  .option(
    '--resource-template-id <resource-template-id >',
    'Specifies a resource template ID for the runner execution.',
  )
  .option(
    '--expose',
    'For instance: prints the hosts of the instances and deploys nothing. The expose runner does not take it.',
  )
  .option(
    '--cmd-cron-jobs <cmd-cron-jobs>',
    'For sync: the pre-script commands each CronJob runs before its jobs (passed to cron --setup-start as --cmd).',
  )
  .option(
    '--deploy-id-cron-jobs <deploy-id-cron-jobs>',
    'Cron deploy-id to set up during sync; defaults to dd.cron, "none" skips cron setup entirely.',
  )
  .option('--timezone <timezone>', 'Sets the timezone for the runner execution.')
  .option('--kubeadm', 'Sets the kubeadm cluster context for the runner execution.')
  .option('--k3s', 'Sets the k3s cluster context for the runner execution.')
  .option('--kind', 'Sets the kind cluster context for the runner execution.')
  .option(
    '--traffic <traffic>',
    'Blue/green colour. promote and instance-promote route to it and never select one; instance deploys it, and ' +
      'without it deploys the colour that takes no traffic.',
  )
  .option('--git-clean', 'Runs git clean on volume mount paths before copying.')
  .option(
    '--deploy-id <deploy-id>',
    'The runtime deployment the runner acts on, such as dd-core. It is never a repository or a configuration id.',
  )
  .option('--hosts <hosts>', 'Comma-separated list of hosts for the runner execution.')
  .option('--instance-id <instance-id>', 'Sets instance id context for the runner execution.')
  .option(
    '--timeout-response <duration>',
    'Sets HTTPProxy per-route response timeout (e.g., "1s", "300ms", "infinity").',
  )
  .option('--timeout-idle <duration>', 'Sets HTTPProxy per-route idle timeout (e.g., "10s", "infinity").')
  .option('--retry-count <count>', 'Sets HTTPProxy per-route retry count (e.g., 3).')
  .option('--retry-per-try-timeout <duration>', 'Sets HTTPProxy retry per-try timeout (e.g., "150ms").')
  .option('--gateway-class <name>', 'GatewayClass name for generated Gateway manifests (default "eg").')
  .option(
    '--disable-http3',
    'Omits the QUIC/HTTP3 listener config and the Alt-Svc advertisement from Gateway API manifests.',
  )
  .option('--quic-port <port>', 'UDP port advertised for QUIC/HTTP3 in generated Gateway API manifests (default 443).')
  .option(
    '--repo-engine-private <repo>',
    'Private configuration repository the pull runner checks out, as owner/repo or a clone URL. ' +
      'Defaults to the private repo derived from the engine source.',
  )
  .option(
    '--branch <branch>',
    'For pull: the branch both checkouts land on. Defaults to the default branch of each repository. For ssh-deploy ' +
      'and template-deploy --cd: the release channel the plan pins (default: main).',
  )
  .option(
    '--deployment <deployment-id>',
    'For sync, instance, promote and instance-promote: the deployment descriptor the workload or instance family ' +
      'runs, with its image digest, immutable configuration and colours. A production target needs one.',
  )
  .option('--logs', 'Streams logs during the runner execution.')
  .option('--monitor-status <status>', 'Sets the status to monitor for pod/resource (default: "Running").')
  .option(
    '--monitor-status-kind-type <kind-type>',
    'Sets the Kubernetes resource kind type to monitor (default: "pods").',
  )
  .option(
    '--monitor-status-delta-ms <milliseconds>',
    'Sets the polling interval in milliseconds for status monitoring (default: 1000).',
  )
  .option(
    '--monitor-status-max-attempts <attempts>',
    'Sets the maximum number of status check attempts (default: 600).',
  )
  .option(
    '--dry-run',
    'Preview operations without executing them. For template-deploy and ssh-deploy: prints each push and each ' +
      'dispatch, and sends none. For promote, instance-promote, sync and instance: prints the plan and changes nothing.',
  )
  .option('--json', 'Prints the result as one JSON document on stdout (every runner but expose and deploy-job).')
  .option('--no-probe', 'For get-traffic: prints the cluster inventory and probes no public URL.')
  .option(
    '--probe-concurrency <n>',
    'For get-traffic: public URLs probed at once (default: 8). Each URL is probed once per run.',
  )
  .option('--probe-timeout <seconds>', 'For get-traffic: limit of each public probe, redirects included (default: 12).')
  .option(
    '--probe-budget <seconds>',
    'For get-traffic: limit of the whole probe phase; the probes it stops show as over-budget (default: 0, none).',
  )
  .option(
    '--max-probes <n>',
    'For get-traffic: probes at most this many URLs and reports the rest as skipped (default: 0, every URL).',
  )
  .option(
    '--from-n-commit <n>',
    'For template-deploy: the number of latest commits the change summary covers (default: 1).',
  )
  .option(
    '--host-aliases <host-aliases>',
    'Adds entries to the Pod /etc/hosts via hostAliases. ' +
      'Format: semicolon-separated entries of "ip=hostname1,hostname2" ' +
      '(e.g., "127.0.0.1=foo.local,bar.local;10.1.2.3=foo.remote,bar.remote").',
  )
  .option(
    '--skip-full-build',
    'For sync: the container restores the client bundle of the release and builds no client.',
  )
  .option(
    '--pull-bundle',
    'Explicitly download the pre-built client bundle from Cloudinary inside the container (supported by: sync). Use together with --skip-full-build.',
  )
  .option(
    '--cd',
    'For template-deploy: after the build of its engine, the CD of --deploy-id asks the control node for the plan of ' +
      'a private release. Without it the pipeline requests no CD.',
  )
  .option(
    '--sync',
    'For deploy-state: checks the target for the sync-and-deploy operation, which pins the approved source and ' +
      'configuration, reconciles them on the target, then deploys. Not with --init.',
  )
  .option(
    '--init',
    'For sync and deploy-state: the init operation, the first deployment of a target that has none. ' +
      'Not with --sync. Without --sync and --init, deploy-state checks the deploy operation.',
  )
  .option(
    '--pr',
    'For template-deploy: publishes the checked out development branch and opens or updates its pull request into ' +
      'the default branch, and dispatches no workflow. Needs --issue; --force replaces a diverged branch with a lease.',
  )
  .option(
    '--issue <reference>',
    'For template-deploy --pr: the open Issue the development records: 123, owner/repo#123 or its URL.',
  )
  .option(
    '--keep-issue-open',
    'For template-deploy --pr: the pull request references the Issue (Refs) instead of closing it at the merge (Closes).',
  )
  .option(
    '--plan',
    'For template-deploy: reads every input and stores only the lifecycle plan record, with the dry-run validation ' +
      'of the package, image and deployment layers; pushes, publishes and deploys nothing.',
  )
  .option(
    '--execute',
    'For template-deploy: runs the local stages of a stored plan (--plan-id) into a run directory. A signal stops the ' +
      'stage that runs and its child processes; a run that skips a requested stage is not a release.',
  )
  .option(
    '--deploy-plan',
    'For template-deploy: the deployment stage of a stored plan. It checks a validation deployment of one deploy id ' +
      '(--plan-id, --deploy-id) and applies nothing. It selects no deployment operation.',
  )
  .option('--plan-id <plan-id>', 'For template-deploy --execute and --deploy-plan: the plan id.')
  .option(
    '--channel <channel>',
    'For template-deploy --plan: the source channel, public or private: where sources and configuration come from. ' +
      'It never selects a registry or a package visibility (UNDERPOST_PACKAGE_REGISTRY, UNDERPOST_PACKAGE_VISIBILITY) ' +
      'or an environment.',
  )
  .option('--all-configs', 'For template-deploy --plan: every deploy id of the private configuration.')
  .option('--build-images', 'For template-deploy --execute: builds the product images in local container storage.')
  .option(
    '--resume <id>',
    'For template-deploy --execute: runs again each stage of a run that did not succeed, or whose inputs or ' +
      'artifacts changed, and keeps the others. An external stage that stopped while it ran is queried, not repeated. ' +
      'For cluster: the operation of an earlier bootstrap with the same plan; its finished stages do not run again.',
  )
  .option(
    '--rollback',
    'For template-deploy --deploy-plan: names the digest a rollback of --deploy-id returns to: the newest earlier ready one. ' +
      'For promote and instance-promote with --deployment: routes back to the previous colour of the deployment.',
  )
  .option('--all', 'For promote: every deployment of the route table, in place of --deploy-id.')
  .option(
    '--instance-only',
    'For instance and instance-promote: acts on the one instance --instance-id names, not on its family.',
  )
  .option(
    '--render-only',
    'For sync: writes the manifests and the router table of the deployment, and reaches no host and no cluster.',
  )
  .option(
    '--recover',
    'For deploy-state, promote, instance-promote, sync and instance: also starts from an inconsistent target, and ' +
      'closes the operations that stopped when it succeeds. Examine the target first.',
  )
  .option(
    '--apply',
    'For template-deploy --deploy-plan: applies the checked validation deployment and records it. Absent by default.',
  )
  .description(
    'Runs one operation of the deployment lifecycle. Each runner takes the options of its contract only; ' +
      '`--dry-run` prints the plan of a runner that changes a cluster or a host.',
  )
  .action(Underpost.run.callback);

program
  .command('test')
  .argument(
    '[suite]',
    `A comma-separated list of domains or projects to run. Domains: ${testDomainNames().join(', ')}. ` +
      `Projects: ${TEST_PROJECTS.map(({ name }) => name).join(', ')}. Defaults to every project, in order.`,
    '',
  )
  .option('--itc', 'Runs in this execution context instead of dispatching into deployment pods.')
  .option(
    '--changed [base]',
    'Selects the domains the changed sources belong to, against a git ref (default: the working tree).',
  )
  .option('--list', 'Prints the projects a selector resolves to, and exits.')
  .option('--print', 'Prints the resolved selector on stdout and exits, for a CI step to read.')
  .option('--deploy-list <deploy-list>', 'A comma-separated list of deployment IDs to run the suite inside.')
  .option('--grep <pattern>', 'Runs only tests whose name matches the pattern.')
  .option(
    '--product-context <deploy-ids>',
    'Runs the projects of these products too. The checkout must hold each package their catalogs pin; the manifest stays unchanged.',
  )
  .option('--watch', 'Keeps the runner open and re-runs affected suites on change.')
  .option('--no-coverage', 'Skips coverage instrumentation and reporters.')
  .option(
    '--footprint <footprint>',
    `How much of the machine the run can use. One of: ${Object.keys(TEST_FOOTPRINTS).join(', ')}.\n` +
      Object.entries(TEST_FOOTPRINTS)
        .map(([name, { description }]) => `  ${name.padEnd(9)} ${description}`)
        .join('\n'),
  )
  .option('--batch-timeout <minutes>', 'Stops a batch that runs longer than this and records it as timeout.')
  .option('--diagnose', 'Records peak memory and CPU per batch, and logs heap and coverage timings.')
  .option('--allure', 'Writes Allure results for the cluster dashboard alongside the run.')
  .option('--dashboard', 'Applies the Allure dashboard to the cluster and exits.')
  .option('--job', 'Runs the selected suite on the cluster as a Kubernetes Job (requires --image).')
  .option('--image <image>', 'Image carrying the engine and its dependencies, for --job.')
  .option('--node-name <node-name>', 'Pins the --job pod to this node.')
  .option('--host <host>', 'Hostname to route the --dashboard sub-path on.')
  .option('--namespace <namespace>', 'Kubernetes namespace for --dashboard, --job and --deploy-list.')
  .option('--dry-run', 'Renders the --dashboard or --job manifests without applying them.')
  .option('--pod-name <pod-name>', 'Waits for this cluster object to reach --pod-status instead of running tests.')
  .option('--pod-status <pod-status>', 'Status --pod-name waits for (default: "Running").')
  .option('--kind-type <kind-type>', 'Kind --pod-name queries (default: "pods").')
  .description('Runs the test projects locally, inside deployment pods, or as a cluster Job with Allure reporting.')
  .action(Underpost.test.callback);

program
  .command('docker-compose')
  .argument('[target]', 'Optional service name for --logs, --shell, --restart, or --build.')
  .option('--install', 'Install Docker Engine and the Compose v2 plugin on RHEL/Rocky hosts.')
  .option(
    '--reset',
    'Comprehensive teardown (equivalent to cluster --reset): removes all stack containers, the network, named volumes (destroys data), orphans, and generated artifacts.',
  )
  .option('--force', 'Force reinstall (--install), remove volumes (--down), or also drop the env-file (--reset).')
  .option(
    '--deploy-id <deploy-id>',
    "Deployment to run as the app container (default: dd-default). 'dd-default' self-bootstraps a fresh engine; any other id runs the standard 'underpost start' command (mirrors packages/underpost-cli/src/cli/deploy.js).",
  )
  .option(
    '--docker-compose-id <docker-compose-id>',
    'Selects a custom-workflow stack at engine-private/conf/<deploy-id>/docker-compose/<docker-compose-id>/. ' +
      'Its compose.env is operator-owned; docker-compose.yml is rendered from the stack the project declares in the ' +
      'composeStacks hook of its catalog, else used as-is. ' +
      'e.g. --deploy-id dd-shop --docker-compose-id shop.',
  )
  .option('--env <env>', 'Deployment environment of a non-default deploy id or a custom stack (default: development).')
  .option('--generate', 'Render dynamic supporting files (nginx router config, env-file, app-command override).')
  .option('--up', 'Start the full stack detached (regenerates config first).')
  .option('--down', 'Stop and remove containers (and orphans).')
  .option('--volumes', 'With --down, also remove named volumes (destroys persisted data).')
  .option('--restart', 'Restart services (optionally a single [target]).')
  .option('--build', 'With --up rebuild images; alone, rebuilds images with --no-cache.')
  .option('--pull', 'Pull upstream images for all services.')
  .option('--logs', 'Follow logs for all services (optionally a single [target]).')
  .option('--status', 'Show a formatted status table of services.')
  .option('--shell', 'Open an interactive shell in [target] (default: app).')
  .option('--exec <subcommand>', 'General-purpose passthrough docker compose subcommand.')
  .option('--compose-file <path>', 'Path to the compose file (default: docker-compose.yml).')
  .option('--env-file <path>', 'Path to the compose env-file (default: docker/compose.env).')
  .option('--nginx-conf <path>', 'Path to the generated nginx config (default: docker/nginx/default.conf).')
  .description('General-purpose Docker Compose development pipeline (mirrors the Kubernetes dev stack).')
  .action(Underpost.dockerCompose.callback);

program
  .command('lxd')
  .argument(
    '[vm-id]',
    'VM identifier shared by current-VM flags like --vm-create, --vm-delete, --vm-init, --vm-info, and --vm-test.',
  )
  .option('--init', 'Initializes LXD on the current machine via preseed.')
  .option(
    '--reset',
    'Host-safe reset: removes proxy devices, stops/deletes VMs, drops admin-profile and lxdbr0. Does NOT touch the LXD snap or storage pools.',
  )
  .option(
    '--purge',
    'DESTRUCTIVE: gracefully shuts down the LXD daemon (60s timeout), then removes the LXD snap. Combine with --reset to wipe per-VM state first. Safe replacement for the prior aggressive teardown.',
  )
  .option(
    '--shutdown',
    'Pre-host-reboot procedure: gracefully stops every VM and the LXD daemon. Run BEFORE any reboot/poweroff to keep the host bootable.',
  )
  .option(
    '--restore',
    'Symmetric to --shutdown: starts the LXD daemon, waits for it to be responsive, then starts every VM, or on a hypervisor only the VMs of its topology plan. VMs created via admin-profile have boot.autostart=false, so this is the explicit command that brings them back up.',
  )
  .option(
    '--topology-sync',
    'On a hypervisor: brings the VM network and the WireGuard tunnel of each running VM to the synced documents, and reports the VMs that differ from the topology plan. It makes, starts and deletes no VM. A fleet sync runs it.',
  )
  .option('--install', 'Installs the LXD snap.')
  .option('--dev', 'Use local paths instead of the global npm installation.')
  .option('--create-virtual-network', 'Creates the lxdbr0 bridge network.')
  .option('--ipv4-address <cidr>', 'IPv4 address/CIDR for the lxdbr0 bridge network (default: "10.250.250.1/24").')
  .option('--create-admin-profile', 'Creates the admin-profile for VM management.')
  .option('--control', 'Initialize the target VM as a K3s control plane node.')
  .option('--worker', 'Initialize the target VM as a K3s worker node.')
  .option('--vm-create', 'Copy the LXC launch command for the command argument [vm-id] to the clipboard.')
  .option(
    '--vm-delete',
    'SAFELY stop and delete the command argument [vm-id] (removes proxy devices first, then stops, then deletes). Safe to re-run.',
  )
  .option(
    '--vm-init',
    'Bring the command argument [vm-id] up as a K3s node end-to-end: OS base setup, mirror /home/dd/engine into the VM, then the K3s install of its role (use with --control or --worker).',
  )
  .option('--vm-info', 'Display full configuration and status for the command argument [vm-id].')
  .option('--vm-test', 'Run connectivity and health checks on the command argument [vm-id].')
  .option(
    '--vm-sync-engine',
    'Re-copy the host engine source into the command argument [vm-id], overriding whatever is currently there (equivalent to the engine-bootstrap step of --vm-init in isolation).',
  )
  .option('--root-size <gb-size>', 'Root disk size in GiB for --vm-create (default: 32).')
  .option(
    '--join-node <nodes>',
    'Join a K3s worker to a control plane. Standalone format: "workerName,controlName". ' +
      'When used with --vm-init --worker, provide just the control node name for auto-join.',
  )
  .option('--expose <vm-name:ports>', 'Proxy host ports to a VM (e.g., "k3s-control:80,443").')
  .option(
    '--node-port <port>',
    'Customizes the VM-side (connect) port for --expose, so the host listens on the given port but proxies to this NodePort inside the VM (e.g. expose host 27017 -> VM NodePort 32017).',
  )
  .option('--delete-expose <vm-name:ports>', 'Remove proxied ports from a VM (e.g., "k3s-control:80,443").')
  .option(
    '--copy',
    'For two-phase flows that surface a command for the user to execute (e.g. --create-admin-profile phase 1), copy the command to the clipboard instead of printing it to the terminal.',
  )
  .option('--namespace <namespace>', 'Kubernetes namespace context (defaults to "default").')
  .option(
    '--maas-project <project>',
    'The LXD project of all lxc commands. The default is underpost-k3s on a hypervisor, else the current project of the client.',
  )
  .option(
    '--move-to-project',
    'Stop the [vm-id] VM in the default project, move it to --maas-project, then start it. When MAAS tracks that project, its next refresh commissions the VM, and the deletion of its MAAS machine deletes the VM. Requires --maas-project.',
  )
  .description('Manages LXD virtual machines as K3s nodes (control plane or workers).')
  .action((vmId, options) => Underpost.lxd.callback(vmId, options));

program
  .command('baremetal [node-id]')
  .option('--control-server-install', 'Installs the baremetal control server.')
  .option('--control-server-uninstall', 'Uninstalls the baremetal control server.')
  .option('--control-server-restart', 'Restarts the baremetal control server.')
  .option('--control-server-stop', 'Stops the baremetal control server.')
  .option(
    '--control-server-db-install',
    'Installs PostgreSQL 17 on this host for the control server, and reconciles the MAAS role and database from DB_PG_MAAS_*. Idempotent.',
  )
  .option(
    '--control-server-db-status',
    'Reports the control server database: host installation, MAAS role and owner, databases.',
  )
  .option(
    '--control-server-db-tables [database]',
    'Lists the tables of a control server database (default: DB_PG_MAAS_NAME).',
  )
  .option(
    '--control-server-db-drop <database>',
    'Drops the MAAS database and role. The value must repeat the DB_PG_MAAS_NAME database name.',
  )
  .option(
    '--control-server-db-uninstall',
    'Stops the control server database and removes its packages. The data directory stays.',
  )
  .option(
    '--control-server-db-purge-data',
    'With --control-server-db-uninstall: also deletes the data directory, when it holds no database but the MAAS one.',
  )
  .option('--dry-run', 'With a --control-server-db-* option: reports each change without making it.')
  .option(
    '--ipxe-build-iso <iso-path>',
    'For a node of an iso-ram profile, as the root-workstation authority: checks the grants of each party, the ' +
      'cluster of a join and the MAAS reservation of the management address, signs a plan of the node, builds the ' +
      'iPXE ISO that binds the NIC of its MAC with its reserved address and boots only images the authority ' +
      'signed, and sends the plan to its provisioning controller. "." writes ./ipxe-<node-id>.iso.',
  )
  .option('--remove-machines <system-ids>', 'Removes the MAAS machines of the comma-separated system IDs.')
  .option(
    '--network-normalize',
    'Reads the management network of conf.baremetal.json on this host and in MAAS, and the MAAS inventory of the ' +
      'live fleet (node documents and WireGuard peers): prints the gates, the blockers and each MAAS change that ' +
      'converges them. It changes nothing.',
  )
  .option(
    '--apply',
    'With --network-normalize on the MAAS controller, or with --maas-reconcile: reads the state again and runs each ' +
      'change no blocker stops. A live node goes in as a deployed MAAS machine with its reservation, its hardware, ' +
      'its power state, its node document and an onboarding record. A machine record with the status of another ' +
      'lifecycle is replaced. It changes no node, router or firewall; the MAAS controller gets the service that reads ' +
      'the power state. With --config-set or --configure: writes the documents. With ' +
      '--storage-prepare or --infra-reconcile: runs the steps that they show.',
  )
  .option(
    '--configure',
    'As the root-workstation authority: declares a node one time. It derives the deployment policy, the peer and ' +
      'the document of the node, the capabilities of its hosts, its cluster group and the missing grants. It shows ' +
      'the changes; --apply writes them. A second run changes nothing.',
  )
  .option(
    '--workflow <profile>',
    'With --configure: the workflow profile of the node. An iso-ram profile installs a disk, a chroot-container ' +
      'profile gives an NFS root.',
  )
  .option(
    '--host-profile <profile>',
    'With --configure: kubeadm-worker (the default) makes the host a node of the kubeadm cluster. lxd-vms-k3s makes ' +
      'it a hypervisor, whose LXD VMs are the nodes of a K3s cluster and which joins no cluster itself. A second run ' +
      'keeps the profile of the node.',
  )
  .option(
    '--cluster-id <cluster-id>',
    'With --configure of a hypervisor: the K3s cluster of the VMs, production-lxd-k3s by default. The first ' +
      'hypervisor of a cluster gets one server VM, and each other one gets one agent VM that joins it.',
  )
  .option(
    '--vm-role <roles>',
    'With --configure of a hypervisor: the VMs that it has at least, as server and agent, comma-separated: agent for ' +
      'one agent, agent,agent for two. A VM that is declared counts.',
  )
  .option(
    '--vm-remove <names>',
    'With --configure of a hypervisor: takes these agent VMs and their WireGuard peers out of the declaration, ' +
      'separated by commas. A VM that runs stays until --topology-remove names it.',
  )
  .option(
    '--vm-resources <vm=cpus,memoryMiB,diskGiB>',
    'With --configure of a hypervisor: the resources of a VM, separated by a semicolon for more than one: ' +
      '"k3s-worker=4,8192,80". They count for a VM that does not exist yet.',
  )
  .option(
    '--topology-show',
    'For a hypervisor: the declared cluster, network and VMs, the state of its newest signed topology plan with the ' +
      'file of its run log, how the live VMs differ, the nodes of its cluster, and its MAAS VM host. It changes nothing.',
  )
  .option(
    '--topology-plan',
    'For a hypervisor, as the root-workstation authority: checks the declared topology and the capacity of the live ' +
      'host, pins the digest of the VM image, and signs the plan. A plan that holds the topology stays.',
  )
  .option(
    '--topology-reconcile',
    'For a hypervisor: prints --topology-show. --apply runs the stages of the signed plan from the next one of its ' +
      'record: LXD, the VM network, the VMs with their identities, and the K3s cluster. It works in the LXD project ' +
      'underpost-k3s only, changes no VM that exists, and gives MAAS the hypervisor and its VMs to read. The run log ' +
      'keeps the output of each stage. --enroll runs it after the operating system is ready.',
  )
  .option(
    '--cluster-access <node>',
    'For a hypervisor, as the root-workstation authority: gives root of this node the administrator access to the K3s ' +
      'cluster of the hypervisor, over the WireGuard tunnel. The kubeconfig context has the id of the cluster. The ' +
      'control node also gets the access of Prometheus to the LXD metrics of the hypervisor. Run it again once a year: ' +
      'K3s renews its certificate.',
  )
  .option(
    '--topology-remove <names>',
    'With --topology-reconcile --apply: first deletes these VMs and unused volumes of the LXD project underpost-k3s, ' +
      'separated by commas. A declared VM is then made again and joins its cluster. The server VM of a live cluster ' +
      'is refused.',
  )
  .option(
    '--disk-action <action>',
    'With --configure of an iso-ram profile: wipe-and-install, the explicit approval to erase the internal disk.',
  )
  .option(
    '--disk-by-id <path>',
    'With --configure of an iso-ram profile: the /dev/disk/by-id name of the disk to install, for a machine with more ' +
      'than one internal disk. Without it, the installer takes the only internal disk, or it stops.',
  )
  .option(
    '--model <model>',
    'With --configure of an NFS root: the hardware model of the machine, one that the boot adapter supports.',
  )
  .option(
    '--boot-service <node-id>',
    'With --configure of an NFS root: the node that serves TFTP. The policy keeps its present one by default.',
  )
  .option(
    '--tftp-address <ip>',
    'With --configure: the LAN address of the TFTP server, when it is not the management address of its node.',
  )
  .option('--nfs-target <node-id>', 'With --configure: the worker that stores the NFS root and the state of the node.')
  .option(
    '--nfs-primary-disk-mount',
    'With --configure, for the first node of an NFS target: stores the root in /srv/nfs-root on the primary disk of ' +
      'the target, which stays in use. It reads the device and the serial number from the target, and formats nothing.',
  )
  .option(
    '--nfs-device <path>',
    'With --configure and no --nfs-primary-disk-mount: the device of the NFS storage, by a /dev/disk/by-id or ' +
      '/dev/disk/by-uuid name that --storage-inspect shows. Another node of one target gives the storage it has.',
  )
  .option('--nfs-serial <serial>', 'With --nfs-device: the serial number of that disk. The target checks it.')
  .option(
    '--nfs-mount-point <path>',
    'With --nfs-device, or --storage-prepare and --storage-format: the mount point of one storage of the target.',
  )
  .option(
    '--values-file <file>',
    'With --configure --apply: writes NODE, NODE_ADDRESS and MAC to a file of shell variables, and for an NFS root ' +
      'also TARGET, DEVICE, SERIAL, NFS_MOUNT and NFS_NODE_DIRECTORY. Its other lines stay. It refuses the file of ' +
      'another node.',
  )
  .option(
    '--network-mode <mode>',
    'With --configure: how the boot firmware gets its address, dhcp or static. static needs an external DHCP authority.',
  )
  .option('--peer-id <peer-id>', 'With --configure: the WireGuard peer of a new node; its node id by default.')
  .option(
    '--infra-reconcile',
    'For a node with an NFS root: reads the storage and the NFS service of its target, its TFTP server, its network ' +
      'boot and its reserved address, in this order. --apply converges each step and stops at the first one that ' +
      'needs a person. It formats no disk and starts no DHCP server.',
  )
  .option(
    '--storage-inspect',
    'For an NFS target: lists its block devices with their stable names, model, serial number, size, file system, ' +
      'mounts and /etc/fstab entry. With no node: those of this host.',
  )
  .option(
    '--storage-prepare',
    'For an NFS target: shows the steps that put the file system, the mount and the directories of its policy in ' +
      'place. --apply runs them. It formats no disk.',
  )
  .option(
    '--storage-format <serial>',
    'For an NFS target with a disk of its own: --storage-prepare --apply that also formats that disk. The serial ' +
      'number of the disk is the authorization: another value is refused. It erases the disk.',
  )
  .option(
    '--eeprom-config [directory]',
    'For a node whose boot adapter has an EEPROM: writes <node-id>/eeprom-bootstrap in the directory (./artifacts) ' +
      'with the boot configuration of its newest signed plan, the scripts that apply and verify it on Raspberry Pi ' +
      'OS, a manifest and the steps for the operator, and one zip of them all. The machine needs it one time.',
  )
  .option(
    '--onboard <node-id=architecture>',
    'With --network-normalize: adds one live node that has no provisioning section to the inventory, as amd64 or ' +
      'arm64. The plan takes the MAC that MAAS or this host observes at its live address. --apply writes the section.',
  )
  .option(
    '--maas-reconcile',
    'For a node: plans its MAAS machine (deployed=true in service, commission=false in commissioning) and the ' +
      'reservation of its management address. --enroll and --unenroll run it with --apply. The MAC ' +
      'comes from its node document, --provisioning-mac, or the one new MAC MAAS observes while the machine boots ' +
      'from the network. --apply runs the plan and records the MAC, the system id and the address in the node ' +
      'document here. A MAAS controller that is another node takes a typed request of the authority.',
  )
  .option(
    '--provisioning-mac <mac>',
    'With --configure or --maas-reconcile: the MAC of the wired NIC of the machine. After a start with the network ' +
      'cable, MAAS shows it in Machines → Discovered.',
  )
  .option(
    '--config-show',
    'Prints the resolved plan of a node with the source of each value and its digests, and for an NFS root also its ' +
      'paths, its newest signed release and the grants that are missing; with no node, the problems of each node ' +
      'document with a provisioning section.',
  )
  .option('--baremetal-config <file>', 'The deployment policy in place of engine-private/deploy/conf.baremetal.json.')
  .option(
    '--config-set <path=value>',
    'Changes a field of the deployment policy, for example maas/controller=<node-id>; repeat for each field. The ' +
      'path has / between its keys. The value is JSON or plain text, and an empty one removes the field. It refuses ' +
      'a policy that is not valid, and prints the changes; --apply writes them.',
    keyValueOption,
  )
  .option(
    '--commission',
    'From the workstation: starts the session of the newest plan of the node. For an iso-ram node it runs on the ' +
      'provisioning controller: the output streams here and the record comes back. For a chroot-container node it ' +
      'sends the release to the NFS target, which checks and exports it to the one management address of the node, ' +
      'sends the boot files to the boot service, and waits for the MAAS discovery and the NFS mount. Run it again ' +
      'after a stop: it continues.',
  )
  .option(
    '--commissioning-plan <node-id>',
    'As the root-workstation authority: signs the commissioning plan of a node from its node document, its ' +
      'WireGuard peer, its cluster group, the verified policy and the pinned pair (--branch, --expect-engine-head, ' +
      '--expect-engine-private-head). A join is checked against the cluster first. It prints the plan directory.',
  )
  .option(
    '--controller-key [key]',
    'With --commissioning-plan or --ipxe-build-iso: the public key line of the controller; the MAAS controller ' +
      'node gives it by default. Alone, on the control node: prints the controller key of this host, made once.',
  )
  .option(
    '--commissioning-medium <directory>',
    'As the authority: builds medium.iso beside a plan directory from the pinned Rocky boot ISO with mkksiso, and ' +
      'sends the plan to the MAAS controller node. The medium carries the kickstart, the installer library, the ' +
      'signer, the signed plan and the session token.',
  )
  .option(
    '--boot-iso <file>',
    'With --commissioning-medium or --ipxe-build-iso: a local copy of the boot ISO; its SHA-256 is checked.',
  )
  .option('--plan <directory>', 'With --commission: the signed plan directory; the newest plan of the node by default.')
  .option(
    '--management-ip <ip>',
    'With --configure or --maas-reconcile: the management address to reserve for the node, in the reservation pool ' +
      'of conf.baremetal.json. Without it, MAAS gives the first free address of the pool.',
  )
  .option(
    '--without-cluster',
    'With --ipxe-build-iso or --commissioning-plan: an OS and network test with no Kubernetes membership. Its ' +
      'report is ready-without-cluster, never a worker.',
  )
  .option(
    '--commissioning-status [directory]',
    'Prints the recovery status of the newest plan of a node, or of a plan directory: the last complete stage, the ' +
      'host and the request of the next one, whether a retry is safe, and the command that continues. For an NFS root ' +
      'also its NFS target, its boot service, its state, and the evidence and the releases of each one.',
  )
  .option(
    '--console-account <file>',
    'With --commissioning-plan, --ipxe-build-iso or --nfs-build: a file with one <user>:<SHA-512 crypt hash> line for ' +
      'each console login. An administrator of the node in it needs no password prompt; another user has no privilege.',
  )
  .option(
    '--controller-address <ip>',
    'With --commissioning-plan or --ipxe-build-iso: the address the target reaches its provisioning controller at; ' +
      'by default the management address of the controller, or its one address in the management subnet.',
  )
  .option(
    '--authority-address <ip>',
    'With --commissioning-plan: the address the authority enrolls the node from; the management address of this ' +
      'node by default.',
  )
  .option(
    '--plan-lifetime <hours>',
    'With --commissioning-plan, --ipxe-build-iso or --nfs-build: the hours the plan is valid (24, at most 168).',
  )
  .option(
    '--enroll [directory]',
    'As the root-workstation authority: enrolls a node with its newest plan, or with a plan directory. It takes the record of the MAAS ' +
      'controller node, passes each authority stage of the workflow type, and stops at the first one that waits. Run ' +
      'it again at any time: it continues from the live state of the node.',
  )
  .option(
    '--unenroll [directory]',
    'As the root-workstation authority: takes the worker of the newest plan of a node, or of a plan directory, out of ' +
      'its cluster and resets its kubeadm state, only when it runs no workload. --enroll joins it again.',
  )
  .option(
    '--approve-hub-change',
    'With --enroll or --topology-reconcile --apply: writes the WireGuard key that the node or each VM made to its peer ' +
      'in conf.wireguard.json.',
  )
  .option(
    '--master-key <file>',
    'With --commissioning-plan, --ipxe-build-iso, --nfs-build, --topology-plan, --topology-reconcile or --enroll: the ' +
      'master key that signs the plan, the release manifest or the final report.',
  )
  .option('--repo-engine <repo>', 'With --commissioning-plan or --enroll: the private control-plane source.')
  .option('--repo-engine-private <repo>', 'With --commissioning-plan or --enroll: the private configuration.')
  .option(
    '--expect-engine-head <commit>',
    'With --commissioning-plan, --ipxe-build-iso, --nfs-build or --enroll: the pinned control-plane commit; the ' +
      'commit of the last fleet sync of this host by default.',
  )
  .option(
    '--expect-engine-private-head <commit>',
    'With --commissioning-plan, --ipxe-build-iso, --nfs-build or --enroll: the pinned engine-private commit; the ' +
      'commit of the last fleet sync of this host by default.',
  )
  .option(
    '--branch <branch>',
    'With --commissioning-plan, --ipxe-build-iso, --nfs-build or --enroll: the release channel of both private ' +
      'repositories; the channel of the last fleet sync of this host by default.',
  )
  .option(
    '--bootstrap-http-server-port <port>',
    'With --commissioning-plan or --ipxe-build-iso: the port of the HTTP server of the provisioning controller; ' +
      'maas.bootstrapHttpServerPort of conf.baremetal.json by default.',
  )
  .option(
    '--nfs-build',
    'For a node of a chroot-container profile, as the root-workstation authority: checks the grants of each party, ' +
      'the cluster of a join, the MAAS reservation of its address, its NFS target and its boot service, asks for the ' +
      'console password of each administrator, builds a new ' +
      'release of the NFS root of the node here from the pinned image and repositories, through QEMU on another ' +
      'architecture, and signs its manifest and the plan that brings it to its hosts. It publishes nothing.',
  )
  .option(
    '--nfs-rollback <release-id>',
    'For a node of a chroot-container profile, as the root-workstation authority: exports a release its NFS target ' +
      'retains and makes the boot service boot it. The state of the node stays, and a release that needs another ' +
      'state layout is refused. Restart the node after it. ' +
      '--commissioning-status shows the retained releases.',
  )
  .option(
    '--nfs-target-setup',
    'On a node with the nfs-root-storage capability: installs the NFS server and its NFSv3 configuration, and starts ' +
      'it at boot. It exports nothing. The fleet sync of the node runs it.',
  )
  .option(
    '--nfs-sh',
    'For a node of a chroot-container profile: copies the chroot command of its last release build on this host to ' +
      'the clipboard.',
  )
  .option(
    '--rocky-tools-test',
    'For a node of a chroot-container profile: prints what its last release build on this host holds. A change to it ' +
      'changes no published release: build a new one.',
  )
  .option('--logs <log-id>', 'Displays the logs of the MAAS DHCP server: dhcp, dhcp-lease or dhcp-lan.')
  .option('--dev', 'Sets the development context environment for baremetal operations.')
  .option('--ls', 'Lists available boot resources and machines.')
  .description(
    'Manages the MAAS control server of this host, its management network and MAAS inventory, and the nodes of ' +
      'two Rocky Linux 9 workflow profiles, both through the signed commissioning lifecycle that enrolls the node ' +
      'as a WireGuard peer and a kubeadm worker: iso-ram installs a disk; chroot-container boots a node-specific ' +
      'NFS root over TFTP, with its identity and data on the NFS target and no local disk.',
  )
  .action(Underpost.baremetal.callback);

const contractCommand = program
  .command('contract')
  .description(
    'The machine contract of this CLI: its name, its major version and its capabilities. Another program reads it ' +
      'before it runs a capability.',
  )
  .option('--json', 'Prints the contract as one JSON document.')
  .action((options) =>
    Underpost.contract.print(
      options,
      program.commands.map((command) => command.name()),
    ),
  );

contractCommand
  .command('run')
  .argument('<capability>', 'The capability to run: one name of `underpost contract`.')
  .description(
    'Runs one capability of the contract: reads one JSON request on stdin ({ schemaVersion: 1, requestId, ' +
      'capability, input }), prints one JSON envelope on stdout ({ schemaVersion, requestId, ok, capability, data } ' +
      'or { ..., ok: false, error: { code, message } }) and logs on stderr. Exit code 0 is success, 1 a capability ' +
      'that failed, 2 a request refused before it ran. It ends when its caller ends.',
  )
  .option('--input <json>', 'The input of the capability alone, instead of a request on stdin.')
  .option('--major <major>', 'The contract major the caller supports: another major is refused before it runs.')
  .action((capability, options) => Underpost.contract.runCommand(capability, options));

program
  .command('package')
  .argument(
    '[deploy-id]',
    'Deploy id, or a comma-separated list, to act on. --install needs one; --sync takes every deploy id of the private ' +
      'configuration tree by default.',
  )
  .option('--sync', 'Regenerates each deploy manifest from the engine manifest and the deploy catalog (default).')
  .option(
    '--install',
    'Installs the dependencies that the catalogs of the named deploys pin into this checkout, in one npm run: for a ' +
      'development checkout.',
  )
  .option('--rename <name>', "Renames this checkout's package, in its manifest and its lockfile.")
  .option('--set-repo <owner/repo>', "Points this checkout's package at a repository.")
  .option('--dry-run', 'For --sync: resolves the manifests without writing them.')
  .option(
    '--dependency-inventory',
    'Prints the ownership evidence of every dependency: the import groups that reach it (cli-startup, ' +
      'cli-command, client-build, app-runtime, browser, service-worker, product), its importers, the client ' +
      'configurations that copy it, and how the CLI loads it at startup. Reads only.',
  )
  .option(
    '--plan',
    'Prints the exact dependency plan of one deploy id: what its entry points and configuration load, what its ' +
      'client configuration copies, its system tools, and the difference from its generated manifest. Reads only.',
  )
  .option(
    '--lock',
    'With --plan: writes the image manifest and lockfile of each named product (src/projects/<id>/image/) from its ' +
      'complete plan; with no deploy id, of every product whose image has a lockfile. npm resolves the lockfiles ' +
      'without install scripts; nothing else changes.',
  )
  .option(
    '--image-context <dir>',
    'With --plan: writes the build context of the product image into an empty directory: the modules of the plan, ' +
      'the Dockerfile, the locked manifest and image-manifest.json. Refuses a manifest that does not match the plan. An ' +
      'image that serves its routes takes the checkout commit and the repositories of its conf.server.json instead.',
  )
  .option(
    '--boundary <package>',
    'Lists the imports that leave the sources of a package projection (underpost or pwa-builder): what must move ' +
      'with it, become a dependency or load through a workspace contract before the sources move. Reads only.',
  )
  .option(
    '--edges',
    'Lists the import edges between the owners of the checkout (each workspace package, each product, the ' +
      'application and the engine): direction, phase, kind and policy, with the totals by direction. Reads only.',
  )
  .option(
    '--export <package>',
    'Writes the tree of the repository of a package projection outside the checkout: its packages, a root manifest ' +
      'with its lockfile, export.json and a Git repository with no remote and no commit.',
  )
  .option('--out <dir>', 'For --export: an absent or empty directory outside the checkout.')
  .option(
    '--lock-package <package>',
    'Writes the lockfile of a package projection (underpost-runtime, underpost or pwa-builder): npm resolves its ' +
      'manifest alone, with no install script.',
  )
  .option(
    '--application-template <dir>',
    'Writes the application template archive and its manifest (version, digest, project schema, file digests) ' +
      'into a directory: the base application by its allowlist, with no secret, private tree or dependency.',
  )
  .option(
    '--template-version <version>',
    'For --application-template: the template version; the catalog one by default.',
  )
  .option(
    '--stage-cli <dir>',
    'Packs the Underpost CLI package into a directory as underpost-cli.tgz, the archive an image build context ' +
      'carries, and prints its path.',
  )
  .option(
    '--write-manifest <file>',
    'Writes the package manifest of one deploy id under its product identity (the bin map of its catalog) to a ' +
      'file; nothing else changes.',
  )
  .option(
    '--lockfile',
    'With --write-manifest: also writes its package-lock.json beside it, the lockfile an image installs from with ' +
      'npm ci. npm resolves it against the workspace packages and the lockfile of the checkout, with no install script.',
  )
  .option(
    '--runtime-map',
    'Prints the runtime map of the deploy ids (every configured one by default), generated from their catalogs: ' +
      'runtime family, image target, entry points, image lockfile, system tools and artifacts, beside the image ' +
      'the current workload manifests start. Reads only.',
  )
  .option(
    '--switch-plan <dir>',
    'Writes the manifest switch plan of the deploy ids into an absent or empty directory outside the checkout: for ' +
      'each workload manifest, the current one, the one that starts the product image, their diff and the checks. ' +
      'Reads the generated manifests; writes nothing else and applies nothing.',
  )
  .option(
    '--json',
    'With --dependency-inventory, --plan, --boundary, --edges, --export, --stage-cli, --runtime-map or --switch-plan: ' +
      'prints JSON.',
  )
  .description(
    "Generates the package manifests a deploy id owns, from the engine manifest and the deploy's " +
      'product catalog, and installs the dependencies that catalog pins.',
  )
  .action(Underpost.package.callback);

program
  .command('socketsecurity')
  .option(
    '--audit',
    "Audits the checkout (default). Dependency security: segregation, npm audit, the Socket patch scan and, with SOCKET_CLI_API_TOKEN set, the Socket full scan of the dependency manifests. Source code risk: with SOCKET_CLI_API_TOKEN set, the alerts Socket's registry analysis raises on this project's own published package, as refactoring tasks. Writes the JSON and Markdown reports.",
  )
  .option(
    '--ci',
    'Audits, then exits non-zero when the Socket scan fails or violates the organization policy, or a finding the policy does not ignore or monitor remains at --fail-on.',
  )
  .option('--fail-on <severity>', `Severity --ci fails at. One of: ${SEVERITIES.join(', ')}. Defaults to high.`)
  .option(
    '--fix',
    'Runs the remediation pass before the audit: npm audit fix, every available free Socket patch, socket patch ' +
      'apply. Refused over uncommitted changes to package.json, package-lock.json or .socket/manifest.json. The ' +
      'pass stays only when the audit after it passes --fail-on; else those files are restored.',
  )
  .option('--patch-scan', 'Lists the free Socket patches available for the installed packages.')
  .option(
    '--patch-get <identifier>',
    'Downloads one patch (UUID, CVE, GHSA or PURL) into .socket/manifest.json and applies it.',
  )
  .option('--patch-apply', 'Applies the patch manifest; the prepare hook. A host without the Socket CLI skips it.')
  .option('--patch-setup', 'Installs the prepare hook in package.json.')
  .option('--out <dir>', 'Report directory (default: security-reports).')
  .option('--dry-run', 'Previews --patch-setup; verifies --patch-apply without writing.')
  .description(
    'Security audit through the Socket.dev free plan: dependency security (advisories, supply chain alerts, ' +
      "free security patches in .socket/manifest.json) and source code risk (alerts on this project's own code).",
  )
  .action(Underpost.socketSecurity.callback);

program
  .command('graphify')
  .argument('[path]', 'The checkout.', '.')
  .option(
    '--out <dir>',
    'The graph directory, relative to the checkout; ENGINE_GRAPH of the workspace catalog by default.',
  )
  .option(
    '--check',
    'Checks the code graph against the work tree, without Graphify and without a write; fails when it is stale.',
  )
  .option('--revision <revision>', 'Checks the code graph that this commit holds, instead of the work tree.')
  .option(
    '--json',
    'Prints the result as one JSON document on stdout; a stale graph is then a result ({"fresh":false}), not a failure.',
  )
  .description(
    'Builds the code graph of a checkout with the pinned Graphify release, code only, and stamps it. The graph ' +
      'directory is --out, else ENGINE_GRAPH of the workspace catalog.',
  )
  .action(Underpost.graphify.callback);

program
  .command('release')
  .argument('[version]', 'The new version string to set (e.g., "3.1.4"). Defaults to current version.')
  .option(
    '--build',
    'Sets the version: tests the template, raises the engine, its npm packages and the ranges between them, the ' +
      'image lockfiles and every versioned file, then rebuilds manifests, configs and references. It discards ' +
      'uncommitted changes first; it commits nothing.',
  )
  .option(
    '--deploy',
    'Deprecated legacy flow: syncs secrets, commits and pushes to remote repositories. It is not the release ' +
      'authority: use `underpost run template-deploy`, whose publication and production stages are gated.',
  )
  .option(
    '--ci-push <deploy-id>',
    'Local equivalent of engine.ci.yml: builds dd-{deploy-id} and pushes to the engine-{deploy-id} repository. ' +
      'Accepts the suffix (e.g., "shop"), "dd-shop", or "engine-shop".',
  )
  .option(
    '--message <message>',
    'Commit message for --ci-push or --pwa-build (defaults to last commit of the engine repository).',
  )
  .option(
    '--pwa-build',
    'Runs the pwa-microservices-template update flow: always re-clones, syncs engine sources, installs, builds, and pushes.',
  )
  .option(
    '--dry-run',
    'For --build: previews version-bump changes (per-file substitution counts) without writing files or running ' +
      'downstream commands. For --generic-target: prints the plan and writes nothing.',
  )
  .option(
    '--mongo-host <host>',
    'For --build: override DB_HOST in the template .env.example for the smoke test (e.g., "192.168.1.82:27017").',
  )
  .option('--mongo-user <user>', 'For --build: override DB_USER in the template .env.example for the smoke test.')
  .option(
    '--mongo-password <password>',
    'For --build: override DB_PASSWORD in the template .env.example for the smoke test.',
  )
  .option(
    '--valkey-host <host>',
    'For --build: override VALKEY_HOST in the template .env.example for the smoke test (e.g., "192.168.1.82").',
  )
  .option('--no-graphify', 'For --build: builds no code graph (see `underpost graphify`).')
  .option(
    '--cli-docs',
    'Regenerates CLI-HELP.md, the served CLI reference and the README command index from the command definitions.',
  )
  .option(
    '--changelog',
    'Writes CHANGELOG.md from the tagged commits ("[scope] subject"): the changes since the last release, then the five latest releases.',
  )
  .option('--changelog-min-version <version>', 'For --changelog: the oldest release section (default: 2.97.1).')
  .option(
    '--change-summary',
    'Prints the change summary the CHANGE_SUMMARY environment variable carries (a dispatch input, or a commit message with its Change-Summary trailer), else the one of the latest commits.',
  )
  .option('--from-n-commit <n>', 'For --change-summary: how many latest commits a new summary covers (default: 1).')
  .option(
    '--since <revision>',
    'For --change-summary: a new summary covers the commits after this revision, as a push names what it brought; ' +
      'a revision HEAD does not hold falls back to --from-n-commit.',
  )
  .option(
    '--fallback <message>',
    'For --change-summary: the only entry of the summary when none is received and the latest commits hold none.',
  )
  .option(
    '--format <format>',
    'For --change-summary: json (to forward), message (to commit: one line per entry, then the trailer) or markdown.',
    'json',
  )
  .option(
    '--github-env',
    'For --change-summary: also append CHANGE_SUMMARY (json) and CHANGE_MESSAGE (message) to the file GITHUB_ENV names.',
  )
  .option('--cluster-manifests', 'Writes the development manifests of every deploy id of dd.routes; reads no cluster.')
  .option(
    '--generic-target <deploy-id>',
    'Writes the CD workflow of a generic target from the template of deploy/lib/generic: create, update or ' +
      'unchanged. It refuses a target whose product owns its workflow or a lifecycle script.',
  )
  .option(
    '--check-workflows',
    'Refuses a CD workflow that breaks the contract of its deployment, a member of the cluster with no workflow ' +
      'and a generic target that owns a lifecycle script.',
  )
  .option(
    '--deployment-inventory',
    'Prints the deployment and CD inventory as JSON: each route, deployment and instance family with its CD ' +
      'workflow, CD identity, executor action, operations and grant scope. It fails on an incomplete inventory.',
  )
  .description(
    'Release helpers of the Underpost CLI: CI pushes, PWA builds, the CLI reference, the changelog and change ' +
      'summaries. --build sets the version of the engine and its npm packages; `underpost run template-deploy` is ' +
      'the release and deployment lifecycle. --deploy is a deprecated legacy flow.',
  )
  .action(async (version, options) => {
    if (options.deploy)
      process.emitWarning(
        'underpost release --deploy is a legacy flow and is removed in the next major version: ' +
          'use underpost run template-deploy (--plan, --execute, --deploy-plan).',
        { type: 'DeprecationWarning', code: 'UNDERPOST_DEP_RELEASE_FLOW' },
      );
    if (options.build) return Underpost.release.build(version, options);
    if (options.deploy) return Underpost.release.deploy(version, options);
    if (options.ciPush) return Underpost.release.ci(options.ciPush, options.message, options);
    if (options.pwaBuild) return Underpost.release.pwa(options.message, options);
    if (options.cliDocs) return Underpost.release.cliDocs(version);
    if (options.changelog) return Underpost.release.changelog(options);
    if (options.changeSummary) return Underpost.release.changeSummary(options);
    if (options.clusterManifests) return Underpost.release.clusterManifests();
    if (options.genericTarget) return Underpost.release.genericTarget(options.genericTarget, options);
    if (options.checkWorkflows) return Underpost.release.checkWorkflows();
    if (options.deploymentInventory) return Underpost.release.deploymentInventory();
    throw new Error(
      'Specify --build, --deploy, --ci-push, --pwa-build, --cli-docs, --changelog, --change-summary, ' +
        '--cluster-manifests, --generic-target, --check-workflows or --deployment-inventory ' +
        '(see underpost release --help)',
    );
  });

program
  .command('source-release')
  .argument(
    '<operation>',
    'repository: the repository of a source channel; job: run a Release Job; workspace: fetch the exact ' +
      'source revision of a release into the release store; prune: remove the release workspaces of the store.',
  )
  .argument(
    '<subject>',
    'The public repository (repository), the release id (job, workspace), or the release to keep (prune).',
  )
  .argument(
    '[command...]',
    'For job, after --: the command line of the product CLI of the deployment. Its catalog must name the command.',
  )
  .option('--channel <channel>', 'For repository: the source channel, public or private.', 'public')
  .option('--deploy-id <deploy-id>', 'For job: the deployment the release belongs to.')
  .option('--image <image>', 'For job: the container image the Job runs.')
  .option('--env <env>', 'For job: the deployment environment.', 'production')
  .option(
    '--scope <scope>',
    'For job: the configuration scope of its Secret, e.g. data-release. Outside production: its `app apply` Secret.',
  )
  .option(
    '--deployment <deployment-id>',
    'For job: the engine deployment whose immutable data-release Secret the Job reads; in production the newest ' +
      'verified one otherwise.',
  )
  .option('--group <group-id>', 'For job: the release group that records the step of the Job.')
  .option('--step <step>', 'For job, with --group: the release step the Job is, e.g. data.runtime-indexes.')
  .option(
    '--domain-origin <domain=origin>',
    'For job: the https origin of a domain API the command reads, e.g. object-layer=https://objectlayer.org. Repeat ' +
      'for each domain.',
    collect,
  )
  .option('--node-name <node-name>', 'For job: pins the Job to the node that holds the release store.')
  .option(
    '--namespace <namespace>',
    'For job: the namespace of the Job; without it, conf.cluster.json places release Jobs.',
  )
  .option(
    '--record <json>',
    'For workspace: what the release is built from, a JSON object that names sourceRepository, which the source is ' +
      'fetched from, and sourceRevision.',
  )
  .option(
    '--private-release <release-id>',
    'For workspace, with --source: the approved private release whose signed plan and acquired checkout give the ' +
      'record and the source, instead of --record.',
  )
  .option('--source <name>', 'For workspace, with --private-release: the product source it opens.')
  .option('--store <path>', 'For job, workspace and prune: the release store path on the node.')
  .option('--timeout <seconds>', 'For job: the deadline of the Job, in seconds.', '3600')
  .option('--image-pull-policy <policy>', 'For job: Always, IfNotPresent or Never.', 'IfNotPresent')
  .option('--dry-run', 'For job: print the Job manifest and run nothing.')
  .description('Source channels, the Release Job and the release store.')
  .action(Underpost.sourceRelease.callback);

program
  .command('deployment')
  .argument(
    '<operation>',
    'plan: create the descriptor of a deployment and print its id (immutable in production, ephemeral elsewhere); ' +
      'build: build its image from a staged context of exact commits, with its SBOM and provenance, and put it on ' +
      'its nodes; record: record a state and what it produced; configure: create the immutable ConfigMaps and ' +
      'Secrets of an immutable deployment, or record the image and start of an ephemeral one; verify: compare the ' +
      'pods with the descriptor; recover: close a deployment whose run stopped, printing its rollback inputs; ' +
      'check-pod: inside a production pod, check its mount, Secret, image and credentials before it starts; ' +
      'show: print a descriptor; rollback-target: print the newest verified deployment; group-plan, group-step, ' +
      'group-check, group-restore-point, group-show, group-recover: the release group of one coordinated release; ' +
      'prune-plan: the read-only retention plan of the immutable objects of a workload; prune-apply: delete the ' +
      'eligible objects of a reviewed plan.',
  )
  .argument(
    '<subject>',
    'The deploy id (plan, show, record, recover, rollback-target, group-plan, group-show, group-recover, prune-*), ' +
      'the deployment id (build, record, configure, verify, recover, show), the release group id (group-*), or the configuration mount (check-pod).',
  )
  .option(
    '--env <env>',
    'For plan, show, record, recover, rollback-target and the group operations: the environment.',
    'production',
  )
  .option('--channel <channel>', 'For plan: the source channel, public or private.', 'private')
  .option('--instances <list>', 'For plan: the instances the deployment carries, comma-separated.')
  .option(
    '--nodes <list>',
    'For plan: the workload nodes, comma-separated; the workload nodes of --release, else those of the placement, ' +
      'by default.',
  )
  .option('--replicas <n>', 'For plan: the replicas its rollout resolved; a later rollout of it keeps the count.')
  .option(
    '--state <state>',
    'For record and verify: the state the deployment moves to. For group-recover: the final state that closes a ' +
      'stopped group by hand; it needs --error.',
  )
  .option('--image <reference>', 'For record: the image reference with its digest, <name>@sha256:<hex>.')
  .option('--node-digests <list>', 'For record: the digest each workload node holds, <node>=sha256:<hex>,...')
  .option(
    '--bundle <reference>',
    'For record: the client bundle reference the pods of a development deployment restore.',
  )
  .option('--content-release <id>', 'For record: the content release the deployment promotes.')
  .option('--colour <colour>', 'For record and verify: the candidate colour.')
  .option('--previous-colour <colour>', 'For record: the colour that served before the deployment.')
  .option(
    '--previous-content-release <id>',
    'For record: the content release that served before the promotion started; a recovery restores it.',
  )
  .option('--error <message>', 'For record and group-recover --state: the reason of the state, stored redacted.')
  .option(
    '--intent <kind>',
    'For record: the side effect about to start, distribute or configure; its completing state records its result.',
  )
  .option('--except <deployment-id>', 'For rollback-target: a deployment that is not its own target.')
  .option('--field <path>', 'For show and group-show: print one value, e.g. sources.workload.commit.')
  .option(
    '--instance <family>',
    'For plan, and for show, record and recover of a deploy id: the instance family of the deployment, e.g. ' +
      'mmo-server.',
  )
  .option('--group <group-id>', 'For plan: the release group the deployment belongs to.')
  .option(
    '--release <release-id>',
    'For plan and group-plan: the signed private release it deploys; its sources and images come from the manifest.',
  )
  .option('--ssh-key-path <path>', 'For build: replaces the registered SSH key of each workload node.')
  .option(
    '--engine-first',
    'For group-plan: no colour of the deploy id serves, so the engine rolls out before its content candidate.',
  )
  .option('--operation <id>', 'For group-plan with --release: the supervised deploy operation the group belongs to.')
  .option(
    '--skip-content-release',
    'For group-plan: the runtime keeps the content release that serves, with its live changes; the group has no ' +
      'content step.',
  )
  .option('--step <step>', 'For group-step: the release step, e.g. engine.built.')
  .option('--begin', 'For group-step: record the intent of the step before its side effect.')
  .option('--done', 'For group-step: record that the step ended.')
  .option('--failed', 'For group-step: record that the step failed; --error says why.')
  .option('--result <list>', 'For group-step: the result of the step, key=value,...; names and digests only.')
  .option(
    '--retention-days <days>',
    'For prune-plan and prune-apply: the retention period; nothing is eligible without it.',
  )
  .option('--plan <digest>', 'For prune-apply: the digest of the reviewed retention plan.')
  .option('--reference <backup>', 'For group-restore-point: the backup that restores the data of the release.')
  .option('--verified-by <operator>', 'For group-restore-point: the operator who verified the restore point.')
  .option('--dry-run', 'For configure: resolve and check, create nothing. For verify: report, record nothing.')
  .description(
    'The deployment descriptors of every environment and the release groups of production deployments, in the ' +
      'lifecycle store. No operation writes to GitHub.',
  )
  .action(Underpost.deployment.callback);

program
  .command('private-release')
  .argument(
    '<operation>',
    'plan: pin every source of a production release from private repositories (unsigned); approve: sign the plan; ' +
      'bundle: write a signed Git bundle of its control-plane source; acquire: read its sources and make its product ' +
      'checkouts on the control host; prepare-context: install the packages of the product commands its deploy runs ' +
      'on the control host, each context in its own sandbox and directory (nothing when the plan needs none); ' +
      'dependencies: resolve its public dependencies and base images through the ' +
      'egress proxy on the build node of the plan (public reads: approve it apart); build: build every image on ' +
      'that build node, then check each archive and sign the manifest here; transfer: send each image to the ' +
      'image-import action of each ' +
      'node of the plan; verify: check signatures, control host, execution contexts and transfers; host-operation: ' +
      'run one product command of the plan in its execution context, for the deploy; deploy: run the ' +
      'release group of the workload on the control node; show: print the release; status: print its stages, ' +
      'operations and release groups, and what resume does next (reads only); follow: print the log of an ' +
      'operation until it ends (reads only); resume: from the workstation, follow an open operation or send the ' +
      'stages the release still needs, never a deploy; cancel: stop an open operation; recover: close its stopped ' +
      'release group; ' +
      'publish-control-plane: publish one reviewed engine commit to a named branch of engine-control-private; the ' +
      'commit need not be in the public engine; builders: rank the build node candidates of a deployment and say ' +
      'what keeps each from building; prune: remove the archives, source packs, checkouts and context trees of the ' +
      'releases of a deployment that no active, rollback or incoming release needs, and the builder layer cache, on this host ' +
      '(the signed records stay); builder-check: print the build node report of this host and ' +
      'fail when it cannot build; builder-setup: install the pinned tools of the build stage on this host (each ' +
      'fleet sync runs it on a node that holds private-release-build); deployer-evidence: print the staging audit policy, or with --audit the ' +
      'deployer Role, admission policy and checks that the staging audit log proves.',
  )
  .argument('[subject]', 'The deploy id (plan, builders and prune) or the release id (every other operation).')
  .option(
    '--workload-node <nodes>',
    'For plan: the nodes that run the pods, comma-separated; every workload node of the production placement by ' +
      'default. The plan keeps them: the images, the pods and the volumes of the release go there. The nodes of the ' +
      'release Jobs take the images too, when the release group runs any.',
  )
  .option('--instances <list>', 'For plan: the instance families the release builds; every family by default.')
  .option(
    '--commit <list>',
    'For plan: an exact commit per source, <source>=<sha>,...; the head of its branch otherwise.',
  )
  .option(
    '--branch <branch>',
    'For plan and publish-control-plane: the branch channel of the private engine sources (control plane, shared ' +
      'configuration, workload source and configuration) instead of main. The plan reads products at the commits ' +
      'of the deployment lock.',
  )
  .option(
    '--profile <profile>',
    'For plan: connected (default: dependencies read through the egress proxy) or offline (no network at build).',
  )
  .option(
    '--build-node <node>',
    'For plan: auto (the eligible node with the most free memory) or the id of an eligible node. The plan keeps it: ' +
      'dependencies and build run there, and this coordinator checks and signs what it returns.',
  )
  .option(
    '--json',
    'For builders, prune and status: print one JSON document. For follow: one JSON line per log chunk with its ' +
      'byte offset, then the result.',
  )
  .option('--operation <id>', 'For follow: the operation, the newest by default. For cancel: the operation to stop.')
  .option('--from <offset>', 'For follow: the byte offset of the log to start from, 0 by default.')
  .option('--active-only', 'For prune: keep the active releases alone; a rollback must build or transfer again.')
  .option(
    '--field <path>',
    'For show: print one value, e.g. checkouts. For builders: print the named fields, e.g. node,eligibility. With ' +
      '--node, for plan, show and approve: print one value of the plan alone on stdout, e.g. releaseId or digest; the ' +
      'progress goes to stderr.',
  )
  .option('--audit <file>', 'For deployer-evidence: the JSON-lines audit log of the staging deploy and recover.')
  .option('--namespace <namespace>', 'For deployer-evidence: the deployment namespace of the deployer.')
  .option(
    '--allow-service-accounts <list>',
    'For deployer-evidence: the ServiceAccounts a release pod may run as, comma-separated.',
  )
  .option('--allow-secrets <list>', 'For deployer-evidence: the Secrets a release pod may mount, comma-separated.')
  .option(
    '--credential <id>',
    'For approve, bundle and build: the linked identity credential that signs, when several are linked.',
  )
  .option(
    '--node <node>',
    'Sends the stage to the private-release runner of this control node, as the root-workstation authority: plan, ' +
      'show, approve, acquire, prepare-context, dependencies, build, transfer and verify. plan needs --branch and --build-node; every ' +
      'other stage needs --deploy-id; approve signs the plan here; each stage after approve needs --expect-plan. ' +
      'deploy and cancel go to root of the control node instead; status and follow need --deploy-id only; resume ' +
      'needs --deploy-id and --expect-plan. Ctrl-C ends the output here, never an operation the node accepted.',
  )
  .option(
    '--restore-point <reference>',
    'For deploy: the verified backup the release group records. Only a group with a step that cannot be undone needs ' +
      'one. No deploy restores it.',
  )
  .option('--restore-point-verified-by <operator>', 'For deploy: the operator who verified the restore point.')
  .option('--replicas <n>', 'For deploy: the pods of each component; --init and --recover need it.')
  .option('--init', 'For deploy: start the first deployment of a target that has none.')
  .option('--recover', 'For deploy: start from a stopped or inconsistent target.')
  .option(
    '--discard-live-changes <release>',
    'For deploy: the active content release whose live changes stop serving, or active for the one the engine serves. ' +
      'Without it, live changes stop the deploy. Needs --discard-reason.',
  )
  .option('--discard-reason <text>', 'For deploy: why the live changes stop serving, in one plain line.')
  .option(
    '--skip-content-release',
    'For deploy: keep the content release that serves, with its live changes: no content candidate and no promotion.',
  )
  .option('--debug', 'For deploy: print every line of each step, here and in the log of the control node.')
  .option('--host-operation <name>', 'For host-operation: the operation of the plan, e.g. validate-domains.')
  .option('--deploy-id <deploy-id>', 'With --node: the deployment of the release.')
  .option('--expect-plan <digest>', 'The plan digest the authority approved: a stage refuses another plan.')
  .option('--plan-document', 'For show: print the exact plan document between markers.')
  .option('--signature <file>', 'For approve: a signature of the plan made on a workstation; - reads stdin.')
  .option('--bundle <file>', 'For acquire: a signed bundle of the control-plane source, instead of its remote.')
  .option('--out <file>', 'For bundle: the bundle file to write.')
  .option(
    '--dry-run',
    'For publish-control-plane: stage, scan and print the receipt; push nothing. For prune: measure, remove nothing.',
  )
  .option('--expect-head <commit>', 'For publish-control-plane: the remote head of the reviewed dry run, or empty.')
  .option(
    '--source-commit <commit>',
    'For publish-control-plane: the engine commit of the reviewed dry run; HEAD must be it. A publication needs it.',
  )
  .option(
    '--receipt <file>',
    'For publish-control-plane: write the receipt to this new file and sign it with the master key.',
  )
  .option('--master-key <file>', 'For publish-control-plane with --receipt: the master key; the linked one otherwise.')
  .description(
    'A private production release: signed plan, private source acquisition, pinned public dependency reads, local ' +
      'build, private transfer and evidence. It never reads a public source repository, pushes, dispatches a ' +
      'workflow or publishes a package or image.',
  )
  .action(Underpost.privateRelease.callback);

const authCommand = program
  .command('auth')
  .description(
    'Authentication and authorization: one signed policy (engine-private/deploy/conf.identity.json) with one ' +
      'root-workstation authority and the account bindings of every other actor: (node, Unix account, one ssh-login ' +
      'key) -> grants (role + scope) -> operations. Every command is decided before its action runs. OpenSSH and ' +
      'sudoers take the bindings of each node (reconcile, which wireguard --sync runs on every node); Kubernetes, ' +
      'GitHub and MAAS keep their own authorization.',
  );

authCommand
  .command('bootstrap')
  .option('--master-node <node-id>', 'The node document of the root workstation, this machine.')
  .option('--master-user <user>', 'The Unix account of the authority: root.', 'root')
  .option('--master-key <file>', 'The master SSH key: a private key, or its .pub with the key in the SSH agent.')
  .option('--confirm-fingerprint <SHA256:...>', 'The fingerprint of the master key, read out of band.')
  .option('--dry-run', 'Prints the checks and the fingerprint to confirm, writes nothing.')
  .description(
    'Creates the trust root once, as root on the root workstation: the policy with its one authority, the trust ' +
      'anchor, the master key link and the applied state. A second authority is refused.',
  )
  .action((options) => Underpost.auth.bootstrap(options));

authCommand
  .command('login')
  .argument('[profile]', 'The profile name.', 'default')
  .option('--key <file>', 'The login key of the binding: a private key, or its .pub with the key in the SSH agent.')
  .option('--ttl <duration>', 'The session lifetime: <n>m, <n>h or <n>d (8h for a human, 1h for a service).')
  .description(
    'Logs in the binding of this Unix account on this node: the login key signs a short-lived session. A revoked ' +
      'key, a changed binding or a new policy revision ends it.',
  )
  .action((profile, options) => Underpost.auth.login(profile, options));

authCommand
  .command('profiles')
  .description('Lists the auth profiles of this user and the selected one.')
  .action(() => Underpost.auth.profiles());

authCommand
  .command('use')
  .argument('<profile>', 'The profile to select.')
  .description('Selects an auth profile of this user.')
  .action((profile) => Underpost.auth.use(profile));

authCommand
  .command('logout')
  .argument('[profile]', 'The profile; the selected one by default.')
  .description('Ends a session of this user.')
  .action((profile) => Underpost.auth.logout(profile));

authCommand
  .command('whoami')
  .description('Prints the actor of this process: principal, node, Unix account, key, grants and policy revision.')
  .action(() => Underpost.auth.whoami());

authCommand
  .command('status')
  .description('Prints the auth state of this host: policy, authority, trust anchor, bindings of each node and links.')
  .action(() => Underpost.auth.status());

authCommand
  .command('doctor')
  .description('Checks the auth state of this host and prints the access that bypasses the policy.')
  .action(() => Underpost.auth.doctor());

authCommand
  .command('check')
  .argument('<operation>', 'An operation id (auth operations list).')
  .option(
    '--scope <dimension=values>',
    'The target: deployIds, environments, instanceIds or nodeIds with comma-separated values. Repeat for each ' +
      'dimension.',
    collect,
  )
  .description('Prints the decision of one operation for this actor and one target. Records nothing.')
  .action((operation, options) => Underpost.auth.check(operation, options));

authCommand
  .command('guard')
  .argument('<cli>', 'The command of a product CLI: a key of the packageBin of its catalog.')
  .argument('[argv...]', 'The command line of the product CLI, after --.')
  .option('--deploy-id <deploy-id>', 'The deployment the command acts on: the target of the decision.')
  .option('--env <env>', 'The environment the command acts on.')
  .description(
    'Decides one command line of a product CLI before it runs: its catalog names the operation. Records the decision; ' +
      'a denial exits non-zero.',
  )
  .action((cli, argv, options) => Underpost.auth.guard(cli, argv, options));

authCommand
  .command('link')
  .argument('<credential>', 'A credential id of the policy.')
  .option('--key <file>', 'A .pub file (through the SSH agent) or the private key file.')
  .option('--dry-run', 'Checks the key, writes nothing.')
  .description('Links a credential of the policy to a local key of this user: a signing key, or a service login key.')
  .action((credential, options) => Underpost.auth.link(credential, options));

const authUsers = authCommand.command('users').description('The principals and their account bindings.');

const policyChangeOptions = (command) =>
  command
    .option('--dry-run', 'Prints the change, writes nothing.')
    .option('--master-key <file>', 'The master key that signs the change, instead of the linked one.');

const bindingOptions = (command) =>
  command
    .option('--node <node-id>', 'The node document of the account binding.')
    .option('--user <unix-user>', 'The Unix account of the binding on that node.');

const grantOptions = (command) =>
  command
    .option('--grant <role>', 'One role of the binding (auth roles list), with its own --scope.')
    .option(
      '--scope <dimension=values>',
      'The scope of --grant: deployIds, environments, instanceIds or nodeIds with comma-separated values. Repeat ' +
        'for each dimension. A grant without a scope grants nothing.',
      collect,
    )
    .option(
      '--privilege <state>',
      'The privilege of the account: none (default, no sudoers rule) or break-glass (a password-checked unrestricted sudoers rule).',
    )
    .option(
      '--executor-actions <actions>',
      'For a service binding: the comma-separated executor actions it may request (deploy-target, cli, ...).',
    );

authUsers
  .command('list')
  .description('Lists the principals with their keys and bindings.')
  .action(() => Underpost.auth.users());

authUsers
  .command('show')
  .argument('<principal>', 'A user:<name> or service:<name>.')
  .description('Shows one principal and the SSH accounts reconcile writes for it.')
  .action((principal) => Underpost.auth.users(principal));

policyChangeOptions(
  grantOptions(
    bindingOptions(
      authUsers
        .command('add')
        .argument('<principal>', 'A user:<name> or service:<name>.')
        .option(
          '--ssh-key <file>',
          'The one ssh-login public key of the binding; the one active login key of the principal by default.',
        )
        .option('--approval-key <file>', 'A release-approval public key of a user: principal.')
        .option('--manifest-key <file>', 'A release-manifest-signing public key of a service: principal.'),
    ),
  ),
)
  .description(
    'Adds a principal, its keys and one account binding with its login key and one scoped grant, in one signed revision.',
  )
  .action((principal, options) => Underpost.auth.usersAdd(principal, options));

policyChangeOptions(
  grantOptions(bindingOptions(authUsers.command('grant').argument('<principal>', 'A user:<name> or service:<name>.'))),
)
  .description('Gives an account binding one more scoped grant, more scope values of a grant or another privilege.')
  .action((principal, options) => Underpost.auth.usersGrant(principal, options));

policyChangeOptions(
  bindingOptions(
    authUsers
      .command('revoke')
      .argument('[id]', 'A principal id or a credential id; optional with --scope.')
      .option('--grant <role>', 'With --node and --user: only this grant of the binding.')
      .option(
        '--scope <dimension=values>',
        'Removes only these scope values, for example deployIds=dd-old for a retired deployment: from the grants that ' +
          'the id and the other options name, or from every grant and workload without them. Repeat for each dimension.',
        collect,
      )
      .option('--reason <text>', 'Why it is revoked.'),
  ),
)
  .description(
    'Revokes a principal, a credential, a binding (--node --user), one grant of a binding or the values of a scope. ' +
      'A revoked key never returns.',
  )
  .action((id, options) => Underpost.auth.usersRevoke(id, options));

policyChangeOptions(
  bindingOptions(
    authUsers
      .command('rotate-key')
      .argument('<principal>', 'A user:<name> or service:<name>.')
      .option('--ssh-key <file>', 'The new ssh-login public key.'),
  ),
)
  .description('Replaces the login key of a binding in one revision; the old key is revoked when no binding uses it.')
  .action((principal, options) => Underpost.auth.usersRotateKey(principal, options));

const authAccounts = authCommand
  .command('accounts')
  .description('The Unix accounts of a node: the ones of the principals, the console accounts and the retired ones.');

authAccounts
  .command('list')
  .option('--json', 'Prints one JSON document.')
  .option('--field <names>', 'Prints only these fields, with no head, for example node,user. uid is one more field.')
  .description(
    'Lists the Unix accounts of this node and how each one differs from the policy. For the fleet: wireguard --cmd ' +
      '"auth accounts list".',
  )
  .action((options) => Underpost.auth.accountsList(options));

policyChangeOptions(
  authAccounts
    .command('add')
    .argument('<user>', 'The Unix user.')
    .option('--node <node>', 'The node that gets it; every node but the authority without this option.'),
)
  .description(
    'Declares an account for a login at the machine, with no privilege and no SSH, in one signed revision. The next ' +
      'wireguard --sync of the node makes it. For a login with a key: auth users add.',
  )
  .action((user, options) => Underpost.auth.accountsAdd(user, options));

policyChangeOptions(
  authAccounts
    .command('retire')
    .argument('<user>', 'The Unix user.')
    .option('--node <node>', 'The node that removes it; every node but the authority without this option.'),
)
  .description(
    'Declares an account that has to go, in one signed revision. The next wireguard --sync of the node removes it. Its ' +
      'home stays, owned by root.',
  )
  .action((user, options) => Underpost.auth.accountsRetire(user, options));

authAccounts
  .command('password')
  .option(
    '--console-account <file>',
    'A file with one <user>:<SHA-512 crypt hash> line for each account; - reads stdin.',
  )
  .description('Gives the console accounts and the administrators of this node their passwords, as root.')
  .action((options) => Underpost.auth.accountsPassword(options));

const authRoles = authCommand.command('roles').description('The roles and the operations each grants.');
authRoles
  .command('list')
  .description('Lists the roles, the credential purposes and the privileges.')
  .action(() => Underpost.auth.roles());
authRoles
  .command('show')
  .argument('<role>', 'A role.')
  .description('Lists the operations a role grants.')
  .action((role) => Underpost.auth.roles(role));

const authOperations = authCommand.command('operations').description('The operation catalog of the CLI.');
authOperations
  .command('list')
  .description('Prints every operation: class, effect, provider, risk, scopes, capabilities, roles and routes.')
  .action(() => Underpost.auth.operations());
authOperations
  .command('map')
  .argument('<domain>', 'An operation domain, e.g. cluster, network, baremetal, release.')
  .description('Prints the operations of one domain.')
  .action((domain) => Underpost.auth.operations(domain));

authCommand
  .command('reconcile')
  .option('--dry-run', 'Prints each change, writes nothing.')
  .description(
    'Applies the verified policy on this host, as root: the applied state and the trust anchor, then the ' +
      'account, authorized_keys block and sudoers file of each binding of this node. Unknown keys and sudoers rules ' +
      'are reported, never removed; a node that holds one is not converged. wireguard --sync runs it on every node.',
  )
  .action((options) => Underpost.auth.reconcile(options));

const authTrust = authCommand.command('trust').description('The authority keys this host trusts (root only).');
authTrust
  .command('install')
  .option('--public-key <file>', 'The OpenSSH public key of the authority.')
  .option('--fingerprint <SHA256:...>', 'Its fingerprint, read out of band on the root workstation.')
  .option('--dry-run', 'Checks the key, writes nothing.')
  .description('Adds the authority key to the trust anchor of this host.')
  .action((options) => Underpost.auth.trustInstall(options));
authTrust
  .command('remove')
  .option('--fingerprint <SHA256:...>', 'The key to remove.')
  .option('--dry-run', 'Checks, writes nothing.')
  .description('Removes an authority key from the trust anchor of this host; the last key stays.')
  .action((options) => Underpost.auth.trustRemove(options));

authCommand
  .command('confirm')
  .argument('<request>', 'The confirmation request a node wrote when it refused a destructive operation.')
  .option('--ttl <duration>', 'How long the confirmation lives: <number>m, at most 30m (default 10m).')
  .option('--master-key <file>', 'The master key that signs, instead of the linked one.')
  .description(
    'Signs one destructive invocation of one actor on one node with the master key: it expires and runs once.',
  )
  .action((request, options) => Underpost.auth.confirm(request, options));

const authClusters = authCommand
  .command('clusters')
  .description('The clusters whose ServiceAccount tokens identify workloads.');
policyChangeOptions(
  authClusters
    .command('pin')
    .argument('<cluster>', 'The cluster id that workload ids name.')
    .option('--issuer <url>', 'The issuer of its ServiceAccount tokens (the iss claim).')
    .option('--jwks <file>', 'Its signing keys: the output of kubectl get --raw /openid/v1/jwks.')
    .option(
      '--max-token-seconds <seconds>',
      'The longest lifetime of a workload token of the cluster, from 600 (the default) to 3600.',
    )
    .option(
      '--max-pin-days <days>',
      'The days the pin verifies tokens before it must be pinned again, from 1 to 90 (default 30).',
    ),
)
  .description(
    'Pins the issuer and the signing keys of a cluster in one signed revision, with the JWKS digest and capture ' +
      'time. A key the JWKS no longer lists stays until the last token it signed expires.',
  )
  .action((cluster, options) => Underpost.auth.clustersPin(cluster, options));

const authWorkloads = authCommand
  .command('workloads')
  .description('The workloads: a ServiceAccount of a pinned cluster and the exact operations it runs.');
policyChangeOptions(
  authWorkloads
    .command('add')
    .argument('<workload>', '<cluster>/<namespace>/<serviceAccount>.')
    .option('--operations <ids>', 'The comma-separated workload operations it runs (auth operations list).')
    .option(
      '--scope <dimension=values>',
      'The scope of its operations: deployIds, environments, instanceIds or nodeIds. Repeat for each dimension.',
      collect,
    ),
)
  .description('Registers a workload in one signed revision.')
  .action((workload, options) => Underpost.auth.workloadsAdd(workload, options));
policyChangeOptions(
  authWorkloads
    .command('revoke')
    .argument('<workload>', '<cluster>/<namespace>/<serviceAccount>.')
    .option('--reason <text>', 'Why it is revoked.'),
)
  .description('Revokes a workload in one signed revision: its token identifies no workload after it.')
  .action((workload, options) => Underpost.auth.workloadsRevoke(workload, options));

const authAuthority = authCommand
  .command('authority')
  .description('Rotates the master key of the root-workstation authority.');
policyChangeOptions(
  authAuthority
    .command('stage')
    .option('--successor-key <file>', 'The successor master key: a private key, or its .pub with the key in the agent.')
    .option('--confirm-fingerprint <SHA256:...>', 'The fingerprint of the successor, read out of band.'),
)
  .description(
    'The current master key signs a revision that names its successor; every host that applies it trusts both.',
  )
  .action((options) => Underpost.auth.authorityStage(options));
authAuthority
  .command('commit')
  .option('--successor-key <file>', 'The staged successor key.')
  .option('--dry-run', 'Prints the change, writes nothing.')
  .description('The successor signs a revision in which it is the authority key; the old key is retired for good.')
  .action((options) => Underpost.auth.authorityCommit(options));

/**
 * The invocation an argument vector of the CLI selects, parsed as the CLI parses it, without running it.
 * @param {string[]} argv - The words after `underpost`.
 * @returns {Promise<{path: string, args: Array<*>, options: object}>}
 * @memberof UnderpostCLI
 */
const resolveInvocation = async (argv) => {
  resolving = {};
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error !== RESOLVED) throw error;
  }
  const { invocation } = resolving;
  resolving = null;
  if (!invocation) throw new Error(`[cli] ${argv.join(' ')} selects no command`);
  return invocation;
};

export { program, resolveInvocation };
