/**
 * The authorization boundary of the public API (`Underpost`). The CLI decides an invocation before its action runs and
 * enters the context of that decision for this process; a program that imports the API decides with
 * `Underpost.auth.authorizeProcess`. A protected use case (`PROTECTED_USE_CASES`) refuses to start without that
 * context, so an import never runs one undecided. The use cases one use case calls share its context: they are not
 * decided again. Only the authorization service creates a context.
 * @module packages/underpost-cli/src/server/auth/use-case-guard.js
 * @namespace AuthUseCaseGuard
 */

const refusal = (message) => Object.assign(new Error(`[auth] ${message}`), { expected: true });

/** The actions of a domain command, and the key operators of a domain that owns a store: each is a use case. */
const DOMAIN_USE_CASES = Object.freeze(['setup', 'load', 'publish', 'apply', 'status', 'rotate', 'clean']);
const STORE_USE_CASES = Object.freeze([...DOMAIN_USE_CASES, 'get', 'set', 'delete', 'list']);

/**
 * The protected use cases of the public API, by module: the methods the CLI routes of a protected or read-only
 * operation run.
 * @constant
 * @memberof AuthUseCaseGuard
 */
const PROTECTED_USE_CASES = Object.freeze({
  app: DOMAIN_USE_CASES,
  baremetal: ['callback'],
  client: ['callback', 'syncDataDeploy'],
  cluster: ['init'],
  cron: ['callback'],
  db: ['callback', 'clusterMetadataBackupCallback'],
  deploy: ['callback'],
  deployment: ['callback'],
  dockerCompose: ['callback'],
  event: ['callback'],
  fs: ['callback'],
  github: ['dispatch'],
  host: STORE_USE_CASES,
  image: ['rm', 'list', 'ensureBaseImages', 'build', 'importTar', 'release', 'digest', 'pullDockerHubImage'],
  ingress: ['callback'],
  ip: ['callback'],
  lifecycle: ['callback'],
  lxd: ['callback'],
  monitor: ['callback'],
  namespace: ['callback'],
  privateRelease: ['callback'],
  repo: ['new', 'push'],
  run: ['callback'],
  sandbox: ['reset'],
  secret: DOMAIN_USE_CASES,
  sourceRelease: ['callback'],
  ssh: ['callback'],
  state: STORE_USE_CASES,
  test: ['callback'],
  tls: ['callback'],
  vultr: ['callback'],
  wireguard: ['callback'],
});

const contexts = new WeakSet();
let processContext = null;

/**
 * Creates the context of a decided invocation and enters it for this process: the next decided invocation replaces it.
 * @param {{path: string, actor: object|null, decisions: object[], executionId?: string}} decision
 * @returns {object} The frozen context.
 * @memberof AuthUseCaseGuard
 */
const enterAuthorization = ({ path, actor, decisions, executionId = '' }) => {
  const context = Object.freeze({
    path,
    actor: Object.freeze({ kind: actor?.kind ?? 'local', principalId: actor?.principalId ?? null }),
    operations: Object.freeze(decisions.map(({ operation }) => operation)),
    executionId,
  });
  contexts.add(context);
  processContext = context;
  return context;
};

/**
 * The context of this process; a protected use case calls it before its first side effect.
 * @param {string} useCase - `<module>.<method>`, for the refusal.
 * @returns {object}
 * @throws {Error} When no decided invocation entered a context.
 * @memberof AuthUseCaseGuard
 */
const requireAuthorization = (useCase) => {
  if (!processContext || !contexts.has(processContext))
    throw refusal(
      `${useCase} is a protected use case: run it through the CLI, or decide it first with ` +
        'Underpost.auth.authorizeProcess({ path, args, options })',
    );
  return processContext;
};

const guarded = new WeakMap();

/**
 * The view of a module API whose protected methods require the context of this process; every other member, and every
 * member once a context is entered, is the member of the API.
 * @param {string} name - The module, a key of {@link PROTECTED_USE_CASES}.
 * @param {object} api
 * @returns {object}
 * @memberof AuthUseCaseGuard
 */
const guardedApi = (name, api) => {
  if (!guarded.has(api)) {
    const methods = PROTECTED_USE_CASES[name] ?? [];
    guarded.set(
      api,
      new Proxy(api, {
        get(target, property) {
          const value = Reflect.get(target, property);
          // Inside a decided process the member is the use case itself; outside, a call checks again when it runs.
          if (typeof value !== 'function' || !methods.includes(property) || contexts.has(processContext)) return value;
          return (...args) => {
            requireAuthorization(`${name}.${property}`);
            return Reflect.get(target, property).apply(target, args);
          };
        },
      }),
    );
  }
  return guarded.get(api);
};

export { PROTECTED_USE_CASES, enterAuthorization, guardedApi, requireAuthorization };
