'use strict';

/**
 * @module test/cyberia/support/saga-content
 * @description The cyberia-content sources for the Saga Engine suites: one saga package and a
 * `bin/cyberia-content.js` that answers `saga options`, `saga step`, `saga migrate` and `saga check`
 * with the contract of the real CLI, without an LLM and without content rules. Each stage step of a
 * generation, and each stage a completion asks for, announces an LLM call (`saga-call `) and records
 * it in the state. The prompt of a request steers a step: `refuse` refuses the request (exit 2),
 * `fail-once:<step>` fails that step once (exit 1), `fail:<step>` fails it every time, `hang:<step>`
 * runs that step until the process is stopped, `invalid` makes a package with a finding and `stall` a
 * completion that adds nothing. A completion (a state with a `base`) adds one quest per objective type
 * and one action per capability of its `coverage`, and its repair marks each definition its `repair`
 * names `repaired`, except a definition marked `unrepairable`, which it names unresolved; a repair drafts no
 * world document. Each call ends with a second call line that holds its usage and cost. A rework (a request with
 * `rework`) runs theme, rework and package: it reworks the base, or the `source` text when it parses,
 * else the generated package; it removes each definition whose id ends in `broken` and adds
 * `quest.reworked`. A repair (a request with `repair` and no `coverage`) runs repair and package, and
 * marks each definition its findings name `repaired`. An addition (a request with `addition`) runs
 * addition and package: it keeps the base and adds `action.added-<capability>` for each capability
 * recommendation it meets and `quest.added-request` for its instruction. A repair names each target the
 * package does not hold as unresolved, with the reason. A check finds a definition whose id ends in `broken` and that no repair marked:
 * an unknown character, or for an id that ends in `broken-market` an unknown market only the foundation defines. `config` answers
 * the ignored sagas of `cyberia-content.config.js`, which {@link writeSagaContent} writes when it takes `ignore`. A
 * migration orders the definitions, drops their `legacy` field and makes the empty package of a saga
 * identity. The options refuse a request field no request takes, name the runtime contract of this
 * engine, and answer the steps of a request and its effective request: a request with a theme step
 * takes the default of each option it leaves empty.
 */

import fs from 'node:fs';
import path from 'node:path';
import { runtimeContractDigest } from '../../../src/projects/cyberia/saga/content-cli.js';

/** The steps of a stub rework, in order. */
export const STUB_REWORK_STEPS = Object.freeze(['theme', 'rework', 'package']);

/** The steps of a stub repair (a request with `repair` and no `coverage`), in order. */
export const STUB_REPAIR_STEPS = Object.freeze(['repair', 'package']);

/** The steps of a stub addition, in order. */
export const STUB_ADDITION_STEPS = Object.freeze(['addition', 'package']);

/** The steps of the stub generator, in order. */
export const STUB_STEPS = Object.freeze([
  'theme',
  'composition',
  'maps',
  'quests',
  'dialogues',
  'actions',
  'abilities',
  'repair',
  'package',
]);

/** The generation options of the stub, without the contract digest the stub adds. */
export const STUB_OPTIONS = Object.freeze({
  defaults: { loreSource: 'foundation' },
  spaceContexts: ['physical', 'mixed', 'hyperspace'],
  tones: ['adventure', 'politics', 'tragic', 'comedy'],
  culturalExposures: ['cosmopolitan', 'local'],
  characterPools: ['mutagen_clans', 'low_level_synthetics'],
  factions: [{ id: 'nova-republic', name: 'Nova Republic', color: 'blue' }],
  lore: [{ id: 'foundation', name: 'World foundation' }],
});

/** The effective request of the stub: the default of each option a request leaves empty. */
export const STUB_DEFAULTS = Object.freeze({ loreSource: 'foundation' });

/** A saga package of the stub: one quest. */
export const stubPackage = (code = 'frontier', extra = []) => ({
  schemaVersion: 3,
  saga: { code, name: `Saga ${code}`, description: `The ${code} saga.` },
  references: ['character.drift-merchant'],
  definitions: [
    {
      id: 'quest.relay-first',
      name: 'Relay First',
      description: 'Talk to the merchant.',
      role: 'The first quest.',
      provider: 'character.drift-merchant',
    },
    ...extra,
  ],
});

const CLI = `import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const [, , group, command, , file] = process.argv;
const save = (target, value) => {
  fs.writeFileSync(target + '.next', value);
  fs.renameSync(target + '.next', target);
};
const stepsOf = (request) =>
  request.rework !== undefined
    ? ${JSON.stringify(STUB_REWORK_STEPS)}
    : request.addition !== undefined
      ? ${JSON.stringify(STUB_ADDITION_STEPS)}
      : request.repair !== undefined && request.coverage === undefined
        ? ${JSON.stringify(STUB_REPAIR_STEPS)}
        : ${JSON.stringify(STUB_STEPS)};
if (group === 'saga' && command === 'step') {
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const reworks = state.request.rework !== undefined;
  const adds = state.request.addition !== undefined;
  const steps = stepsOf(state.request);
  const step = steps.find((id) => !state.done.includes(id));
  if (!step) process.exit(0);
  const prompt = state.request.prompt ?? '';
  if (prompt === 'refuse') {
    console.error('Unknown definitions to reuse: weapon.nothing');
    process.exit(2);
  }
  const coverage = state.request.coverage ?? {};
  const held = new Set((state.base?.definitions ?? []).map(({ id }) => id));
  const asked = [...new Set((state.request.repair ?? []).map(({ target }) => target))];
  const repairs = asked.filter((id) => held.has(id));
  const unrepairable = new Set((state.base?.definitions ?? []).filter(({ unrepairable }) => unrepairable).map(({ id }) => id));
  const unresolved = asked
    .filter((id) => !held.has(id) || unrepairable.has(id))
    .map((definition) => ({ definition, reason: held.has(definition) ? 'no market of the foundation fits it' : 'the package holds no definition to correct' }));
  const targets = step === 'quests' ? coverage.objectives ?? [] : step === 'actions' ? coverage.capabilities ?? [] : step === 'repair' ? repairs : [];
  const additions = adds
    ? [
        ...state.request.addition.findings
          .map(({ key }) => /^coverage:capability:(.+)$/.exec(key)?.[1])
          .filter(Boolean)
          .map((capability) => ({ id: 'action.added-' + capability, name: 'Added ' + capability })),
        ...(state.request.addition.instruction ? [{ id: 'quest.added-request', name: 'Added request', description: state.request.addition.instruction }] : []),
      ]
    : [];
  const calls = !['theme', 'package'].includes(step) && (step === 'repair' ? targets.length > 0 : reworks || adds || !state.base || targets.length > 0);
  const call = calls && {
    template: step,
    purpose: 'Stub ' + step,
    targets,
    promptDigest: '0123456789ab',
    sentAt: new Date().toISOString(),
  };
  if (call) console.log('saga-call ' + JSON.stringify(call));
  if (prompt === 'hang:' + step) setInterval(() => {}, 1000);
  else {
    const marker = path.join(root, '.failed-' + step);
    if (prompt === 'fail:' + step || (prompt === 'fail-once:' + step && !fs.existsSync(marker))) {
      fs.writeFileSync(marker, '');
      console.error('The LLM answered 503');
      process.exit(1);
    }
    console.log('Stage ' + step);
    const code = state.request.saga?.code || 'relay-watch';
    const added = [
      ...(coverage.objectives ?? []).map((type) => ({ id: 'quest.added-' + type, name: 'Added ' + type })),
      ...(coverage.capabilities ?? []).map((id) => ({ id: 'action.added-' + id, name: 'Added ' + id })),
    ];
    const repaired = (definition) =>
      repairs.includes(definition.id) && !definition.unrepairable ? { ...definition, repaired: true } : definition;
    const parsed = (() => {
      try {
        return JSON.parse(state.request.source ?? '');
      } catch {
        return null;
      }
    })();
    const reworked = (pkg) => ({
      ...pkg,
      saga: { ...pkg.saga, code },
      definitions: [...(pkg.definitions ?? []).filter(({ id }) => !id.endsWith('broken')), { id: 'quest.reworked', name: 'Reworked', description: state.request.rework || 'Reworked.' }].sort((a, b) => a.id.localeCompare(b.id)),
    });
    const pkg = reworks
      ? state.raw ?? reworked(state.base ?? parsed ?? ${'${PACKAGE}'})
      : adds
      ? { ...state.base, definitions: [...state.base.definitions, ...additions].sort((a, b) => a.id.localeCompare(b.id)) }
      : !state.base
      ? ${'${PACKAGE}'}
      : prompt === 'stall'
        ? state.base
        : { ...state.base, definitions: [...state.base.definitions.map(repaired), ...added].sort((a, b) => a.id.localeCompare(b.id)) };
    const findings = prompt === 'invalid' ? [{ id: 'quest.relay-first', message: 'provider names unknown definition character.nobody' }] : [];
    const before = (state.base ?? parsed ?? { definitions: [] }).definitions ?? [];
    const answered = call && {
      ...call,
      respondedAt: new Date().toISOString(),
      added: step === 'rework' ? ['quest.reworked'] : step === 'addition' ? additions.map(({ id }) => id) : step === 'repair' ? [] : targets.map((target) => (step === 'quests' ? 'quest.added-' : 'action.added-') + target),
      changed: step === 'repair' ? repairs : [],
      ...(step === 'rework' && { removed: before.map(({ id }) => id).filter((id) => id.endsWith('broken')) }),
      attempts: 1,
      usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cost: { usd: 0.0045, pricing: 'stub' },
      provider: 'stub',
      model: 'stub-model',
      stopReason: 'end_turn',
    };
    if (answered) console.log('saga-call ' + JSON.stringify(answered));
    save(file, JSON.stringify({ ...state, steps, done: [...state.done, step], call: answered || null, ...(step === 'repair' && { unresolved }), ...(step === 'rework' && { raw: pkg }), ...(step === 'package' && { package: pkg, findings }) }));
  }
} else if (group === 'saga' && command === 'options') {
  const request = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const options = ${'${OPTIONS}'};
  const steps = request && stepsOf(request);
  const effective = request && (steps.includes('theme') ? { ...request, ...Object.fromEntries(Object.entries(${'${DEFAULTS}'}).filter(([key]) => !request[key])) } : request);
  const unknown = effective ? Object.keys(effective).filter((key) => ['model', 'thinkingLevel', 'temperature', 'timeout'].includes(key)) : [];
  const problems = unknown.length > 0 ? ['a request does not take ' + unknown.join(', ')] : [];
  process.stdout.write(JSON.stringify({ ...options, problems, ...(request && { effective, steps }) }));
} else if (group === 'saga' && command === 'migrate') {
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const definitions = (pkg.definitions ?? [])
    .map(({ legacy, ...definition }) => definition)
    .sort((a, b) => a.id.localeCompare(b.id));
  const { saga, references, places } = pkg;
  const migrated = {
    schemaVersion: 3,
    saga: { ...saga, code: String(saga.code).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') },
    references: references ?? [],
    ...(places && { places }),
    definitions,
  };
  process.stdout.write(JSON.stringify({ package: migrated }));
} else if (group === 'saga' && command === 'check') {
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const findings = (pkg.definitions ?? [])
    .filter(({ id, repaired }) => (id.endsWith('broken') || id.endsWith('broken-market')) && !repaired)
    .map(({ id }) =>
      id.endsWith('broken-market')
        ? { id, message: 'market.market names unknown definition market.nowhere-exchange', reference: { id: 'market.nowhere-exchange', kind: 'market', foundationOnly: true } }
        : { id, message: 'provider names unknown definition character.nobody', reference: { id: 'character.nobody', kind: 'character', foundationOnly: false } },
    );
  process.stdout.write(JSON.stringify({ findings }));
} else if (group === 'config') {
  const { default: config } = await import(path.join(root, 'cyberia-content.config.js'));
  const ignoreSagas = config.ignoreSagas.map((code) => ({ code, file: 'sagas/' + code + '.json', present: fs.existsSync(path.join(root, 'src', 'content', 'sagas', code + '.json')), error: '' }));
  process.stdout.write(JSON.stringify({ ignoreSagas }));
} else process.exit(64);
`;

/**
 * Writes the stub sources to `root`: `src/content/sagas/<code>.json` for each package, and the CLI; with
 * `ignore`, a `cyberia-content.config.js` that ignores those saga codes.
 * @param {string} root
 * @param {Object[]} [packages]
 * @param {{ignore?:string[]}} [config]
 * @returns {string} The root.
 */
export function writeSagaContent(root, packages = [stubPackage()], { ignore } = {}) {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'content', 'sagas'), { recursive: true });
  const generated = `({ ...${JSON.stringify(stubPackage())}, saga: { code, name: 'Generated ' + code, description: 'A generated saga.' } })`;
  fs.writeFileSync(
    path.join(root, 'bin', 'cyberia-content.js'),
    CLI.replaceAll('${PACKAGE}', generated)
      .replace('${OPTIONS}', JSON.stringify({ ...STUB_OPTIONS, contract: runtimeContractDigest() }))
      .replace('${DEFAULTS}', JSON.stringify(STUB_DEFAULTS)),
  );
  for (const pkg of packages)
    fs.writeFileSync(
      path.join(root, 'src', 'content', 'sagas', `${pkg.saga.code}.json`),
      JSON.stringify(pkg, null, 2) + '\n',
    );
  if (ignore) writeIgnoredSagas(root, ignore);
  return root;
}

/**
 * Test setup: sets the premise of a workflow whatever its package holds, as a steer of the stub steps.
 * The service changes a premise only while the package is empty.
 * @param {Object} models - The workflow models.
 * @param {string} id
 * @param {string} prompt
 */
export const steerPremise = (models, id, prompt) =>
  models.CyberiaSagaWorkflow.updateOne({ _id: id }, { $set: { 'context.prompt': prompt } });

/**
 * Writes the `cyberia-content.config.js` of a stub root: the saga codes every process ignores.
 * @param {string} root
 * @param {string[]} ignore
 */
export const writeIgnoredSagas = (root, ignore) =>
  fs.writeFileSync(
    path.join(root, 'cyberia-content.config.js'),
    `export default { ignoreSagas: ${JSON.stringify(ignore)} };\n`,
  );
