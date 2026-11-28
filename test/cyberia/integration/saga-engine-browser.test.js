// Requires Playwright and UNDERPOST_BROWSER_BIN. CYBERIA_BROWSER_DRIVER can name its module path.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findBinary } from '../../support/binary.js';
import { generationActivity } from '../../../src/projects/cyberia/saga/saga-activity.js';
import { REPORT_GATES, REPORT_STATUS } from '../../../src/projects/cyberia/saga/saga-report.js';
import { STUB_OPTIONS } from '../support/saga-content.js';

const driver = await import(process.env.CYBERIA_BROWSER_DRIVER || 'playwright').catch(() => null);
const browserBinary = findBinary('chromium', 'UNDERPOST_BROWSER_BIN');
const manifest = {
  schema: 1,
  application: 'cyberia-portal',
  version: 'test',
  build: { id: 'test', mode: 'production' },
  runtime: { basePath: '/', apiBasePath: 'api/v1' },
};
const STEPS = ['theme', 'composition', 'maps', 'quests', 'dialogues', 'actions', 'abilities', 'package'];
const PACKAGE = {
  schemaVersion: 3,
  saga: { code: 'ash-relay', name: 'Ash Relay', description: 'A relay goes quiet.' },
  references: ['character.drift-merchant'],
  definitions: [
    {
      id: 'quest.relay-first',
      name: 'Relay First',
      description: 'Talk to the merchant.',
      role: 'The first quest.',
      provider: 'character.drift-merchant',
    },
    { id: 'action.relay-stall', name: 'Relay Stall', provider: 'character.drift-merchant' },
  ],
};
/** The world draft of revision 2: the market the relay stall names, as the foundation defines it. */
const DRAFT = {
  domain: 'market',
  code: 'relay-exchange',
  data: { code: 'relay-exchange', scope: 'instance', currencyCode: 'coin' },
  reason: 'The foundation defines market relay-exchange, and the world lacks it',
  base: null,
};
/** The blocking finding of {@link BLOCKED}, with the key of its report row. */
const BLOCKING = {
  id: 'quest.relay-first',
  message: 'provider names unknown definition character.nobody',
  key: 'semantic:quest.relay-first',
  level: 'error',
  path: ['definitions', 0, 'provider'],
};
/** A validation of revision 1 with a blocking finding: Repair with AI corrects it. */
const BLOCKED = {
  revision: 1,
  digest: 'sha256:1',
  ok: false,
  findings: [BLOCKING],
  warnings: [],
  repairs: 1,
  checkedAt: '2026-11-02T10:01:00.000Z',
};
/** Blocking findings the economy owns: the economy refuses buyback of saga items. Repair with AI may draft it. */
const ECONOMY_FINDINGS = ['relay-vial', 'relay-plate'].map((itemId, index) => ({
  id: 'action.relay-stall',
  message: `World ash-relay (economy standard), buyback of ${itemId}: the economy refuses buyback of this item`,
  key: `economy:relay-stall:buyback:${itemId}`,
  level: 'error',
  path: ['definitions', 1],
  link: { view: 'economy-engine', economyCode: 'standard' },
  findingId: `a1b2c3d4e5f6071${index}`,
  ownerDomain: 'economy',
  repairScope: 'world-draft',
  requiredContext: [{ name: 'world', available: true }],
  repairableByMetadata: true,
}));
/** A blocking finding the item catalog owns: Repair with AI takes none. */
const CATALOG_FINDING = {
  id: 'action.relay-stall',
  message: 'World ash-relay (economy standard), buyback of relay-coil: no Object Layer binding',
  key: 'economy:relay-stall:buyback:relay-coil',
  level: 'error',
  path: ['definitions', 1],
  link: { view: 'item-catalog' },
  findingId: 'b1b2c3d4e5f60718',
  ownerDomain: 'item-catalog',
  repairScope: 'none',
  requiredContext: [],
  repairableByMetadata: false,
};
/** A validation of revision 1 whose blocking findings other domains own. */
const owned = (findings) => ({
  revision: 1,
  digest: 'sha256:1',
  ok: false,
  findings,
  warnings: [],
  repairs: findings.filter(({ repairableByMetadata }) => repairableByMetadata).length,
  checkedAt: '2026-11-02T10:01:00.000Z',
});
/** A repair of revision 1 that changed nothing: no proposal, and its finding stays. */
const NO_OP = {
  attempt: 4,
  status: 'failed',
  operation: 'repair',
  newest: 1,
  baseRevision: 1,
  candidate: null,
  createdAt: '2026-11-02T10:07:00.000Z',
  finishedAt: '2026-11-02T10:07:20.000Z',
  request: { saga: { code: 'ash-relay', name: 'Ash Relay', description: '' }, repair: [] },
  steps: [],
  error: {
    code: 'unchanged',
    message:
      'The repair changed nothing in revision 1: quest.relay-first, no market of the foundation fits it. Its findings stay: correct them in Semantic package, or ask for another operation',
    retryable: false,
  },
  outcome: { status: 'no-op', asked: 1, resolved: [], remaining: ['f00d'], changed: 0, reason: '' },
};
/** A valid revision 1 with a market recommendation: Add Content with AI meets it. */
const RECOMMENDED = {
  revision: 1,
  digest: 'sha256:1',
  ok: true,
  findings: [],
  warnings: [
    {
      id: 'Market',
      message: 'Recommended: A market lets players trade in the world economy',
      key: 'coverage:capability:market',
      level: 'warning',
      addable: true,
      path: [],
    },
  ],
  repairs: 0,
  checkedAt: '2026-11-02T10:01:00.000Z',
};
/** A repair of revision 1 that waits for its review. */
const PROPOSAL = {
  attempt: 3,
  status: 'proposed',
  operation: 'repair',
  newest: 1,
  baseRevision: 1,
  candidate: null,
  createdAt: '2026-11-02T10:06:00.000Z',
  finishedAt: '2026-11-02T10:06:22.000Z',
  request: {
    saga: { code: 'ash-relay', name: 'Ash Relay', description: '' },
    repair: [{ target: 'quest.relay-first', problem: 'provider names unknown definition character.nobody' }],
  },
  provenance: { contentVersion: '3.0.0', artifactRevision: 'f97587ee', checkoutRevision: 'f97587ee' },
  steps: [
    {
      id: 'repair',
      status: 'done',
      attempts: 1,
      startedAt: '2026-11-02T10:06:01.000Z',
      finishedAt: '2026-11-02T10:06:20.000Z',
      log: [],
      call: {
        template: 'repair',
        purpose: 'Repair the definitions the checks name',
        targets: ['quest.relay-first'],
        promptDigest: '0123456789ab',
        sentAt: '2026-11-02T10:06:01.000Z',
        respondedAt: '2026-11-02T10:06:20.000Z',
        added: [],
        changed: ['quest.relay-first'],
        removed: [],
        attempts: 1,
        usage: { inputTokens: 13537, outputTokens: 3721, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: { usd: 0.003214, pricing: '2026-11-19' },
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        stopReason: 'end_turn',
      },
    },
    {
      id: 'package',
      status: 'done',
      attempts: 1,
      startedAt: '2026-11-02T10:06:21.000Z',
      finishedAt: '2026-11-02T10:06:22.000Z',
      log: [],
    },
  ],
  error: { message: '', code: '', retryable: false },
  findings: [],
};
/** The review of {@link PROPOSAL}: its changes and the metadata gates on it. */
const PROPOSAL_REVIEW = {
  attempt: 3,
  operation: 'repair',
  revision: 1,
  changes: {
    revision: 1,
    total: 1,
    entries: [
      {
        path: ['definitions', 'quest.relay-first', 'provider'],
        op: 'change',
        before: 'character.nobody',
        after: 'character.drift-merchant',
      },
    ],
  },
  ok: true,
  errors: [],
  warnings: [],
  findings: { resolved: [BLOCKING], remaining: [], introduced: [] },
  outcome: { asked: 1, resolved: 1, status: 'all' },
  unresolved: [],
  conflicts: [],
};
/** The cleanup preview of revision 1: the extracted vial a world uses stays with its dialogue, an orphan goes. */
const CLEANUP = {
  revision: 1,
  digest: 'sha256:1',
  proposal: 'sha256:cleaned',
  complete: true,
  definitions: [
    { id: 'quest.relay-first', usage: 'used', reason: 'map relay-camp reaches it' },
    {
      id: 'resource.purplish-sap-vial-extracted',
      usage: 'externally-referenced',
      reason: 'The entity default resource of purplish-sap-vial of the instance snapshot amethyst names it',
    },
    { id: 'resource.orphan', usage: 'unused', reason: 'No candidate document names it' },
  ],
  counts: { before: 3, after: 2, used: 1, 'externally-referenced': 1, unused: 1 },
  rewrites: [],
  references: [],
  dialogues: [
    {
      code: 'default-purplish-sap-vial-extracted',
      definition: 'resource.purplish-sap-vial-extracted',
      removed: false,
    },
    { code: 'default-orphan', definition: 'resource.orphan', removed: true },
  ],
  check: { ok: true, findings: [] },
};
/**
 * The cleanup preview of a revision with nothing safe to remove, on a host that cannot read every external
 * source: a character a quest names stays, though no map composes it.
 */
const NO_CLEANUP = {
  ...CLEANUP,
  proposal: '',
  complete: false,
  definitions: [
    ...CLEANUP.definitions.slice(0, 2),
    {
      id: 'character.julian-vance',
      usage: 'referenced',
      reason: 'quest.relay-first names it in provider, but no map of the saga composes it. The validation reports it',
    },
  ],
  counts: { before: 3, after: 3, used: 1, referenced: 1, 'externally-referenced': 1 },
  dialogues: CLEANUP.dialogues.slice(0, 1),
};
const candidate = (revision, kind) => ({
  revision,
  kind,
  digest: `sha256:${revision}`,
  sagaCode: 'ash-relay',
  name: 'Ash Relay',
  definitions: 2,
  generation: kind === 'generated' ? 1 : null,
  parent: revision > 1 ? revision - 1 : null,
  actor: 'moderator-1',
  at: '2026-11-02T10:00:00.000Z',
});
/** A workflow view with the activity the server derives for each generation. */
const withActivity = (view) => ({
  ...view,
  generations: view.generations.map((generation) => ({
    ...generation,
    activity: generationActivity(generation, { workflow: view, operation: generation.operation ?? '' }),
  })),
});
const workflow = (extra = {}) =>
  withActivity({
    _id: 'wf-1',
    sagaCode: 'ash-relay',
    name: 'Ash Relay',
    stage: 'draft',
    context: {
      prompt: 'A relay keeper',
      saga: { code: 'ash-relay', name: 'Ash Relay', description: '' },
      reuse: [],
      sagas: [],
    },
    candidates: [candidate(1, 'generated')],
    latest: candidate(1, 'generated'),
    package: PACKAGE,
    generations: [
      {
        attempt: 1,
        status: 'completed',
        candidate: 1,
        createdAt: '2026-11-02T10:00:00.000Z',
        provenance: { contentVersion: '3.0.0', artifactRevision: 'f97587ee', checkoutRevision: 'f97587ee' },
        steps: STEPS.map((id) => ({
          id,
          status: 'done',
          attempts: 1,
          startedAt: '2026-11-02T10:00:00.000Z',
          finishedAt: '2026-11-02T10:00:43.000Z',
          log: [`Stage ${id}`],
          call: ['theme', 'package'].includes(id)
            ? null
            : {
                template: id,
                purpose: `Compose the ${id}`,
                targets: id === 'quests' ? ['collect', 'kill'] : [],
                promptDigest: '0123456789ab',
                sentAt: '2026-11-02T10:00:00.000Z',
                respondedAt: '2026-11-02T10:00:42.000Z',
                added: id === 'quests' ? ['quest.relay-first'] : [],
                changed: [],
                ...(id === 'abilities'
                  ? { attempts: null, usage: null, cost: null }
                  : {
                      attempts: 1,
                      usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0 },
                      cost: { usd: 0.0045, pricing: 'stub' },
                      provider: 'anthropic',
                      model: 'claude-haiku-5-5',
                      stopReason: 'end_turn',
                    }),
              },
        })),
        error: { message: '', code: '', retryable: false },
        findings: [],
      },
      {
        attempt: 2,
        status: 'failed',
        candidate: null,
        createdAt: '2026-11-02T10:05:00.000Z',
        provenance: { contentVersion: '3.0.0', artifactRevision: 'f97587ee', checkoutRevision: 'f97587ee' },
        steps: STEPS.map((id) => ({
          id,
          status: 'done',
          attempts: 1,
          startedAt: '2026-11-02T10:05:00.000Z',
          finishedAt: '2026-11-02T10:05:01.000Z',
          log: [],
        })),
        error: {
          message:
            'The generated package fails 1 content rule(s): quest.relay-first: provider names unknown definition',
          code: 'invalid',
          retryable: false,
        },
        findings: [{ id: 'quest.relay-first', message: 'provider names unknown definition character.nobody' }],
      },
    ],
    validation: null,
    approval: null,
    approved: false,
    metadataRun: null,
    proceduralRun: null,
    publicationRun: null,
    exclusions: [],
    history: [{ action: 'workflow.created', actor: 'moderator-1', at: '2026-11-02T10:00:00.000Z', detail: 'new saga' }],
    phases: [
      { id: 'metadata', label: 'Metadata review', status: 'todo' },
      { id: 'procedural', label: 'Procedural Auto Run', status: 'todo' },
      { id: 'proceduralReview', label: 'Procedural review', status: 'todo' },
      { id: 'topology', label: 'World Topology Auto Run', status: 'todo' },
      { id: 'topologyReview', label: 'World topology review', status: 'todo' },
      { id: 'review', label: 'Final review', status: 'todo' },
      { id: 'publication', label: 'Publication', status: 'todo' },
    ],
    next: 'Validate revision 1: a valid package continues to the Procedural Auto Run',
    capabilities: { sources: true },
    ...extra,
  });
/** The next action of a workflow a live change made stale. */
const STALE_NEXT =
  'Live content this workflow depends on changed: Universe cyberia now holds a world of the saga. Reset the workflow: it starts again on the current live state';
/** A step of a run. */
const runStep = (id, phase, title, status, extra = {}) => ({
  id,
  phase,
  kind: phase,
  subject: '',
  title,
  reason: `Why ${title}`,
  status,
  decision: '',
  after: [],
  attempts: 0,
  output: null,
  findings: [],
  error: null,
  skippedBy: '',
  ...extra,
});
const run = (id, steps, summary) => ({
  id,
  status: 'ready_for_review',
  requested: '',
  sequence: 3,
  basis: { revision: 2, digest: 'sha256:2', newest: 2 },
  config: null,
  steps,
  summary,
});
/** A metadata run that ended ready on revision 2. */
const METADATA_RUN = run(
  'run-1',
  [
    runStep('audit', 'audit', 'Metadata audit', 'done', {
      output: {
        revision: 1,
        definitions: 2,
        references: 1,
        schemaVersion: 3,
        contentVersion: '3.0.0',
        config: { loreSource: 'foundation' },
        findings: [],
        coverage: {
          objectives: { covered: ['talk'], missing: ['collect', 'kill'] },
          capabilities: { covered: ['shop', 'talk'], missing: ['craft', 'storage'] },
          quests: { total: 1, roots: ['relay-first'], unreachable: [] },
          unobtainable: [],
        },
      },
    }),
    runStep('generate', 'generate', 'Complete and repair the saga', 'done', {
      output: { generations: [{ attempt: 3, base: 2, outcome: 'candidate', candidate: 2 }], base: 2, waiting: null },
    }),
    runStep('check', 'check', 'Metadata check', 'done', { output: { revision: 2, findings: 0 } }),
    runStep('validate', 'validate', 'Metadata readiness', 'done'),
  ],
  {
    outcome: 'ready',
    label: 'Ready for approval · revision 2',
    revision: 2,
    digest: 'sha256:2',
    dimensions: ['metadata', 'composition', 'narrative', 'gameplay', 'economy', 'input'].map((id) => ({
      id,
      label: id[0].toUpperCase() + id.slice(1),
      met: true,
      errors: 0,
      warnings: 0,
    })),
    decisions: [],
    blockers: [],
    warnings: [],
    pending: 3,
    compositions: [
      {
        mapCode: 'relay-camp',
        own: true,
        biome: 'biome.ash-wastes',
        status: 'passes',
        roles: { floor: 1, portal: 1, bot: 2 },
        problems: [],
        repaired: [{ mapCode: 'relay-camp', role: 'floor', entity: 'floor.ash-crust' }],
      },
    ],
    coverage: {
      objectives: { covered: ['collect', 'talk', 'kill'], missing: [] },
      capabilities: { covered: ['shop', 'craft', 'storage', 'talk', 'quest-talk'], missing: [] },
    },
    usage: {
      calls: 2,
      requests: 2,
      inputTokens: 1800,
      outputTokens: 400,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      costUsd: 0.0076,
      unproductiveUsd: 0,
      pricing: 'stub',
      unmeasured: 0,
      unpriced: 0,
      stages: {},
    },
  },
);
/** The two cells that carry the provider of relay-first after the population: the run recommends the first. */
const RELAY_CELLS = Object.freeze([
  { mapCode: 'relay-camp', cellX: 2, cellY: 3 },
  { mapCode: 'relay-camp', cellX: 9, cellY: 12 },
]);
/** What the population of relay-camp reconciled: it grew the grid and rebound a human portal of a map the foundation owns too. */
const RECONCILIATION = Object.freeze({
  grid: { from: { gridX: 32, gridY: 48 }, to: { gridX: 64, gridY: 64 } },
  reused: 3,
  rebound: 2,
  relocated: 1,
  replaced: 0,
  removed: 2,
  unresolved: 0,
  created: 4,
  tiles: 10,
  excess: 1,
  overlaps: { resolved: 1, invalid: 0, visual: 5 },
  resizes: [
    {
      from: { gridX: 32, gridY: 48 },
      to: { gridX: 64, gridY: 64 },
      reason: 'A saga map holds at least 64 × 64 cells',
    },
  ],
  reviewed: [
    {
      outcome: 'rebound',
      provenance: 'stored',
      review: true,
      from: { key: 'portal|old-gate', cellX: 2, cellY: 2 },
      to: { key: 'portal|relay-gate', cellX: 2, cellY: 2 },
      reason: 'portal.relay-gate asks for 1: this portal takes its item, no new placement',
    },
  ],
  structural: true,
  composition: [{ key: 'portal|relay-gate', name: 'Relay gate', count: 1, before: 0, after: 1 }],
});
/** The integrity of a map: its placements, the checks that fail, its overlaps and its portals. */
const integrity = (placements, visual) => ({
  placements,
  blockers: 0,
  placementBlockers: 0,
  overlaps: { invalid: 0, visual },
  portals: { placed: 2, minimum: 2 },
  entries: [],
});
/** relay-camp as its population drafts it, and relay-depot as the run validated and reused it. */
const MAP_RESULTS = [
  {
    code: 'relay-camp',
    populationId: 'pop-1',
    runId: 'pr-1',
    outcome: 'ready',
    state: 'draft',
    label: 'Ready — draft available',
    target: { kind: 'draft', populationId: 'pop-1', runId: 'pr-1', draftRevision: 3 },
    integrity: integrity(12, 1),
    levels: ['content', 'renderable', 'placement', 'composition', 'runtime', 'checks', 'review', 'production'].map(
      (id) => ({ id, met: id !== 'production', warnings: 0, detail: '' }),
    ),
    reconciliation: RECONCILIATION,
    owners: ['foundation'],
  },
  {
    code: 'relay-depot',
    populationId: '',
    runId: '',
    outcome: 'ready',
    state: 'reused',
    label: 'Ready — no changes required · live map revision 4 validated',
    target: { kind: 'live', mapCode: 'relay-depot', revision: 4 },
    integrity: integrity(9, 0),
  },
];
/** What a reset of the procedural run does to each map population it worked on. */
const RESET_IMPACT = {
  run: { id: 'run-2', status: 'ready_for_review', revision: 2 },
  working: false,
  generation: null,
  candidate: null,
  populations: [
    {
      populationId: 'pop-1',
      mapCode: 'relay-camp',
      status: 'open',
      superseded: true,
      reason: 'The run made it: its own run stops, it is cancelled, and its drafts stay as history',
    },
    {
      populationId: 'pop-0',
      mapCode: 'relay-depot',
      status: 'published',
      superseded: false,
      reason: 'Published: the live map holds it',
    },
  ],
};
/** The procedural readiness of revision 2: that work alone. */
const PROCEDURAL = { outcome: 'ready', label: 'Ready · every map, render and provider of revision 2' };
/** The candidate readiness of revision 2: every gate with what the procedural run made. */
const READINESS = {
  status: 'ready',
  label: 'Ready · 1 warning · 39 pending publication',
  revision: 2,
  snapshot: `sha256:${'a'.repeat(64)}`,
  counts: { error: 0, warning: 1, pending: 39 },
  blockers: [],
};
/** A procedural run of revision 2 that ended ready. */
/** The procedural review of run-2: a provider that runs its own default, and a hostile raider that cannot fight. */
const PROCEDURAL_REVIEW = (approved) => ({
  revision: 2,
  runId: 'run-2',
  snapshot: 'sha256:5a0f3c2e9d81aa',
  readiness: { status: 'ready', label: 'Ready · 1 warning · 39 pending publication', counts: {} },
  approval: approved
    ? { runId: 'run-2', snapshot: 'sha256:5a0f3c2e9d81aa', by: 'moderator-1', at: '2026-11-02T10:06:00.000Z' }
    : null,
  approved,
  locked: '',
  edited: [],
  maps: [
    {
      code: 'relay-camp',
      outcome: 'ready',
      state: 'draft',
      populationId: 'pop-relay-camp-1',
      label: 'Ready — draft available',
    },
  ],
  renders: [{ itemId: 'relay-rifle', state: 'candidate', label: 'Valid candidate — pending publication', cid: '' }],
  entities: [
    {
      entity: 'character.courier',
      entityType: 'bot',
      itemIds: ['courier'],
      source: 'ash-relay',
      owned: true,
      behavior: 'provider',
      default: { entityType: 'bot', liveItemIds: ['courier'], behavior: 'provider' },
      lifecycle: { live: ['courier'], dead: ['fragmentation'], drop: [], inventory: [] },
      inventory: [
        {
          itemId: 'courier',
          type: 'skin',
          active: true,
          quantity: 1,
          dropChance: 1,
          render: { state: 'active', label: 'Active render', cid: '' },
        },
        { itemId: 'fragmentation', type: 'skin', active: false, quantity: 0, dropChance: 1, render: null },
      ],
      combat: { worn: ['courier'], weapons: [], attacks: [], problems: [] },
      link: { view: 'package', definition: 'character.courier' },
    },
    {
      entity: 'character.raider',
      entityType: 'bot',
      itemIds: ['raider'],
      source: 'foundation',
      owned: false,
      behavior: 'hostile',
      default: { entityType: 'bot', liveItemIds: ['raider'], behavior: 'hostile' },
      lifecycle: { live: ['raider'], dead: [], drop: ['scrap'], inventory: [] },
      inventory: [
        {
          itemId: 'raider',
          type: 'skin',
          active: true,
          quantity: 1,
          dropChance: 1,
          render: { state: 'active', label: 'Active render', cid: '' },
        },
        {
          itemId: 'scrap',
          type: 'resource',
          active: false,
          quantity: 0,
          dropChance: 0.4,
          render: { state: 'missing', label: 'Missing', cid: '' },
        },
      ],
      combat: { worn: ['raider'], weapons: [], attacks: [], problems: ['no-weapon', 'no-attack'] },
      link: { view: 'entity-engine', itemId: 'raider' },
    },
  ],
  audio: [
    {
      mapCode: 'relay-camp',
      state: 'seed',
      defaultMusic: 'exploration',
      events: 16,
      link: { view: 'map-engine', mapCode: 'relay-camp' },
    },
  ],
});
const PROCEDURAL_RUN = run(
  'run-2',
  [
    runStep('preflight', 'preflight', 'Procedural preflight', 'done', {
      output: { revision: 2, maps: [{ code: 'relay-camp' }, { code: 'relay-depot' }], renders: ['relay-rifle'] },
    }),
    ...MAP_RESULTS.map(({ code, ...output }) =>
      runStep(`visual:${code}`, 'visual', `Map ${code}`, 'done', {
        subject: code,
        decision: output.state === 'reused' ? 'reuse' : 'populate',
        output,
      }),
    ),
    runStep('validate', 'validate', 'Procedural readiness', 'done', { output: { procedural: PROCEDURAL } }),
    runStep('readiness', 'readiness', 'Candidate readiness', 'done', { output: { readiness: READINESS } }),
  ],
  {
    outcome: 'ready',
    label: 'Ready · review revision 2, then publish it',
    procedural: PROCEDURAL,
    readiness: READINESS,
    revision: 2,
    digest: 'sha256:2',
    maps: MAP_RESULTS.map(({ runId, ...map }) => map),
    renders: [
      {
        itemId: 'relay-rifle',
        jobId: 'job-1',
        candidateId: 'item-1',
        cid: 'cid-1',
        state: 'approved',
        source: 'genesis-template',
        detail: 'Item generation job-1 holds its render',
      },
      {
        itemId: 'hatchet',
        itemType: 'weapon',
        jobId: '',
        cid: 'cid-hatchet',
        state: 'fallback',
        source: 'primitive-fallback',
        cause: 'There is no generator for weapon',
        detail: 'Primitive fallback: a hexagon in #4a7bd1. There is no generator for weapon',
        fallback: { cid: 'cid-hatchet', shape: 'hexagon', color: '#4a7bd1', semantics: 'draft', version: 1 },
      },
    ],
    providers: {
      links: [
        {
          kind: 'quest',
          code: 'relay-first',
          skin: 'courier',
          outcome: 'assigned',
          source: 'recommended',
          chosen: RELAY_CELLS[0],
          candidates: RELAY_CELLS,
          conflicts: [],
          detail: 'courier at relay-camp (2, 3)',
        },
        {
          kind: 'action',
          code: 'relay-stall',
          skin: 'courier',
          outcome: 'kept',
          source: 'kept',
          chosen: RELAY_CELLS[0],
          candidates: [RELAY_CELLS[0]],
          conflicts: [],
          detail: 'courier at relay-camp (2, 3)',
        },
      ],
      dialogues: [{ code: 'default-courier', actionCode: 'relay-stall', outcome: 'kept', detail: 'default dialogue' }],
    },
    blockers: [],
    decisions: [],
    warnings: [],
  },
);
/** A publication of revision 2 whose reload a game server missed. */
/** A topology run whose candidate is blocked: the saga needs a map no player reaches. */
const TOPOLOGY_BLOCKER = {
  level: 'error',
  key: 'ash-relay:map:relay-depot:unreachable',
  subject: 'instance:ash-relay',
  message:
    'No player reaches map relay-depot from the entry on relay-camp: every exit of a map players reach is a route relay-depot cannot go on from: connect it in the Instance Studio',
};
const TOPOLOGY_BLOCKED_LABEL = `Blocked · 1 error, first: ${TOPOLOGY_BLOCKER.message}`;
const TOPOLOGY_RUN = run(
  'run-4',
  [
    runStep('preflight', 'preflight', 'Topology preflight', 'done', {
      output: {
        world: 'ash-relay',
        instances: ['ash-relay'],
        related: [],
        maps: [
          { code: 'relay-camp', state: 'draft', owner: '' },
          { code: 'relay-depot', state: 'persisted', owner: '' },
        ],
      },
    }),
    runStep('instance:ash-relay', 'instance', 'World ash-relay', 'done', {
      subject: 'ash-relay',
      output: {
        code: 'ash-relay',
        baseRevision: null,
        change: '2 maps added · 1 portal added · spawn set',
        decisions: [],
      },
    }),
    runStep('universes', 'universe', 'Universes', 'done', { output: { entries: [], decisions: [] } }),
    runStep('validate', 'validate', 'Topology candidate', 'done', {
      output: {
        revision: 1,
        digest: 'sha256:topology-1',
        kept: false,
        checks: { status: 'blocked', label: TOPOLOGY_BLOCKED_LABEL, errors: [TOPOLOGY_BLOCKER], warnings: [] },
        automatic: [],
      },
    }),
  ],
  {
    outcome: 'blocked',
    label: TOPOLOGY_BLOCKED_LABEL,
    revision: 2,
    digest: 'sha256:2',
    candidate: { revision: 1, digest: 'sha256:topology-1' },
    errors: [TOPOLOGY_BLOCKER],
    warnings: [],
    automatic: [{ key: 'ash-relay:spawn', subject: 'instance:ash-relay', message: 'New players spawn on relay-camp' }],
  },
);
const edge = (source, [sx, sy], target, [tx, ty], extra = {}) => ({
  sourceMapCode: source,
  sourceCellX: sx,
  sourceCellY: sy,
  targetMapCode: target,
  targetCellX: tx,
  targetCellY: ty,
  portalMode: 'inter-portal',
  key: `${source}@${sx},${sy}`,
  change: 'added',
  flag: '',
  ...extra,
});
const ROUTE_IN = edge('relay-depot', [1, 1], 'relay-camp', [20, 20]);
const ROUTE_BACK = edge('relay-camp', [20, 20], 'relay-depot', [1, 1]);
/**
 * The topology review of candidate `revision`: one new world of two maps. Candidate 1 leads nowhere
 * from relay-camp and is blocked; candidate 2 holds the portal a moderator saved in the Instance Studio.
 */
/** Why an approved topology candidate takes no change. */
const TOPOLOGY_LOCK = 'The world topology review is approved and no longer changes: reset the workflow to change it';
const topologyView = (revision, { approved = false } = {}) => {
  const fixed = revision > 1;
  const portals = fixed ? [ROUTE_IN, ROUTE_BACK] : [ROUTE_IN];
  return {
    revision,
    digest: `sha256:topology-${revision}`,
    contract: 1,
    source: { revision: 2, digest: 'sha256:2', procedural: 'run-2', fingerprint: 'sha256:f' },
    runId: 'run-4',
    automatic: [{ key: 'ash-relay:spawn', subject: 'instance:ash-relay', message: 'New players spawn on relay-camp' }],
    edits: [
      ...(fixed
        ? [
            {
              revision: 2,
              action: 'saved',
              target: 'instance:ash-relay',
              actor: 'moderator-1',
              at: '2026-11-02T10:06:00.000Z',
            },
          ]
        : []),
      { revision: 1, action: 'generated', target: '', actor: 'system:saga-auto-run', at: '2026-11-02T10:05:30.000Z' },
    ],
    approval: approved
      ? { revision, digest: `sha256:topology-${revision}`, by: 'moderator-1', at: '2026-11-02T10:07:00.000Z' }
      : null,
    approved,
    current: true,
    locked: approved ? TOPOLOGY_LOCK : '',
    stale: null,
    universe: null,
    world: 'ash-relay',
    checks: {
      status: fixed ? 'ready' : 'blocked',
      label: fixed ? `Ready for approval · candidate revision ${revision} · 1 warning` : TOPOLOGY_BLOCKED_LABEL,
      errors: fixed ? [] : [TOPOLOGY_BLOCKER],
      warnings: [
        {
          level: 'warning',
          key: 'ash-relay:portal:relay-depot@9,9:idle',
          subject: 'instance:ash-relay',
          message: 'The portal entity at relay-depot (9, 9) leads nowhere',
        },
      ],
    },
    documents: [
      {
        kind: 'instance',
        code: 'ash-relay',
        name: 'Ash Relay',
        state: 'new',
        baseRevision: null,
        revision: null,
        draftRevision: revision,
        entry: { mode: 'fixed', mapCode: 'relay-camp', cellX: 32, cellY: 32, maps: ['relay-camp'] },
        reachable: fixed ? ['relay-camp', 'relay-depot'] : ['relay-camp'],
        required: ['relay-camp', 'relay-depot'],
        diff: {
          maps: { added: ['relay-camp', 'relay-depot'], removed: [] },
          portals: portals
            .map((portal) => ({ key: portal.key, change: 'added', before: null, after: portal }))
            .sort((a, b) => a.key.localeCompare(b.key)),
          layout: [
            { mapCode: 'relay-camp', change: 'placed', before: null, after: { x: 0, y: 0 } },
            { mapCode: 'relay-depot', change: 'placed', before: null, after: { x: 1, y: 0 } },
          ],
          spawn: {
            change: 'redirected',
            before: null,
            after: { sourceMapCode: 'relay-camp', sourceCellX: 32, sourceCellY: 32, random: false },
          },
          changed: true,
        },
        findings: fixed ? [] : [TOPOLOGY_BLOCKER],
        before: null,
        after: {
          nodes: [
            { code: 'relay-camp', x: 0, y: 0 },
            { code: 'relay-depot', x: 1, y: 0 },
          ],
          edges: portals,
          spawn: { sourceMapCode: 'relay-camp', sourceCellX: 32, sourceCellY: 32, random: false },
        },
        maps: [
          {
            code: 'relay-camp',
            name: 'Relay Camp',
            state: 'draft',
            populationId: 'pop-1',
            draftRevision: 3,
            portals: 2,
          },
          {
            code: 'relay-depot',
            name: 'Relay Depot',
            state: 'persisted',
            populationId: '',
            draftRevision: null,
            portals: 2,
          },
        ],
      },
    ],
  };
};
/** The publication impact of the approved topology. */
const IMPACT = {
  revision: 2,
  digest: 'sha256:2',
  review: 'sha256:review',
  topology: {
    revision: 2,
    digest: 'sha256:topology-2',
    status: 'ready',
    label: 'Ready for review · candidate revision 2',
  },
  saga: {
    code: 'ash-relay',
    world: 'ash-relay',
    families: { quests: { inserted: 1, rebound: 0, inSync: 0, differsKept: 0, conflict: 0 } },
    record: { code: 'ash-relay', status: 'inserted', fields: [] },
    renders: 1,
    fallbacks: 1,
    populations: 1,
    providers: 2,
    items: ['hatchet', 'relay-rifle'],
  },
  bindings: [
    {
      itemId: 'hatchet',
      source: 'fallback',
      target: 'bafkreihatchetfallback',
      previous: '',
      state: 'stored',
      maps: ['relay-camp'],
      conflicts: [],
    },
    {
      itemId: 'relay-rifle',
      source: 'render',
      target: 'bafkreirelayriflerender',
      previous: 'bafkreirelayriflelive',
      state: 'stored',
      maps: ['relay-camp'],
      conflicts: [],
    },
  ],
  maps: [
    {
      code: 'relay-camp',
      state: 'draft',
      revision: 3,
      created: false,
      populationId: 'pop-1',
      publishes: true,
      bindings: ['relay-rifle'],
      portals: true,
      preview: 'redrawn from the published placements',
      instance: 'ash-relay',
    },
    {
      code: 'relay-depot',
      state: 'reused',
      revision: 4,
      created: false,
      populationId: '',
      publishes: false,
      bindings: [],
      portals: false,
      preview: 'kept',
      instance: 'ash-relay',
    },
  ],
  instances: [
    {
      code: 'ash-relay',
      name: 'Ash Relay',
      revision: null,
      created: true,
      candidate: { baseRevision: null, draftRevision: 1 },
      content: [
        'the world of the saga: its documents, quests, actions and conf',
        'map relay-camp publishes its placements',
      ],
      topology: {
        changed: true,
        maps: { added: ['relay-camp', 'relay-depot'], removed: [] },
        portals: { added: 2, removed: 0, redirected: 0 },
        layout: { moved: 0, placed: 2 },
        spawn: 'redirected',
      },
      sagas: [],
      runtime: true,
    },
    {
      code: 'harbor',
      name: 'Harbor',
      revision: 7,
      created: false,
      candidate: null,
      content: ['it names relay-rifle, whose binding changes'],
      topology: null,
      sagas: ['salt-road'],
      runtime: true,
    },
  ],
  universes: [],
  runtime: ['ash-relay', 'harbor'],
  servers: [
    {
      serverId: 'harbor-a',
      instanceCode: 'harbor',
      url: 'https://server.cyberia.test/harbor',
      state: 'ready',
      build: 'abcdef0123456789',
      releaseId: '',
      worldVersion: 'a'.repeat(64),
      seq: 12,
      lastSeen: '2026-11-02T10:07:00.000Z',
    },
    {
      serverId: 'harbor-b',
      instanceCode: 'harbor',
      url: 'https://server.cyberia.test/harbor',
      state: 'draining',
      build: 'abcdef0123456789',
      releaseId: '',
      worldVersion: 'a'.repeat(64),
      seq: 9,
      lastSeen: '2026-11-02T10:07:00.000Z',
    },
  ],
};
/** A publication that made the saga stable, then asked the game servers of its worlds to reload. */
const STABLE = {
  revision: 2,
  digest: 'sha256:stable-2',
  publicationId: 'run-3',
  publishedAt: '2026-11-02T10:08:00.000Z',
};
const PUBLICATION_RUN = {
  ...run(
    'run-3',
    [
      runStep('preflight', 'preflight', 'Publication preflight', 'done'),
      runStep('saga', 'saga', 'Publish the saga', 'done'),
      runStep('instances', 'instances', 'Apply the world topology', 'done', {
        output: { written: [{ code: 'ash-relay', from: 1, to: 2 }], kept: [] },
      }),
      runStep('universes', 'universes', 'Apply the universe topology', 'done', { output: { written: [], kept: [] } }),
      runStep('verify', 'verify', 'Verify the published content', 'done', {
        required: true,
        output: { topology: [], unrendered: [], items: 4 },
      }),
      runStep('stable', 'stable', 'Make the saga stable', 'done', {
        required: true,
        output: { status: 'stable', stable: STABLE },
      }),
      runStep('reload', 'reload', 'Ask the game servers to reload', 'done', {
        output: {
          worlds: ['ash-relay', 'harbor'],
          versions: { 'ash-relay': 'b'.repeat(64), harbor: 'c'.repeat(64) },
          unplanned: [],
          requested: [{ serverId: 'harbor-c', instanceCode: 'harbor', id: 'run-3:1' }],
          status: 'partial',
          states: [
            { code: 'ash-relay', status: 'awaiting-boot' },
            { code: 'harbor', status: 'reload-requested' },
          ],
        },
      }),
    ],
    {
      outcome: 'published',
      label: 'Published · revision 2 is the stable saga · world ash-relay unlisted · runtime partial',
      revision: 2,
      digest: 'sha256:2',
      world: 'ash-relay',
      listed: false,
      stable: STABLE,
      runtime: { status: 'partial', worlds: [], requested: 1 },
      operations: [],
      warnings: [],
    },
  ),
  basis: { revision: 2, digest: 'sha256:2', newest: 2, world: 'ash-relay' },
};
/** The game servers of that publication: no process of its own world yet, and a replica that failed its reload. */
const serverProcess = (serverId, status, extra = {}) => ({
  serverId,
  url: 'https://server.cyberia.test/harbor',
  name: '',
  state: 'ready',
  seq: 9,
  build: 'abcdef0123456789',
  releaseId: '',
  worldVersion: 'c'.repeat(64),
  current: true,
  status,
  reload: null,
  reloaded: null,
  startedAt: '2026-11-02T10:00:00.000Z',
  lastSeen: '2026-11-02T10:09:00.000Z',
  ...extra,
});
const RUNTIME = (status = 'reload-failed') => ({
  publicationId: 'run-3',
  revision: 2,
  world: 'ash-relay',
  content: { status: 'published', stable: STABLE },
  requested: true,
  status: 'partial',
  convergence: status === 'reload-failed' ? 'reload-failed' : 'reload-requested',
  worlds: [
    {
      code: 'ash-relay',
      expected: 'b'.repeat(64),
      published: 'b'.repeat(64),
      changed: false,
      status: 'awaiting-boot',
      convergence: 'awaiting-boot',
      listed: false,
      available: false,
      processes: [],
      endpoints: [],
    },
    {
      code: 'harbor',
      expected: 'c'.repeat(64),
      published: 'c'.repeat(64),
      changed: false,
      status: 'partial',
      convergence: status === 'reload-failed' ? 'reload-failed' : 'reload-requested',
      listed: true,
      available: true,
      processes: [
        serverProcess('harbor-a', 'ready'),
        serverProcess('harbor-c', status, {
          worldVersion: 'a'.repeat(64),
          current: false,
          reload: {
            id: 'run-3:1',
            mode: 'full',
            requestedBy: 'system:saga-auto-run',
            requestedAt: '2026-11-02T10:08:00.000Z',
          },
          reloaded: { id: 'run-3:1', ok: false, message: 'engine unreachable', at: '2026-11-02T10:08:30.000Z' },
        }),
      ],
      endpoints: [
        { url: 'https://server.cyberia.test/harbor', processes: 2, ready: 1, draining: 0, stale: 0, converged: false },
      ],
    },
  ],
  checkedAt: '2026-11-02T10:09:10.000Z',
});
const RUN_EVENTS = [
  {
    sequence: 1,
    action: 'run.started',
    actor: 'moderator-1',
    subject: '',
    reason: 'Started on revision 1',
    at: '2026-11-02T10:02:00.000Z',
  },
  {
    sequence: 2,
    action: 'llm.sent',
    actor: 'system',
    subject: 'generation 3 · quests',
    reason: 'Compose the quests: collect, kill · try 1',
    at: '2026-11-02T10:03:00.000Z',
  },
  {
    sequence: 3,
    action: 'run.ended',
    actor: 'system',
    subject: '',
    reason: 'Ready for approval · revision 2',
    at: '2026-11-02T10:04:00.000Z',
  },
];
const REPORT = {
  saga: { code: 'ash-relay', name: 'Ash Relay' },
  source: { kind: 'candidate', revision: 2, digest: 'sha256:2' },
  statuses: REPORT_STATUS,
  generatedAt: '2026-11-02T10:00:00.000Z',
  gates: REPORT_GATES.map(({ id, label }) => ({
    id,
    label,
    status: id === 'visual' ? 'blocked' : id === 'gameplay' ? 'pending' : 'pass',
    errors: id === 'visual' ? 1 : 0,
    warnings: 0,
    pending: id === 'gameplay' ? 1 : 0,
    excluded: 0,
    rows: 1,
  })),
  counts: { error: 1, warning: 0, pending: 2, ok: 1, excluded: 0 },
  rows: [
    {
      key: 'draft:market:relay-exchange',
      category: 'world',
      gate: 'economy',
      subject: 'market relay-exchange',
      status: 'pending',
      level: 'pending',
      remedy: 'publish',
      message: `The publication creates it. ${DRAFT.reason}`,
      draft: 'market:relay-exchange',
      link: { view: 'drafts', draft: 'market:relay-exchange' },
    },
    {
      key: 'quest:relay-first',
      category: 'quests',
      gate: 'gameplay',
      subject: 'relay-first',
      status: 'pending',
      level: 'pending',
      remedy: 'publish',
      message: 'The publication writes it',
      link: { view: 'action-engine', questCode: 'relay-first' },
    },
    {
      key: 'item:relay-rifle',
      category: 'items',
      gate: 'visual',
      subject: 'relay-rifle',
      status: 'missing-render',
      level: 'error',
      remedy: 'generate',
      message: 'Missing required world render — no active or valid candidate render',
      sagas: ['ash-relay', 'frontier'],
      link: { view: 'procedural', action: 'generate-item', itemId: 'relay-rifle' },
    },
    {
      key: 'map:relay-camp',
      category: 'maps',
      gate: 'spatial',
      subject: 'relay-camp',
      status: 'shared',
      level: 'ok',
      remedy: 'none',
      message: 'shared with frontier',
      sagas: ['ash-relay', 'frontier'],
      instances: ['frontier-world'],
    },
  ],
  usage: {
    items: [
      {
        itemId: 'relay-rifle',
        owned: false,
        status: 'dependency',
        label: 'Valid shared dependency',
        path: 'quest relay-first gives relay-rifle',
        reason: '',
        render: {
          state: 'candidate',
          label: 'Valid render candidate',
          reason: 'Valid candidate — pending publication',
          cid: 'cid-1',
        },
      },
      {
        itemId: 'hatchet',
        owned: true,
        definition: 'weapon.hatchet',
        status: 'used',
        label: 'Valid candidate item',
        path: 'action relay-stall sells hatchet',
        reason: '',
        render: {
          state: 'fallback',
          label: 'Valid fallback render',
          reason: 'Valid fallback render — a quality warning: the publication binds it',
          cid: 'cid-hatchet',
        },
      },
    ],
    documents: [],
  },
  world: {
    code: 'ash-relay',
    economyCode: { stored: 'standard', next: 'standard' },
    drafts: [
      {
        domain: 'market',
        code: 'relay-exchange',
        reason: DRAFT.reason,
        base: null,
        current: null,
        op: 'create',
        total: 3,
        changes: Object.entries(DRAFT.data).map(([key, after]) => ({ path: [key], op: 'add', after })),
      },
    ],
  },
  graphs: {
    gameplay: {
      nodes: [
        { id: 'saga:ash-relay', kind: 'saga', label: 'Ash Relay', status: 'defined' },
        { id: 'quest.relay-first', kind: 'quest', label: 'Relay First', status: 'defined', source: 'ash-relay' },
        { id: 'weapon.relay-rifle', kind: 'weapon', label: 'Relay Rifle', status: 'shared', source: 'frontier' },
      ],
      edges: [
        { from: 'saga:ash-relay', to: 'quest.relay-first', type: 'offers' },
        { from: 'quest.relay-first', to: 'weapon.relay-rifle', type: 'reward' },
      ],
    },
    narrative: {
      nodes: [
        { id: 'saga:ash-relay', kind: 'saga', label: 'Ash Relay', status: 'defined' },
        {
          id: 'character.drift-merchant',
          kind: 'character',
          label: 'Drift Merchant',
          status: 'foundation',
          source: 'foundation',
          link: null,
        },
        {
          id: 'quest.relay-first',
          kind: 'quest',
          label: 'Relay First',
          status: 'defined',
          source: 'ash-relay',
          link: { view: 'action-engine', questCode: 'relay-first' },
        },
        {
          id: 'weapon.relay-rifle',
          kind: 'weapon',
          label: 'Relay Rifle',
          status: 'shared',
          source: 'frontier',
          link: null,
        },
      ],
      edges: [
        { from: 'saga:ash-relay', to: 'quest.relay-first', type: 'starts' },
        { from: 'character.drift-merchant', to: 'quest.relay-first', type: 'offers' },
        { from: 'quest.relay-first', to: 'weapon.relay-rifle', type: 'reward' },
      ],
    },
    composition: {
      nodes: [
        { id: 'saga:ash-relay', kind: 'saga', label: 'Ash Relay', status: 'defined' },
        { id: 'map.relay-camp', kind: 'map', label: 'Relay Camp', status: 'shared', source: 'frontier', link: null },
        { id: 'instance:frontier-world', kind: 'instance', label: 'frontier-world', status: 'world', link: null },
      ],
      edges: [
        { from: 'saga:ash-relay', to: 'map.relay-camp', type: 'place' },
        { from: 'map.relay-camp', to: 'instance:frontier-world', type: 'in world' },
      ],
    },
  },
  sync: null,
  review: 'sha256:review',
};
const catalogRow = (code, fields) => {
  const row = {
    code,
    name: code,
    description: `The ${code} saga.`,
    source: { present: true, modifiedAt: '2026-11-02T10:00:00.000Z' },
    artifact: { present: true },
    workspace: { status: 'in-sync', updatedAt: '2026-11-02T10:00:00.000Z' },
    release: null,
    workflow: null,
    counts: { maps: 1, places: 0, items: 3, quests: 1, actions: 1, dialogues: 2 },
    shared: { maps: [], items: 0 },
    instances: [code],
    placement: { maps: { done: 1, total: 1 }, quests: { done: 0, total: 1 }, actions: { done: 1, total: 1 } },
    updatedAt: '2026-11-02T10:00:00.000Z',
    ...fields,
  };
  return {
    ...row,
    lifecycle: {
      seedAvailable: row.source.present,
      domainImported: row.workspace.status !== 'absent',
      workflowExists: Boolean(row.workflow),
      workflowActive: Boolean(row.workflow),
    },
  };
};
const CATALOG = {
  data: [
    catalogRow('frontier', {}),
    catalogRow('ash-relay', {
      name: 'Ash Relay',
      artifact: { present: false },
      workspace: { status: 'absent', updatedAt: null },
      workflow: { _id: 'wf-1', stage: 'draft', revision: 1, generation: { attempt: 1, status: 'completed' } },
      counts: { maps: 0, places: 1, items: null, quests: 1, actions: 1, dialogues: null },
      instances: [],
    }),
  ],
  total: 2,
  page: 1,
  limit: 8,
  releases: [{ releaseId: 'v1', status: 'active' }],
  capabilities: { sources: true, artifact: true },
};
const SYNC = {
  saga: { code: 'ash-relay', name: 'Ash Relay' },
  applied: false,
  counts: { assigned: 0, kept: 0, choose: 1, conflict: 0, failed: 0, omitted: 0 },
  entries: [
    {
      kind: 'quest',
      code: 'relay-first',
      outcome: 'choose',
      detail: '2 entities carry drift-merchant: choose the provider',
      candidates: [
        { mapCode: 'relay-camp', cellX: 2, cellY: 3, mapRevision: 4 },
        { mapCode: 'relay-camp', cellX: 9, cellY: 9, mapRevision: 4 },
      ],
    },
  ],
  reviewed: { 'quest:relay-first': 1, 'map:relay-camp': 4 },
};

/** The Final Review of revision 2: one summary over the report and the impact it reads, with its blocking findings. */
const FINAL_REVIEW = (approval, blockers = []) => ({
  revision: 2,
  summary: {
    blockers,
    counts: { blocking: blockers.length, warnings: 1, fallbacks: 1, maps: 1, worlds: 2, universes: 1, external: 1 },
    includes: [
      { id: 'content', label: 'Saga content and shared dependencies', detail: '9 documents to write' },
      {
        id: 'procedural',
        label: 'Procedural maps, populations, item renders and catalog bindings',
        detail: '1 map population · 1 render · 1 fallback render · 2 catalog bindings',
      },
      { id: 'bindings', label: 'Quest, action, provider and dialogue bindings', detail: '4 documents · 2 providers' },
      { id: 'world', label: 'World and economy configuration', detail: 'market relay-exchange (create)' },
      { id: 'topology', label: 'World topology and Universe membership', detail: '1 world · 1 universe change' },
    ],
    stages: [
      { id: 'metadata', label: 'Metadata', ready: true, detail: 'Revision 2 is valid · 2' },
      { id: 'procedural', label: 'Procedural', ready: true, detail: 'Run run-2 approved · snapshot snap' },
      { id: 'topology', label: 'World topology', ready: true, detail: 'Candidate 2 approved · Ready' },
    ],
    decisions: {
      sharedMaps: [{ code: 'relay-camp', owners: ['foundation'] }],
      providers: [],
      listing: { world: 'ash-relay', listed: false },
    },
  },
  review: 'sha256:review',
  impact: 'sha256:impact',
  approval,
  state: approval
    ? { status: 'approved', reason: '' }
    : { status: blockers.length > 0 ? 'blocked' : 'ready', reason: blockers[0] ?? '' },
  operations: {
    digest: 'sha256:plan',
    steps: [
      { id: 'preflight', title: 'Publication preflight' },
      {
        id: 'saga',
        title: 'Publish the saga',
        operation: {
          domain: 'saga import',
          resources: ['saga ash-relay', 'world ash-relay'],
          expected: 'sha256:review',
          payload: 'sha256:2',
        },
      },
    ],
  },
  report: {
    ...REPORT,
    rows: [
      ...REPORT.rows,
      {
        key: 'item:hatchet:fallback',
        category: 'items',
        gate: 'visual',
        subject: 'hatchet',
        status: 'fallback',
        level: 'warning',
        remedy: 'none',
        message: 'Valid fallback render — a quality warning',
      },
    ],
  },
  plan: IMPACT,
});

describe.skipIf(!driver || !browserBinary)('Saga Engine in a browser', () => {
  let browser, server, page, script;
  const calls = [];
  const errors = [];
  const runs = { metadata: null, procedural: null, topology: null, publication: null };
  let approval = null;
  let validations = 0;
  let empty = false;
  let blocked = false;
  let recommended = false;
  let proposed = false;
  let ownedBlocked = null;
  let noop = false;
  let noWorkflows = false;
  let cleanable = true;
  let savedDrafts = null;
  let proceduralApproval = null;
  let topology = null;
  /** The refusal the next topology approval answers, once. */
  let topologyRefusal = '';
  let reviewApproval = null;
  /** The blocking findings the Final Review answers. */
  let reviewBlockers = [];
  let candidateFails = false;
  /** The refusal the next start of the metadata run answers, once. */
  let metadataRefusal = '';
  /** The stale state the workflow answers: a live dependency that changed after its baseline. */
  let stale = null;
  let workflowButton;
  const current = (extra = {}) =>
    workflow({
      metadataRun: runs.metadata,
      proceduralRun: runs.procedural,
      topologyRun: runs.topology,
      publicationRun: runs.publication,
      approval,
      approved: Boolean(approval),
      proceduralApproval,
      proceduralApproved: Boolean(proceduralApproval),
      topology: topology && {
        revision: topology.revision,
        digest: topology.digest,
        source: topology.source,
        current: true,
        runId: topology.runId,
        checks: topology.checks,
        edits: [],
      },
      topologyApproved: Boolean(topology?.approved),
      reviewApproval,
      finalReviewApproved: Boolean(reviewApproval),
      publicationState: runs.publication ? 'published' : 'not-started',
      ...(empty && {
        latest: { ...candidate(1, 'shell'), definitions: 0, digest: 'sha256:empty' },
        candidates: [candidate(1, 'shell')],
      }),
      ...(blocked && { stage: 'findings', validation: BLOCKED }),
      ...(recommended && { stage: 'checked', validation: RECOMMENDED }),
      ...(proposed && { generations: [...workflow().generations, PROPOSAL] }),
      ...(ownedBlocked && { stage: 'findings', validation: ownedBlocked }),
      ...(noop && { stage: 'findings', validation: BLOCKED, generations: [...workflow().generations, NO_OP] }),
      ...(runs.metadata && {
        latest: candidate(2, 'generated'),
        candidates: [candidate(1, 'generated'), candidate(2, 'generated')],
        drafts: savedDrafts ?? [DRAFT],
      }),
      ...(approval && { stage: 'approved' }),
      ...(stale && {
        stage: 'stale',
        stale,
        next: STALE_NEXT,
        phases: workflow().phases.map((phase) => ({
          ...phase,
          status: ['review', 'publication'].includes(phase.id) ? 'todo' : 'stale',
        })),
        locks: { metadata: STALE_NEXT, procedural: STALE_NEXT, topology: STALE_NEXT, review: STALE_NEXT },
      }),
      ...extra,
    });
  const notes = () => page.evaluate(() => window.notes.map(({ status, html }) => `${status}: ${html}`));
  /** Opens a tab as a moderator does: the work area that holds a view first, then the view. */
  const tab = async (id) => {
    const area = await page.evaluate(
      (view) =>
        document.querySelector(`[role="tab"][data-tab="${view}"]`)?.closest('.saga-engine-tabs > [role="tabpanel"]')
          ?.dataset.panel ?? '',
      id,
    );
    if (area) await page.locator(`.saga-engine-tabs > .editor-tab-list > [data-tab="${area}"]`).click();
    if (area !== id) await page.locator(`[role="tab"][data-tab="${id}"]`).click();
  };
  /** Takes the stub back to the workflow with definitions and no AI run, on the saga list. */
  const resetMetadata = async () => {
    runs.metadata = null;
    empty = false;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    await page.locator('.saga-engine-tabs > .editor-tab-list > [data-tab="workspace"]').click();
  };

  beforeAll(async () => {
    const result = await build({
      stdin: {
        contents: `import {SagaEngineCyberia} from './src/client/components/cyberia/SagaEngineCyberia.js';
        import {NotificationManager} from './src/client/components/core/NotificationManager.js';
        import {Modal} from './src/client/components/core/Modal.js';
        import {CssCyberiaDark} from './src/client/components/cyberia-portal/CssCyberiaPortal.js';
        import {Css} from './src/client/components/core/Css.js';
        import {StudioCyberia} from './src/client/components/cyberia/StudioCyberia.js';
        window.notes = [];
        // Each Studio editor a link opens, as its route and parameters: this page offers none of them.
        window.opened = [];
        StudioCyberia.open = (route, params) => {
          window.opened.push({ route, params });
          return false;
        };
        // The Cyberia theme the Studio runs in, loaded as the application loads it.
        await Css.loadThemes([CssCyberiaDark]);
        NotificationManager.Push = async (options) => window.notes.push(options);
        // A dialog the test names in window.interactive waits for its answer and leaves the DOM first, as the real one does.
        window.interactive = new Set();
        window.realConfirm = Modal.RenderConfirm;
        Modal.RenderConfirm = async (options) => {
          if (!window.interactive.has(options.id)) return { status: 'confirm' };
          const holder = document.createElement('div');
          holder.className = 'test-dialog ' + options.id;
          holder.innerHTML = (await options.html()) +
            '<button type="button" class="test-confirm">' + options.confirmLabel + '</button>' +
            '<button type="button" class="test-cancel">Cancel</button>';
          document.body.append(holder);
          const status = await new Promise((done) => {
            holder.querySelector('.test-confirm').onclick = () => done('confirm');
            holder.querySelector('.test-cancel').onclick = () => done('cancelled');
          });
          holder.remove();
          return { status, values: {} };
        };
        window.testConfirm = Modal.RenderConfirm;
        window.Modal = Modal;
        window.SagaEngineCyberia = SagaEngineCyberia;
        document.querySelector('#mount').innerHTML = await SagaEngineCyberia.render({
          appStore: {Data: {user: {main: {model: {user: {role: 'moderator'}}}}}}
        });
        window.mounted = true;`,
        resolveDir: process.cwd(),
        sourcefile: 'saga-engine-test.js',
      },
      bundle: true,
      format: 'esm',
      write: false,
      logLevel: 'silent',
      alias: {
        'socket.io/client-dist/socket.io.esm.min.js': resolve(
          'node_modules/socket.io/client-dist/socket.io.esm.min.js',
        ),
      },
    });
    script = result.outputFiles[0].text;
    const grid = readFileSync(resolve('node_modules/ag-grid-community/dist/ag-grid-community.min.js'), 'utf8');
    server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const send = (data, status = 200) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(status === 200 ? { status: 'success', data } : { status: 'error', message: data }));
      };
      if (path === '/engine.js' || path === '/grid.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(path === '/engine.js' ? script : grid);
      }
      if (path === '/') {
        res.setHeader('Content-Type', 'text/html');
        return res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
          <script id="underpost-build-manifest" type="application/json">${JSON.stringify(manifest)}</script>
          <script>globalThis.html = globalThis.css = (parts, ...values) => parts.reduce((text, part, i) => text + part + (values[i] ?? ''), '');</script>
          <script src="/grid.js"></script>
          <style class="theme-style"></style>
          <style>body{margin:12px;font:16px sans-serif;background:#111b2b;color:#e5efff}.hide{display:none!important}</style>
          <div id="mount"></div><script type="module" src="/engine.js"></script></html>`);
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      if (path.startsWith('/api/v1/'))
        calls.push({ method: req.method, path, query: url.search, body: body ? JSON.parse(body) : null });
      if (path.endsWith('/cyberia-saga-workflow/wf-1/validate')) {
        validations += 1;
        const valid = validations === 1;
        approval = valid
          ? { revision: 2, digest: 'sha256:2', by: 'moderator-1', at: '2026-11-02T10:05:00.000Z' }
          : null;
        return send(
          current({
            stage: valid ? 'approved' : 'findings',
            validation: {
              revision: 2,
              digest: 'sha256:2',
              ok: valid,
              checkedAt: '2026-11-02T10:01:00.000Z',
              findings: valid
                ? []
                : [
                    {
                      id: 'quest.relay-first',
                      message: 'provider names unknown definition character.nobody',
                      path: ['definitions', 0, 'provider'],
                    },
                  ],
              warnings: [],
            },
          }),
        );
      }
      if (path.endsWith('/cyberia-saga-workflow/wf-1/report')) return send(REPORT);
      if (path.endsWith('/cyberia-saga-workflow/wf-1/candidates')) {
        if (JSON.parse(body).drafts?.length) savedDrafts = JSON.parse(body).drafts;
        return send(current());
      }
      if (path.endsWith('/cyberia-saga-workflow/wf-1/procedural-review'))
        return send(PROCEDURAL_REVIEW(Boolean(proceduralApproval)));
      if (path.endsWith('/cyberia-saga-workflow/wf-1/procedural/approve')) {
        proceduralApproval = PROCEDURAL_REVIEW(true).approval;
        return send(proceduralApproval);
      }
      if (path.endsWith('/cyberia-saga-workflow/wf-1/topology')) return send(topology);
      if (path.endsWith('/cyberia-saga-workflow/wf-1/topology/approve')) {
        if (topologyRefusal) {
          const message = topologyRefusal;
          topologyRefusal = '';
          return send(message, 409);
        }
        topology = topologyView(2, { approved: true });
        return send(topology);
      }
      if (path.endsWith('/cyberia-saga-workflow/wf-1/final-review'))
        return send(FINAL_REVIEW(reviewApproval, reviewBlockers));
      if (path.endsWith('/cyberia-saga-workflow/wf-1/final-review/approve')) {
        reviewApproval = {
          ...JSON.parse(body),
          maps: ['relay-camp'],
          plan: 'sha256:plan',
          revision: 2,
          digest: 'sha256:2',
          by: 'moderator',
          at: '2026-11-02T10:07:00.000Z',
        };
        return send(reviewApproval);
      }
      if (path.endsWith('/cyberia-saga-workflow/wf-1/runtime')) return send(runs.publication ? RUNTIME() : null);
      if (path.endsWith('/cyberia-saga-workflow/wf-1/runtime/reload'))
        return send({
          ...RUNTIME('reload-requested'),
          asked: [{ serverId: 'harbor-c', instanceCode: 'harbor', id: 'run-3:2' }],
        });
      const runPath =
        /\/cyberia-saga-workflow\/wf-1\/runs\/(metadata|procedural|topology|publication)(\/[a-z]+)?$/.exec(path);
      if (runPath) {
        const [, kind, action] = runPath;
        if (kind === 'metadata' && !action && req.method === 'POST' && metadataRefusal) {
          const refusal = metadataRefusal;
          metadataRefusal = '';
          return send(refusal, 400);
        }
        if (action === '/events')
          return send({ runId: 'run-1', events: RUN_EVENTS, last: 3, sequence: 3, more: false });
        if (action === '/reset' && req.method === 'GET') return send(RESET_IMPACT);
        if (action === '/reset') {
          runs[kind] = null;
          return send(null);
        }
        runs[kind] = {
          metadata: METADATA_RUN,
          procedural: PROCEDURAL_RUN,
          topology: TOPOLOGY_RUN,
          publication: PUBLICATION_RUN,
        }[kind];
        if (kind === 'topology') topology = topologyView(1);
        return send(runs[kind]);
      }
      if (path.endsWith('/cyberia-saga-workflow/wf-1/generations/2'))
        return send({
          ...workflow().generations[1],
          state: { done: STEPS, package: { ...PACKAGE, saga: { ...PACKAGE.saga, name: 'Generated' } } },
        });
      if (path.endsWith('/cyberia-saga-workflow/wf-1') && req.method === 'DELETE')
        return send({ _id: 'wf-1', sagaCode: 'ash-relay' });
      if (path.endsWith('/cyberia-saga-workflow/wf-1/reset') && req.method === 'POST') return send(current());
      if (path.endsWith('/cyberia-saga-workflow/wf-1/generations') && req.method === 'POST') return send(current());
      if (path.endsWith('/cyberia-saga-workflow/wf-1/generations/3/review')) return send(PROPOSAL_REVIEW);
      if (path.endsWith('/cyberia-saga-workflow/wf-1/generations/3/reject')) {
        proposed = false;
        return send(current());
      }
      // The seed of frontier opens the one workflow of the stub; another package of ash-relay conflicts.
      if (path.endsWith('/cyberia-saga-workflow') && req.method === 'POST')
        return JSON.parse(body).package && JSON.parse(body).package.saga.code !== 'frontier'
          ? send(
              'Your workflow of saga ash-relay holds revision 1 (sha256:1), not this package: open it and save the package there, or give the package another saga.code',
              409,
            )
          : send(current());
      if (path.endsWith('/cyberia-saga-workflow/options')) return send(STUB_OPTIONS);
      if (path.endsWith('/cyberia-saga-workflow/seed/frontier'))
        return send({
          sagaCode: 'frontier',
          file: 'src/content/sagas/frontier.json',
          package: { ...PACKAGE, saga: { ...PACKAGE.saga, code: 'frontier', name: 'Frontier' } },
          modifiedAt: '2026-11-02T10:00:00.000Z',
        });
      if (path.endsWith('/cyberia-saga-workflow/wf-1/context') && req.method === 'PUT')
        return send(current({ context: { ...workflow().context, ...JSON.parse(body) } }));
      if (path.endsWith('/cyberia-saga-workflow/wf-1/cleanup'))
        return req.method === 'POST'
          ? send(
              current({
                latest: candidate(2, 'cleaned'),
                candidates: [candidate(1, 'generated'), candidate(2, 'cleaned')],
                validation: { ...RECOMMENDED, revision: 2, digest: 'sha256:2', warnings: [] },
              }),
            )
          : send(cleanable ? CLEANUP : NO_CLEANUP);
      if (path.endsWith('/cyberia-saga-workflow/wf-1')) return send(current());
      const read = path.match(/\/cyberia-saga-workflow\/wf-1\/candidates\/(\d+)$/);
      if (read)
        return candidateFails
          ? send('The candidate store does not answer', 503)
          : send({ ...candidate(Number(read[1]), 'generated'), package: PACKAGE });
      if (path.endsWith('/cyberia-saga-workflow'))
        return send(
          noWorkflows
            ? { data: [], total: 0, page: 1, totalPages: 0 }
            : { data: [workflow()], total: 1, page: 1, totalPages: 1 },
        );
      if (path.endsWith('/cyberia-saga/catalog'))
        return send({
          ...CATALOG,
          data: CATALOG.data.filter(({ code }) => code.includes(url.searchParams.get('q') ?? '')),
        });
      if (path.endsWith('/cyberia-saga/report/frontier'))
        return send({ ...REPORT, saga: { code: 'frontier', name: 'frontier' }, source: { kind: 'artifact' } });
      if (path.endsWith('/cyberia-saga/sync/ash-relay'))
        return req.method === 'POST'
          ? send({ ...SYNC, applied: true, counts: { ...SYNC.counts, choose: 0, assigned: 1 } })
          : send(SYNC);
      if (path.endsWith('/cyberia-saga'))
        return send({
          data: [
            {
              code: 'ash-relay',
              name: 'Ash Relay',
              mapCodes: ['relay-camp'],
              itemIds: [],
              questCodes: [],
              actionCodes: [],
            },
          ],
          total: 1,
        });
      if (path.endsWith('/cyberia-procedural-job') && req.method === 'POST') return send('Stopped by the test', 400);
      return send({ data: [], total: 0, page: 1, totalPages: 0 });
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    browser = await driver.chromium.launch({ executablePath: browserBinary, headless: true, args: ['--no-sandbox'] });
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => window.mounted && document.querySelector('.saga-engine-catalog-workflow'));
    workflowButton = () => page.locator('.saga-engine-catalog-workflow[data-id="wf-1"]');
  }, 60000);

  afterAll(async () => {
    await browser?.close();
    await new Promise((done) => (server ? server.close(done) : done()));
  });

  it('lists the sagas of the host with the state of each source, and filters them', async () => {
    const cards = page.locator('.saga-engine-catalog-rows .saga-engine-card');
    expect(await cards.count()).toBe(2);
    const imported = await cards.nth(0).textContent();
    expect(imported).toContain('Seed in the content source');
    expect(imported).toContain('Imported, as built');
    expect(imported).toContain('No workflow of yours');
    expect(imported).toContain('Quests placed 0/1');
    const draft = await cards.nth(1).textContent();
    expect(draft).toContain('Not built');
    expect(draft).toContain('Not imported');
    expect(draft).toContain('Your workflow: Draft, not checked · revision 1');
    expect(await page.locator('.saga-engine-workflows-rows').count()).toBe(0);
    expect(await page.locator('.saga-engine-catalog-open').count()).toBe(1);
    expect(await page.locator('.saga-engine-catalog-workflow').count()).toBe(1);
    expect(await page.locator('.saga-engine-catalog-seed').count()).toBe(1);
    expect(await page.locator('.saga-engine-catalog-create').count()).toBe(0);
    expect(await page.locator('.saga-engine-catalog-remove').count()).toBe(1);
    await page.locator('.saga-engine-filter-more summary').click();
    await page.locator('[data-block="catalog"][data-key="workspace"]').selectOption('in-sync');
    await page.waitForFunction(() =>
      document.querySelector('.saga-engine-catalog-status').textContent.includes('saga(s)'),
    );
    expect(calls.filter(({ path }) => path === '/api/v1/cyberia-saga/catalog').at(-1).query).toContain(
      'workspace=in-sync',
    );
    await page.locator('[data-block="catalog"][data-key="workspace"]').selectOption('');
    await page.locator('[data-block="catalog"][data-key="q"]').fill('ash');
    await page.waitForFunction(
      () => document.querySelectorAll('.saga-engine-catalog-rows .saga-engine-card').length === 1,
    );
    await page.locator('[data-block="catalog"][data-key="q"]').fill('');
    await page.waitForFunction(
      () => document.querySelectorAll('.saga-engine-catalog-rows .saga-engine-card').length === 2,
    );
  });

  it('creates the workflow of a seed in one click and opens it on Metadata', async () => {
    await page.locator('.saga-engine-catalog-seed[data-code="frontier"]').click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get('tab') === 'metadata-run');
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/api/v1/cyberia-saga-workflow/seed/frontier' }),
    );
    const created = calls.filter(({ method, path }) => method === 'POST' && path === '/api/v1/cyberia-saga-workflow');
    expect(created.at(-1).body.package.saga.code).toBe('frontier');
    expect(new URL(page.url()).searchParams.get('workflow')).toBe('wf-1');
    expect(await page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected')).toBe('true');
    await page.locator('.saga-engine-tabs > .editor-tab-list > [data-tab="workspace"]').click();
  });

  it('starts a saga from JSON: reads its identity, keeps text that does not parse, and opens the workflow that holds another package', async () => {
    await page.locator('[name="saga-engine-start-mode"][value="json"]').check();
    expect(await page.locator('.saga-engine-start-generate').isHidden()).toBe(true);
    expect(await page.locator('.saga-engine-start-identity').isHidden()).toBe(true);
    const text = page.locator('.saga-engine-json-text');
    const broken = '{ "saga": { "code": "ash-relay" ';
    await text.fill(broken);
    expect(await page.locator('#saga-engine-json-state').textContent()).toContain('The text is not JSON');
    expect(await page.locator('.saga-engine-json-start').isDisabled()).toBe(true);
    expect(await page.locator('.saga-engine-json-rework').isVisible()).toBe(true);
    expect(await text.inputValue()).toBe(broken);
    await text.fill(JSON.stringify({ ...PACKAGE, saga: { ...PACKAGE.saga, code: '' } }));
    expect(await page.locator('.saga-engine-json-code-field').isVisible()).toBe(true);
    expect(await page.locator('.saga-engine-json-start').isDisabled()).toBe(true);
    await text.fill(JSON.stringify({ ...PACKAGE, saga: { ...PACKAGE.saga, name: 'Uploaded' } }));
    expect(await page.locator('#saga-engine-json-state').textContent()).toBe(
      'Saga ash-relay · Uploaded · 2 definitions',
    );
    expect(await page.locator('.saga-engine-json-code-field').isHidden()).toBe(true);
    await page.locator('.saga-engine-json-start').click();
    await page.waitForSelector('.saga-engine-json-open');
    expect(await page.locator('.saga-engine-json-conflict').textContent()).toContain(
      'Your workflow of saga ash-relay holds revision 1',
    );
    const uploads = calls.filter(({ method, path }) => method === 'POST' && path === '/api/v1/cyberia-saga-workflow');
    expect(uploads.at(-1).body.package.saga.name).toBe('Uploaded');
    await page.locator('.saga-engine-json-open').click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get('workflow') === 'wf-1');
    const opened = calls.filter(({ method, path }) => method === 'POST' && path === '/api/v1/cyberia-saga-workflow');
    expect(opened.at(-1).body).toEqual({ sagaCode: 'ash-relay' });
    await page.locator('.saga-engine-tabs > .editor-tab-list > [data-tab="workspace"]').click();
    await page.locator('[name="saga-engine-start-mode"][value="generate"]').check();
  });

  it('checks the code of a new saga: a seed takes Create from seed, your workflow continues, and a free code takes Generate Saga', async () => {
    const code = page.locator('.saga-engine-new-code');
    /** Waits until the code state reads a text, with its white space as a browser shows it. */
    const reads = (text) =>
      page.waitForFunction(
        (expected) =>
          document.querySelector('.saga-engine-code-state').textContent.replace(/\s+/g, ' ').includes(expected),
        text,
      );
    const state = page.locator('.saga-engine-code-state');
    const generate = page.locator('.saga-engine-generate-saga');
    expect(await page.locator('[name="saga-engine-start-mode"]:checked').getAttribute('value')).toBe('generate');
    expect(
      await page.locator('.saga-engine-start-generate .saga-engine-customization').getAttribute('open'),
    ).toBeNull();
    expect(await page.locator('.saga-engine-start-generate').textContent()).toContain(
      'Leave the premise and the options empty to let AI invent the saga.',
    );
    expect(await page.locator('#saga-engine-code-hint').textContent()).toContain('never changes');
    await code.fill('frontier');
    await reads('holds a seed of frontier');
    expect(await generate.isDisabled()).toBe(true);
    expect(await state.locator('.saga-engine-code-seed').isVisible()).toBe(true);
    await page.locator('[name="saga-engine-start-mode"][value="manual"]').check();
    expect(await page.locator('.saga-engine-new').isDisabled()).toBe(true);
    await page.locator('[name="saga-engine-start-mode"][value="generate"]').check();
    await code.fill('ash-relay');
    await reads('You have a workflow on ash-relay');
    expect(await generate.isDisabled()).toBe(false);
    await code.fill('relay-watch');
    await reads('No saga holds code relay-watch');
    expect(await generate.isDisabled()).toBe(false);
    await code.fill('');
    await page.waitForFunction(() => document.querySelector('.saga-engine-code-state').textContent === '');
  });

  it('generates a fully random saga from the New saga form in one action, and opens its progress', async () => {
    empty = true;
    await page.locator('.saga-engine-new-code').fill('relay-watch');
    await page.locator('.saga-engine-new-name').fill('Relay Watch');
    const posted = calls.length;
    await page.locator('.saga-engine-generate-saga').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('Generate Saga started')));
    await page.waitForSelector('.saga-metadata-run .saga-metadata-card');
    expect(new URL(page.url()).searchParams.get('workflow')).toBe('wf-1');
    expect(await page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected')).toBe('true');
    const sent = calls.slice(posted).filter(({ method }) => method !== 'GET');
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/v1/cyberia-saga-workflow',
      'PUT /api/v1/cyberia-saga-workflow/wf-1/context',
      'POST /api/v1/cyberia-saga-workflow/wf-1/runs/metadata',
    ]);
    expect(sent[0].body).toEqual({
      sagaCode: 'relay-watch',
      context: { prompt: '', saga: { code: 'relay-watch', name: 'Relay Watch', description: '' } },
    });
    expect(sent[1].body).toEqual({ prompt: '' });
    expect(sent[2].body).toEqual({ revision: 1, narrative: {} });
    expect(
      calls
        .slice(posted)
        .some(({ path, query }) => path === '/api/v1/cyberia-saga/catalog' && query.includes('q=relay-watch')),
    ).toBe(true);
    expect(await page.locator('.saga-engine-initial').count()).toBe(0);
    expect(await page.locator('.saga-engine-metadata-review button:visible', { hasText: 'Generate' }).count()).toBe(0);
    expect(await page.locator('.saga-metadata-run button:visible', { hasText: 'Generate' }).count()).toBe(0);
    expect(await page.locator('.saga-engine-new-code').inputValue()).toBe('');
    await resetMetadata();
  });

  it('keeps the workflow and the inputs of a generation the server did not start, and starts it once from Metadata review', async () => {
    empty = true;
    metadataRefusal = 'Generation settings: tone is one of adventure, politics, tragic, comedy';
    await page.locator('.saga-engine-new-code').fill('relay-watch');
    await page.locator('.saga-engine-new-prompt').fill('A drowned relay');
    await page.locator('.saga-engine-start-generate .saga-engine-customization summary').click();
    await page.locator('.saga-engine-start-generate [data-block="narrative"][data-key="tone"]').selectOption('comedy');
    const posted = calls.length;
    await page.locator('.saga-engine-generate-saga').click();
    const card = page.locator('.saga-engine-metadata-review .saga-engine-initial');
    await card.waitFor();
    expect(await card.locator('[role="alert"]').textContent()).toContain(
      'The generation did not start: Generation settings: tone is one of',
    );
    expect(await card.locator('.saga-engine-initial-premise').inputValue()).toBe('A drowned relay');
    expect(await card.locator('[data-block="narrative"][data-key="tone"]').inputValue()).toBe('comedy');
    expect(await card.locator('.saga-engine-customization').getAttribute('open')).not.toBeNull();
    expect(await card.locator('.saga-engine-initial-start').textContent()).toContain('Generate Saga');
    await card.locator('[data-block="narrative"][data-key="tone"]').selectOption('tragic');
    await card.locator('.saga-engine-initial-start').click();
    await page.waitForSelector('.saga-metadata-run .saga-metadata-card');
    await card.waitFor({ state: 'detached' });
    const starts = calls
      .slice(posted)
      .filter(({ method, path }) => method === 'POST' && path === '/api/v1/cyberia-saga-workflow/wf-1/runs/metadata');
    expect(starts.map(({ body }) => body.narrative.tone)).toEqual(['comedy', 'tragic']);
    expect(
      calls
        .slice(posted)
        .filter(({ method, path }) => method === 'POST' && path === '/api/v1/cyberia-saga-workflow')
        .map(({ body }) => body.sagaCode),
    ).toEqual(['relay-watch', 'ash-relay']);
    expect(await page.evaluate(() => window.SagaEngineCyberia.inputs.size)).toBe(0);
    await resetMetadata();
  });

  it('opens the one workflow of the moderator on a saga on Metadata, with its eight phases and the next action', async () => {
    await page.evaluate(() => {
      window.SagaEngineCyberia.openTab('topology');
      window.SagaEngineCyberia.openTab('workspace');
    });
    await workflowButton().click();
    await page.waitForSelector('.saga-engine-phase');
    expect(await page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected')).toBe('true');
    expect(new URL(page.url()).searchParams.get('tab')).toBe('metadata-run');
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'GET',
        path: '/api/v1/cyberia-saga-workflow/wf-1',
      }),
    );
    expect(await page.locator('.saga-engine-phase strong').allTextContents()).toEqual([
      'Metadata review',
      'Procedural Auto Run',
      'Procedural review',
      'World Topology Auto Run',
      'World topology review',
      'Final review',
      'Publication',
    ]);
    expect(await page.locator('.saga-engine-phase-open[aria-current="step"] strong').textContent()).toBe(
      'Metadata review',
    );
    await page.mouse.move(0, 0);
    const phaseLooks = await page.$$eval('.saga-engine-phase-open', (buttons) =>
      buttons.map((button) => {
        const style = getComputedStyle(button);
        return { border: style.borderTopColor, background: style.backgroundColor, current: style.boxShadow };
      }),
    );
    expect(new Set(phaseLooks.map(({ border, background }) => `${border} ${background}`)).size).toBe(1);
    expect(phaseLooks[0].current).toContain('inset');
    expect(phaseLooks.slice(1).every(({ current }) => current === 'none')).toBe(true);
    expect(await page.locator('.saga-engine-next').textContent()).toBe(
      'Next: Validate revision 1: a valid package continues to the Procedural Auto Run',
    );
    const controls = await page.locator('[aria-label="Workflow controls"] button').allTextContents();
    expect(controls.map((text) => text.trim())).toEqual(['Reset workflow', 'Remove workflow']);
    await page.locator('.saga-engine-phase-open[data-phase="procedural"]').click();
    expect(await page.locator('[role="tab"][data-tab="procedural-run"]').getAttribute('aria-selected')).toBe('true');
    expect(new URL(page.url()).searchParams.get('tab')).toBe('procedural-run');
    // The address names the workflow and the view a phase opened: a refresh routes to it again.
    await page.evaluate(() => window.SagaEngineCyberia.route());
    expect(await page.locator('[role="tab"][data-tab="procedural-run"]').getAttribute('aria-selected')).toBe('true');
    await page.locator('.saga-engine-phase-open[data-phase="metadata"]').click();
    expect(await page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected')).toBe('true');
    if (process.env.CYBERIA_UI_SCREENSHOTS) {
      await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
      for (const [name, width] of [
        ['desktop', 1280],
        ['mobile', 390],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await page.locator('.saga-engine-workflow').screenshot({
          path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, `saga-engine-workflow-${name}.png`),
        });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await tab('context');
    await page.waitForSelector('.saga-engine-generations .saga-activity');
    expect(await page.locator('.saga-engine-title').textContent()).toContain('Ash Relay');
    expect(
      await page.locator('.saga-engine-generations .saga-activity-event', { hasText: 'step.completed' }).count(),
    ).toBe(STEPS.length * 2);
    expect(await page.locator('.saga-engine-context .saga-engine-premise').textContent()).toContain('A relay keeper');
    expect(await page.locator('[data-context="saga.code"]').isDisabled()).toBe(true);
    expect(await page.locator('.saga-engine-context').textContent()).toContain('Generation 1');
  });

  it('shows the activity of a generation: each LLM request with its purpose, targets, provider, usage and timing, and no prompt', async () => {
    const activity = page.locator('.saga-engine-generations .studio-form-card').nth(1).locator('.saga-activity');
    const summary = (await activity.textContent()).replace(/\s+/g, ' ');
    expect(summary).toContain('completed · ran 43 s');
    expect(summary).toContain(
      'LLM: 6 requests · 5000 input and 1250 output tokens, 1 call with no reported usage · 0.0225 USD estimated at the stub price list, 1 call with no reported cost',
    );
    await activity.locator('summary').click();
    const quests = activity.locator('.saga-activity-event', { hasText: 'llm.response.received' }).nth(2);
    const answer = (await quests.textContent()).replace(/\s+/g, ' ');
    for (const text of [
      'quests',
      'Answer received: 1000 in, 250 out tokens · $0.0045 estimated at the stub price list',
      '42 s',
      'anthropic · claude-haiku-5-5',
      'collect, kill',
      'end_turn',
      'quest.relay-first',
      'quests · 0123456789ab',
    ])
      expect(answer).toContain(text);
    expect(
      await activity.locator('.saga-activity-event', { hasText: 'llm.response.received' }).last().textContent(),
    ).toContain('usage not reported · cost not reported');
    expect(await activity.textContent()).not.toContain('A relay keeper');
    expect(
      await page.locator('.saga-engine-generations .studio-form-card').first().locator('.saga-activity').textContent(),
    ).toContain('No LLM request');
  });

  it('shows the findings of a generated package no candidate took, and opens it in the package editor', async () => {
    const rejected = page.locator('.saga-engine-generations .studio-form-card').first();
    expect(await rejected.textContent()).toContain('1 content finding(s) of its package');
    await rejected.locator('.saga-engine-generation-action[data-action="propose"]').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('The package of generation 2')));
    expect(calls.map(({ path }) => path)).toContain('/api/v1/cyberia-saga-workflow/wf-1/generations/2');
    await page.waitForSelector('.saga-package-dirty .studio-form-dirty');
    await page.locator('.saga-package-reset').click();
    await tab('context');
  });

  it('keeps the narrative context free of narrative options and LLM settings, and explains the premise', async () => {
    const context = page.locator('.saga-engine-context');
    const form = await context.evaluate((node) => {
      const copy = node.cloneNode(true);
      copy.querySelector('.saga-engine-generations')?.remove();
      return copy.textContent;
    });
    expect(form).not.toMatch(/model|thinking|temperature|timeout|gemini|claude|anthropic/i);
    expect(await context.locator('.saga-engine-advanced').count()).toBe(0);
    expect(await context.locator('[data-block="narrative"]').count()).toBe(0);
    expect(await page.locator('.saga-engine-initial').count()).toBe(0);
    expect(await context.locator('[data-context="prompt"]').count()).toBe(0);
    expect(await context.textContent()).toContain(
      'An input of Generate Saga: it changes in Metadata review while the package is empty.',
    );
    expect(await page.locator('#saga-engine-description-hint').textContent()).toContain('summary players read');
    await page.locator('.saga-engine-context-save').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('Narrative context saved')));
    const saved = calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1/context').at(-1).body;
    expect(Object.keys(saved).sort()).toEqual(['reuse', 'saga', 'sagas']);
  });

  it('reworks the package in a workspace whose narrative options serve that rework only', async () => {
    await tab('metadata-run');
    await page.waitForSelector('.saga-engine-metadata-review .saga-engine-ai-rework');
    expect(await page.locator('.saga-engine-initial').count()).toBe(0);
    expect(await page.locator('.saga-engine-metadata-review button', { hasText: 'Generate' }).count()).toBe(0);
    expect(await page.locator('.saga-engine-refine[aria-label="Refine package"] button').allTextContents()).toEqual([
      expect.stringContaining('Repair with AI'),
      expect.stringContaining('Add Content with AI'),
      expect.stringContaining('Rework with AI'),
      expect.stringContaining('Clean Package'),
    ]);
    expect(await page.locator('.saga-metadata-run [role="toolbar"]').count()).toBe(0);
    await page.locator('.saga-engine-ai-rework').click();
    const workspace = page.locator('.saga-engine-rework');
    await workspace.waitFor();
    expect(await workspace.locator('legend').allTextContents()).toEqual([
      'Lore and setting',
      'Tone and culture',
      'Faction context',
      'Character naming pools',
    ]);
    expect(await workspace.locator('[data-block="narrative"][data-key="loreSource"] option').count()).toBe(1);
    await workspace.locator('.saga-engine-rework-instruction').fill('Give the bandits a second quest');
    await workspace.locator('[data-block="narrative"][data-key="tone"]').selectOption('comedy');
    await workspace.locator('[data-narrative-list="factionContext"][value="nova-republic"]').check();
    await workspace.locator('.saga-engine-rework-start').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('Rework queued')));
    expect(calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1/generations').at(-1)).toMatchObject({
      method: 'POST',
      body: {
        rework: { instruction: 'Give the bandits a second quest' },
        narrative: { tone: 'comedy', factionContext: 'nova-republic' },
      },
    });
    await workspace.waitFor({ state: 'detached' });

    const posted = calls.length;
    await page.locator('.saga-engine-ai-rework').click();
    await workspace.waitFor();
    expect(await workspace.locator('[data-block="narrative"][data-key="tone"]').inputValue()).toBe('');
    expect(await workspace.locator('[data-narrative-list="factionContext"]:checked').count()).toBe(0);
    await workspace.locator('.saga-engine-rework-back').click();
    await workspace.waitFor({ state: 'detached' });
    expect(calls.slice(posted).filter(({ path }) => path.endsWith('/generations'))).toEqual([]);
  });

  it('repairs blocking findings with no narrative option, and reviews its proposal before it becomes a revision', async () => {
    blocked = true;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    await page.waitForSelector('.saga-engine-metadata-review .saga-engine-ai-repair');
    expect(await page.locator('.saga-engine-metadata-review .saga-engine-ai-rework').count()).toBe(1);
    await page.locator('.saga-engine-ai-repair').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('Repair queued')));
    expect(calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1/generations').at(-1).body).toEqual({
      repair: true,
    });
    expect(await page.locator('.saga-engine-rework').count()).toBe(0);

    proposed = true;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    const card = page.locator('.saga-engine-operation');
    await page.waitForFunction(() =>
      document.querySelector('.saga-engine-operation')?.textContent.includes('The proposal passes every metadata gate'),
    );
    const text = (await card.textContent()).replace(/\s+/g, ' ');
    expect(text).toContain('Repair proposal · from revision 1 waits for your review');
    expect(text).toContain('Changed quest.relay-first');
    expect(text).toContain('1 changed path from revision 1');
    expect(text).toContain('Findings of revision 1 it resolves (1)');
    expect(text).toContain('Fully resolved: it clears 1 of the 1 finding of its request');
    expect(text).toContain('Repair proposal ready for review');
    expect(text).toContain(
      'LLM: 1 request · 13537 input and 3721 output tokens · 0.0032 USD estimated at the 2026-11-19 price list',
    );
    expect(await card.locator('button', { hasText: 'Accept Repair as revision 2' }).count()).toBe(1);
    expect(await card.locator('button', { hasText: 'Reject Proposal' }).count()).toBe(1);
    if (process.env.CYBERIA_UI_SCREENSHOTS) {
      await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
      await card.locator('.saga-activity-timeline summary').click();
      for (const [name, width] of [
        ['desktop', 1280],
        ['mobile', 390],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await page.locator('.saga-engine-metadata-review').screenshot({
          path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, `saga-engine-repair-proposal-${name}.png`),
        });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await card.locator('.saga-activity-timeline summary').click();
    }
    expect(await page.locator('.saga-engine-findings-title').textContent()).toContain(
      'Validation of revision 1, the current revision',
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/api/v1/cyberia-saga-workflow/wf-1/generations/3/review' }),
    );
    await card.locator('.saga-engine-generation-action[data-action="reject"]').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('is rejected')));
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/api/v1/cyberia-saga-workflow/wf-1/generations/3/reject' }),
    );
    await card.waitFor({ state: 'detached' });
    blocked = false;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
  });

  it('groups findings by owner, keeps Repair for the ones a world draft clears, opens the owner editor, and shows a repair that changed nothing', async () => {
    ownedBlocked = owned([...ECONOMY_FINDINGS, CATALOG_FINDING]);
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    await page.waitForSelector('.saga-engine-metadata-review [data-owner="economy"]');
    const repair = page.locator('.saga-engine-metadata-review .saga-engine-ai-repair');
    expect(await repair.isDisabled()).toBe(false);
    const economy = page.locator('.saga-engine-metadata-review [data-owner="economy"]');
    expect(await economy.locator('.saga-engine-findings-owner').textContent()).toBe('Economy · 2');
    expect(await economy.locator('.saga-engine-owner').textContent()).toContain(
      'Repair with AI may draft the economy document or change the saga',
    );
    expect(await economy.locator('.saga-engine-findings li').count()).toBe(2);
    await economy.locator('.saga-engine-owner-open').click();
    expect(await page.evaluate(() => window.opened.at(-1))).toEqual({
      route: 'cyberia-economy-engine',
      params: { economyCode: 'standard' },
    });
    const catalog = page.locator('.saga-engine-metadata-review [data-owner="item-catalog"]');
    expect(await catalog.locator('.saga-engine-owner').textContent()).toBe(
      'Repair with AI takes none. Correct them in its editor.',
    );

    ownedBlocked = owned([CATALOG_FINDING]);
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    await page.waitForFunction(() => document.querySelector('.saga-engine-ai-repair')?.disabled);
    expect(await page.locator('.saga-engine-review-state').textContent()).toContain(
      'Repair with AI takes none of them',
    );
    expect(await repair.getAttribute('title')).toBe('Revision 1 has no finding Repair with AI takes');
    ownedBlocked = null;

    noop = true;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    await page.waitForFunction(() =>
      document.querySelector('.saga-engine-operation')?.textContent.includes('Changed nothing'),
    );
    const card = (await page.locator('.saga-engine-operation').textContent()).replace(/\s+/g, ' ');
    expect(card).toContain('Repair · Changed nothing: no proposal, and revision 1 stays.');
    expect(card).not.toContain('failed');
    expect(await page.locator('.saga-engine-operation').getAttribute('aria-label')).toBe('Repair: Changed nothing');
    noop = false;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
  });

  it('adds content from the selected recommendations and an instruction in one request, with no narrative option', async () => {
    recommended = true;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    const toggle = page.locator('.saga-engine-metadata-review [data-request="coverage:capability:market"]');
    await toggle.waitFor();
    expect(await toggle.getAttribute('aria-pressed')).toBe('false');
    expect(await page.locator('.saga-engine-metadata-review .saga-engine-ai-repair').count()).toBe(1);
    await toggle.click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-request="coverage:capability:market"]')?.getAttribute('aria-pressed') === 'true',
    );
    const open = page.locator('.saga-engine-metadata-review .saga-engine-ai-addition');
    expect((await open.textContent()).replace(/\s+/g, ' ')).toContain('Add Content with AI (1)');
    await open.click();
    const workspace = page.locator('.saga-engine-addition');
    await workspace.waitFor();
    expect(await workspace.locator('[data-block="narrative"], [data-narrative-list]').count()).toBe(0);
    expect(await workspace.locator('.saga-engine-addition-count').textContent()).toBe('1');
    expect(await workspace.textContent()).toContain('What would you like to add?');
    await workspace.locator('.saga-engine-addition-instruction').fill('Add a bazaar keeper to the camp');
    await workspace.locator('.saga-engine-addition-start').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('Addition queued')));
    expect(calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1/generations').at(-1).body).toEqual({
      addition: { instruction: 'Add a bazaar keeper to the camp', findings: ['coverage:capability:market'] },
    });
    expect(await page.locator('.saga-engine-addition').count()).toBe(0);
    recommended = false;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
  });

  it('previews Clean Package from Metadata review with no change, keeps the vial a world uses with its dialogue, and applies only a change', async () => {
    const clean = page.locator('.saga-engine-metadata-review .saga-engine-clean');
    await clean.waitFor();
    const operations = await page
      .locator('.saga-engine-metadata-review [role="toolbar"][aria-label="Refine package"] button')
      .allTextContents();
    expect(operations.map((label) => label.trim())).toEqual(
      expect.arrayContaining(['Add Content with AI', 'Rework with AI', 'Clean Package']),
    );
    expect(await clean.isDisabled()).toBe(false);
    cleanable = false;
    let before = calls.length;
    await clean.click();
    const card = page.locator('.saga-engine-cleanup');
    await page.waitForFunction(() =>
      document.querySelector('.saga-engine-cleanup')?.textContent.includes('No safe removals found'),
    );
    expect(await card.locator('.saga-engine-cleanup-apply').count()).toBe(0);
    const kept = (await card.textContent()).replace(/\s+/g, ' ');
    expect(kept).toContain(
      'No safe removals found. 1 definition no gameplay path uses stays: another definition names it, and the validation reports it.',
    );
    expect(kept).toContain('1 Used in the saga');
    expect(kept).toContain('1 Named by a definition, no gameplay path');
    expect(kept).toContain('1 Referenced outside the package');
    expect(kept).not.toMatch(/\d+ used\b|in use/);
    expect(kept).toContain(
      'Named by a definition, no gameplay path character.julian-vance quest.relay-first names it in provider, but no map of the saga composes it',
    );
    expect(kept).toContain('This host cannot read every external source');
    expect(calls.slice(before).map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /api/v1/cyberia-saga-workflow/wf-1/cleanup',
    ]);
    await card.locator('.saga-engine-cleanup-close').click();
    await card.waitFor({ state: 'detached' });

    cleanable = true;
    before = calls.length;
    await clean.click();
    await page.waitForFunction(() =>
      document.querySelector('.saga-engine-cleanup')?.textContent.includes('1 definition to remove'),
    );
    const text = (await card.textContent()).replace(/\s+/g, ' ');
    expect(text).toContain('Removes (1) Unused, safe to remove resource.orphan No candidate document names it');
    expect(text).not.toContain('This host cannot read every external source');
    expect(text).toContain(
      'Keeps (1) Referenced outside the package resource.purplish-sap-vial-extracted The entity default resource of purplish-sap-vial',
    );
    expect(text).toContain(
      'default-purplish-sap-vial-extracted It stays, because resource.purplish-sap-vial-extracted stays.',
    );
    expect(text).toContain('default-orphan It goes with resource.orphan.');
    if (process.env.CYBERIA_UI_SCREENSHOTS) {
      await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
      await page.locator('.saga-engine-metadata-review').screenshot({
        path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, 'saga-engine-clean-package.png'),
      });
    }
    expect(calls.slice(before).every(({ method }) => method === 'GET')).toBe(true);
    await card.locator('.saga-engine-cleanup-apply').click();
    await page.waitForFunction(() =>
      window.notes.some(({ html }) => html.includes('The cleaned package is revision 2: valid and approved')),
    );
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/api/v1/cyberia-saga-workflow/wf-1/cleanup',
      body: { revision: 1, proposal: 'sha256:cleaned' },
    });
    await card.waitFor({ state: 'detached' });
    await page.evaluate(() => window.SagaEngineCyberia.reread());
  });

  it('gives Studio buttons one hover, press, focus and disabled state, and label text a moderator selects and copies', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const review = page.locator('.saga-engine-metadata-review');
    const open = review.locator('.saga-engine-open-package');
    await open.waitFor();
    const look = (locator) =>
      locator.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          background: style.backgroundColor,
          border: style.borderTopColor,
          outline: style.outlineStyle,
          select: style.userSelect,
          cursor: style.cursor,
          opacity: style.opacity,
          transition: style.transitionDuration,
        };
      });
    await page.mouse.move(0, 0);
    const rest = await look(open);
    expect(rest).toMatchObject({ select: 'text', cursor: 'pointer', transition: '0s' });
    await open.hover();
    const hovered = await look(open);
    expect(hovered.background).not.toBe(rest.background);
    expect(hovered.border).not.toBe(rest.border);
    await page.mouse.down();
    expect((await look(open)).background).not.toBe(hovered.background);
    await page.mouse.move(0, 0);
    await page.mouse.up();
    expect(await page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected')).toBe('true');

    await review.locator('.saga-engine-ai-rework').focus();
    await page.keyboard.press('Tab');
    const clean = review.locator('.saga-engine-clean');
    expect(await clean.evaluate((node) => node === document.activeElement && node.matches(':focus-visible'))).toBe(
      true,
    );
    expect((await look(clean)).outline).toBe('solid');
    let before = calls.length;
    await page.keyboard.press('Enter');
    await page.locator('.saga-engine-cleanup').waitFor();
    expect(calls.slice(before).map(({ path }) => path)).toContain('/api/v1/cyberia-saga-workflow/wf-1/cleanup');
    await page.locator('.saga-engine-cleanup-close').focus();
    await page.keyboard.press('Space');
    await page.locator('.saga-engine-cleanup').waitFor({ state: 'detached' });

    const box = await open.boundingBox();
    await page.mouse.move(box.x - 3, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    expect(await page.evaluate(() => getSelection().toString())).toContain('Open Semantic package');
    expect(await page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected')).toBe('true');
    await page.evaluate(() =>
      document.addEventListener('copy', () => (window.copied = getSelection().toString()), { once: true }),
    );
    await page.keyboard.press('Control+C');
    expect(await page.evaluate(() => window.copied)).toContain('Open Semantic package');
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Control+A');
    const all = await page.evaluate(() => getSelection().toString());
    for (const label of ['Rework with AI', 'Clean Package', 'Open Semantic package']) expect(all).toContain(label);

    before = calls.length;
    await open.click();
    expect(await page.locator('[role="tab"][data-tab="package"]').getAttribute('aria-selected')).toBe('true');
    const reset = page.locator('.saga-package-reset');
    await reset.waitFor();
    expect(await reset.isDisabled()).toBe(true);
    await page.mouse.move(0, 0);
    const idle = await look(reset);
    expect(idle).toMatchObject({ cursor: 'not-allowed', opacity: '0.4' });
    await reset.hover({ force: true });
    expect(await look(reset)).toEqual(idle);
    await page.emulateMedia({ reducedMotion: null });
    await tab('metadata-run');
  });

  it('keeps the procedural run closed until a revision is approved', async () => {
    await tab('procedural-run');
    await page.waitForSelector('.saga-procedural-run [role="toolbar"]');
    expect(
      await page.locator('.saga-procedural-run button', { hasText: 'Start Procedural Auto Run' }).isDisabled(),
    ).toBe(true);
    expect(await page.locator('.saga-procedural-run').textContent()).toContain(
      'Validate the newest revision in Metadata review first',
    );
  });

  it('generates an empty package from one entry point whose premise and narrative options serve that run, shows its progress and readiness, and approves its revision', async () => {
    await tab('metadata-run');
    expect(await page.locator('.saga-metadata-run [role="toolbar"]').count()).toBe(0);
    empty = true;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    const card = page.locator('.saga-engine-metadata-review .saga-engine-initial');
    await card.waitFor();
    expect(await page.locator('.saga-metadata-run').count()).toBe(0);
    expect(await page.locator('.saga-engine-metadata-review').textContent()).not.toContain('Not started');
    expect(await page.locator('button', { hasText: 'Generate with AI' }).count()).toBe(0);
    expect(await page.locator('.saga-engine-metadata-review button', { hasText: 'Generate Saga' }).count()).toBe(1);
    expect(await page.locator('.saga-engine-refine').count()).toBe(0);
    expect(await page.locator('.saga-engine-review-state').textContent()).toContain(
      'Revision 1 of saga ash-relay is empty',
    );
    expect(await card.locator('.saga-engine-customization').getAttribute('open')).toBeNull();
    expect(await card.textContent()).toContain('Leave the premise and the options empty to let AI invent the saga.');
    expect(await card.locator('legend').allTextContents()).toEqual([
      'Lore and setting',
      'Tone and culture',
      'Faction context',
      'Character naming pools',
    ]);
    const premise = await card.locator('.saga-engine-initial-premise').inputValue();
    expect(premise).toBe(await page.evaluate(() => window.SagaEngineCyberia.workflow.context?.prompt ?? ''));
    const posted = calls.length;
    await card.locator('.saga-engine-customization summary').click();
    await card.locator('[data-block="narrative"][data-key="spaceContext"]').selectOption('hyperspace');
    await card.locator('[data-block="narrative"][data-key="tone"]').selectOption('tragic');
    await card.locator('[data-narrative-list="characterContext"][value="mutagen_clans"]').check();
    await card.locator('[data-narrative-list="characterContext"][value="low_level_synthetics"]').check();
    await card.locator('.saga-engine-initial-start').click();
    await page.waitForSelector('.saga-metadata-run .saga-metadata-card');
    await card.waitFor({ state: 'detached' });
    empty = false;
    const sent = calls.slice(posted).filter(({ method }) => method !== 'GET');
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/v1/cyberia-saga-workflow',
      'POST /api/v1/cyberia-saga-workflow/wf-1/runs/metadata',
    ]);
    expect(sent[1].body).toEqual({
      revision: 1,
      narrative: { spaceContext: 'hyperspace', tone: 'tragic', characterContext: 'mutagen_clans,low_level_synthetics' },
    });
    expect(await page.locator('.saga-metadata-run button:visible', { hasText: 'Generate' }).count()).toBe(0);
    expect(await page.locator('.saga-metadata-run h3').textContent()).toBe('Generation progress');
    expect(await page.locator('.saga-metadata-run [role="status"]').textContent()).toContain('Ready');
    const summary = await page.locator('.saga-metadata-run .saga-metadata-cards').textContent();
    expect(summary).toContain('Ready for approval · revision 2');
    const compositions = await page.locator('.saga-metadata-run .saga-auto-compositions').textContent();
    expect(compositions).toContain('Map compositions');
    expect(compositions).toContain('Map relay-camp Passes');
    expect(compositions).toContain('1 floor · 1 portal · 2 bot');
    expect(compositions).toContain('Repaired: floor.ash-crust joined the composition');
    expect(summary).toContain('Valid candidate — pending publication: 3 rows');
    expect(summary).toContain('Action capabilities offered: shop, craft, storage, talk, quest-talk');
    expect(summary).toContain('World drafts: market relay-exchange. Review each one before you validate the revision.');
    expect(summary).toContain(
      'LLM: 2 requests · 2000 input and 400 output tokens (200 cached read, 0 cached write) · 0.0076 USD estimated at the stub price list',
    );
    expect(await page.locator('.saga-metadata-run button', { hasText: 'Review the world drafts' }).count()).toBe(1);
    expect(summary).not.toMatch(/apply|release/i);
    const phases = await page
      .locator('.saga-metadata-run .saga-metadata-timeline .saga-metadata-phase-name')
      .allTextContents();
    expect(phases).toEqual([
      'Metadata audit',
      'Schema migration',
      'Composition repair',
      'Generation and repair',
      'Content rules',
      'Metadata readiness',
    ]);
    await page.waitForFunction(
      () => document.querySelectorAll('.saga-metadata-run .saga-metadata-log li').length === 3,
    );
    expect(await page.locator('.saga-metadata-run .saga-metadata-log').textContent()).toContain(
      'LLM request sent · generation 3 · quests',
    );
    if (process.env.CYBERIA_UI_SCREENSHOTS) {
      await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
      await page.locator('.saga-metadata-run').screenshot({
        path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, 'saga-engine-metadata-run-ready.png'),
      });
    }
    expect(await page.locator('.saga-metadata-run button', { hasText: 'Approve' }).count()).toBe(0);
    await page.locator('.saga-engine-validate').click();
    await page.waitForFunction(() =>
      window.notes.some(({ html }) => html.includes('Revision 2 is valid and approved')),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga-workflow/wf-1/validate',
        body: { revision: 2 },
      }),
    );
    await page.locator('.saga-engine-continue').click();
    await page.waitForSelector('[role="tab"][data-tab="procedural-run"][aria-selected="true"]');
  });

  it('runs the procedural run of the approved revision and shows each map and render', async () => {
    await page.locator('.saga-procedural-run button', { hasText: 'Start Procedural Auto Run' }).click();
    await page.waitForSelector('.saga-procedural-run .saga-procedural-card');
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga-workflow/wf-1/runs/procedural',
        body: { revision: 2 },
      }),
    );
    const card = await page.locator('.saga-procedural-run .saga-procedural-cards').textContent();
    expect(card).toContain('Ready · review revision 2, then publish it');
    expect(card).toContain('Map relay-camp');
    expect(card).toContain(
      'Ready — draft available · Artwork ready: met · Renderable: met · Placement valid: met · Composition complete: met · Runtime valid: met · Grid 32 × 48 → 64 × 64 · 3 placements reused · 2 rebound · 1 relocated · 2 removed · 4 new entities · 1 extra kept · 1 overlap repaired · 5 visual overlaps allowed',
    );
    expect(card).toContain(
      'Map relay-depot · MetReady — no changes required · live map revision 4 validated · 9 placements · placement checks pass · 2 portals, at least 2',
    );
    expect(card).toContain('Procedural readiness · MetReady · every map, render and provider of revision 2');
    expect(card).toContain('Candidate readiness · Met with warningsReady · 1 warning · 39 pending publication');
    expect(card).toContain('Render of relay-rifle');
    expect(card).toContain('Genesis Template · approved · Item generation job-1 holds its render');
    expect(card).toContain('Render of hatchet');
    expect(card).toContain('Primitive fallback: a hexagon in #4a7bd1. There is no generator for weapon');
    expect(card).toContain('Provider of quest relay-first');
    expect(card).toContain('courier at relay-camp (2, 3) · recommended: confirm it in the final review');
  });

  it('reviews the procedural candidate with the entity default the runtime picks for each entity, and approves its exact run and snapshot', async () => {
    await page.locator('.saga-procedural-run button', { hasText: 'Open the procedural review' }).click();
    expect(await page.locator('[role="tab"][data-tab="procedural-review"]').getAttribute('aria-selected')).toBe('true');
    await page.waitForSelector('.procedural-review-entity');
    const review = page.locator('.procedural-review');
    expect(await review.locator('.procedural-review-head').textContent()).toContain('Not approved');
    expect(await review.locator('.procedural-review-head').textContent()).toContain('1 entity cannot fight');
    expect((await review.locator('.studio-form-mono').textContent()).replace(/\s+/g, ' ').trim()).toBe(
      'Revision 2 · procedural run run-2 · snapshot 5a0f3c2e9d81',
    );
    const courier = review.locator('.procedural-review-entity[data-entity="character.courier"]');
    expect(await courier.getAttribute('data-level')).toBe('ok');
    expect(await courier.textContent()).toContain('The runtime picks the bot default of courier, behavior provider');
    expect(await courier.locator('button').textContent()).toContain('Open in the package');
    const raider = review.locator('.procedural-review-entity[data-entity="character.raider"]');
    expect(await raider.getAttribute('data-level')).toBe('error');
    expect(await raider.locator('.procedural-review-problem li').allTextContents()).toEqual([
      'It wears no weapon',
      'No item it wears triggers an attack skill: it deals no damage',
    ]);
    const scrap = (await raider.locator('tbody tr').nth(1).locator('td').allTextContents()).map((text) => text.trim());
    expect(scrap).toEqual(['scrap', 'resource', 'Drop', 'Carried', '0', '0.4', 'Missing']);
    expect(await review.locator('caption').allTextContents()).toEqual(
      expect.arrayContaining(
        ['Maps', 'Renders the run made', 'What character.raider carries', 'Map audio'].map((text) =>
          expect.stringContaining(text),
        ),
      ),
    );
    expect(await review.textContent()).toContain(
      'The publication seeds the default: music exploration, 16 event bindings',
    );

    await review.locator('.procedural-review-approve').click();
    await expect.poll(() => review.locator('.procedural-review-head').textContent()).toContain('Approved');
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga-workflow/wf-1/procedural/approve',
        body: { runId: 'run-2', snapshot: 'sha256:5a0f3c2e9d81aa' },
      }),
    );
    expect(await review.locator('.procedural-review-approve').count()).toBe(0);
  });

  it('runs the World Topology Auto Run, opens the review of its blocked candidate, shows the candidate a Studio saved once the editor returns, shows a refusal and approves the exact candidate once', async () => {
    // The state the earlier phases leave: revision 2 approved, its procedural candidate approved.
    const before = { approval, runs: { ...runs }, proceduralApproval, topology, reviewApproval };
    approval = { revision: 2, digest: 'sha256:2', by: 'moderator-1', at: '2026-11-02T10:05:00.000Z' };
    runs.procedural = PROCEDURAL_RUN;
    proceduralApproval = PROCEDURAL_REVIEW(true).approval;
    runs.topology = null;
    runs.publication = null;
    topology = null;
    reviewApproval = null;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    try {
      await tab('topology');
      expect(await page.locator('[role="tab"][data-tab="topology"]').getAttribute('aria-selected')).toBe('true');
      expect(await page.locator('[role="tab"][data-tab="topology-run"]').getAttribute('aria-selected')).toBe('true');
      await page.locator('.saga-topology-run button', { hasText: 'Start World Topology Auto Run' }).click();
      await page.waitForSelector('.saga-topology-run .saga-topology-card');
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: 'POST',
          path: '/api/v1/cyberia-saga-workflow/wf-1/runs/topology',
          body: { revision: 2 },
        }),
      );
      const card = await page.locator('.saga-topology-run .saga-topology-cards').textContent();
      expect(card).toContain('Topology candidate 1');
      expect(card).toContain(TOPOLOGY_BLOCKER.message);
      expect(card).not.toContain('Decisions for you');
      for (const name of ['Pause', 'Resume', 'Stop', 'Continue without this step'])
        expect(await page.locator('.saga-topology-run').getByRole('button', { name, exact: true }).isVisible()).toBe(
          false,
        );
      await page.locator('.saga-topology-run button', { hasText: 'Open the topology review' }).click();
      expect(await page.locator('[role="tab"][data-tab="topology-review"]').getAttribute('aria-selected')).toBe('true');
      expect(Object.fromEntries(new URL(page.url()).searchParams)).toMatchObject({
        workflow: 'wf-1',
        tab: 'topology-review',
      });
      await page.waitForSelector('.saga-engine-topology .topology-review-document');
      expect(await page.locator('.saga-topology-run').isVisible()).toBe(false);
      const review = page.locator('.saga-engine-topology');
      expect(await review.locator('#topology-review-title').textContent()).toBe('World Topology Review');
      expect(await review.locator('.topology-review-head').textContent()).toContain('Blocked');
      expect(
        await review
          .locator('.topology-review-summary')
          .evaluate((list) =>
            [...list.querySelectorAll('dt')].map((term) => [
              term.textContent.trim(),
              term.nextElementSibling.textContent.trim(),
            ]),
          ),
      ).toEqual([
        ['World', 'Ash Relay · ash-relay'],
        ['Required maps', '2 · relay-camp, relay-depot'],
        ['Spawn', 'relay-camp (32, 32)'],
        ['Target universe', 'None'],
        ['Universe membership', 'Live: none · candidate: none'],
        ['Portals', '1 · 1 added'],
        ['Required maps reached', '1 of 2 · not reached: relay-depot'],
        ['Blockers', '1'],
        ['Warnings', '1'],
        ['Candidate', 'revision 1 · topology-1'],
      ]);
      expect(await review.locator('.topology-review-finding-error').first().textContent()).toBe(
        TOPOLOGY_BLOCKER.message,
      );
      const approve = review.locator('.topology-review-approve');
      expect((await approve.textContent()).trim()).toBe('Approve World Topology');
      expect(await approve.isDisabled()).toBe(true);
      expect(await review.locator('#topology-review-why').textContent()).toContain('Resolve each blocker first');
      const world = review.locator('.topology-review-document[data-code="ash-relay"]');
      const changes = await world
        .locator('.topology-review-changes')
        .evaluate((list) =>
          [...list.querySelectorAll('dt')].map((term) => [
            term.textContent.trim(),
            term.nextElementSibling.textContent.trim(),
          ]),
        );
      expect(changes).toEqual([
        ['Maps', '+ relay-camp, + relay-depot'],
        ['Portals added', 'relay-depot (1, 1) → relay-camp (20, 20) · inter-portal'],
        ['Layout', 'relay-camp placed to cell 0, 0; relay-depot placed to cell 1, 0'],
        ['Spawn', 'none (a random cell) → relay-camp (32, 32)'],
        [
          'Reachability',
          'From relay-camp: relay-camp · required maps of the saga: relay-camp reached, relay-depot not reached',
        ],
      ]);
      expect(await world.textContent()).toContain('No live document.');
      const nodes = world.locator('.topology-review-instance-ash-relay-after .graph-layout-node');
      expect(await nodes.count()).toBe(2);
      expect(await nodes.first().getAttribute('aria-label')).toContain(
        'Relay Camp, relay-camp, Added · Spawn · Draft map',
      );
      const added = world.locator('.topology-review-instance-ash-relay-after .graph-layout-edge.tone-added');
      expect(await added.count()).toBe(1);

      await review.locator('.topology-review-finding-error ~ .topology-review-edit').first().click();
      expect(await page.evaluate(() => window.opened.at(-1))).toEqual({
        route: 'cyberia-instance-engine',
        params: { instanceCode: 'ash-relay', population: null, saga: 'wf-1' },
      });

      // The Instance Studio saved the missing portal to the candidate, then returns to the review address:
      // the Saga Engine reads the workflow again and shows the saved candidate.
      topology = topologyView(2);
      const reads = calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1').length;
      await page.evaluate(() => {
        window.SagaEngineCyberia.openTab('metadata-run');
        history.replaceState(history.state, '', `${location.pathname}?workflow=wf-1&tab=topology-review`);
        return window.SagaEngineCyberia.route();
      });
      expect(calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1').length).toBeGreaterThan(reads);
      expect(await page.locator('[role="tab"][data-tab="topology-review"]').getAttribute('aria-selected')).toBe('true');
      await page.waitForFunction(() =>
        document.querySelector('.topology-review-head')?.textContent.includes('Ready for approval'),
      );
      expect(await review.locator('.topology-review-head').textContent()).toContain('Candidate 2');
      expect(await review.locator('.topology-review-finding-error').count()).toBe(0);
      expect(
        await world.locator('.topology-review-instance-ash-relay-after .graph-layout-edge-label').textContent(),
      ).toBe('2 portals · added');
      topologyRefusal = 'The topology candidate is at revision 3: review it again, then approve it';
      await review.locator('.topology-review-approve').click();
      await page.waitForFunction(() =>
        document.querySelector('.topology-review-problem')?.textContent.includes('revision 3'),
      );
      expect(await review.locator('.topology-review-problem').getAttribute('role')).toBe('alert');
      expect(await review.locator('.topology-review-head').textContent()).toContain('Not approved');
      await review.locator('.topology-review-approve').dblclick();
      await page.waitForFunction(() =>
        window.notes.some(({ html }) => html.includes('World topology candidate 2 is approved')),
      );
      const approvals = calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1/topology/approve');
      expect(approvals.map(({ body }) => body)).toEqual([
        { revision: 2, digest: 'sha256:topology-2' },
        { revision: 2, digest: 'sha256:topology-2' },
      ]);
      expect(await review.locator('.topology-review-problem').textContent()).toBe('');
      expect(await review.locator('.topology-review-head').textContent()).toContain('Approved · candidate 2');
      expect(await review.locator('.topology-review-approve').count()).toBe(0);
      expect(await review.locator('#topology-review-why').textContent()).toContain(`Read only. ${TOPOLOGY_LOCK}.`);
      for (const edit of await review.locator('.topology-review-edit').all())
        expect(await edit.isDisabled()).toBe(true);
      if (process.env.CYBERIA_UI_SCREENSHOTS) {
        await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
        for (const [name, width] of [
          ['desktop', 1280],
          ['mobile', 390],
        ]) {
          await page.setViewportSize({ width, height: 900 });
          await page.locator('.saga-engine-topology').screenshot({
            path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, `saga-engine-topology-${name}.png`),
          });
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      }
      await review.locator('.topology-review-next').click();
      expect(await page.locator('[role="tab"][data-tab="review"]').getAttribute('aria-selected')).toBe('true');
      await page.waitForSelector('.saga-final-review-card');
    } finally {
      ({ approval, proceduralApproval, topology, reviewApproval } = before);
      topologyRefusal = '';
      Object.assign(runs, before.runs);
      await page.evaluate(() => window.SagaEngineCyberia.reread());
    }
  });

  it('approves the Final Review from one summary, publishes it to the live database in one action, and shows the database and runtime results apart', async () => {
    const shoot = async (selector, name) => {
      if (!process.env.CYBERIA_UI_SCREENSHOTS) return;
      await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
      for (const [size, width] of [
        ['desktop', 1280],
        ['mobile', 390],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await page.locator(selector).screenshot({
          path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, `${name}-${size}.png`),
        });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    };
    // The state the earlier phases leave: revision 2, its procedural run and its world topology approved.
    const before = { approval, runs: { ...runs }, proceduralApproval, topology, reviewApproval };
    approval = { revision: 2, digest: 'sha256:2', by: 'moderator-1', at: '2026-11-02T10:05:00.000Z' };
    runs.procedural = PROCEDURAL_RUN;
    proceduralApproval = PROCEDURAL_REVIEW(true).approval;
    runs.topology = TOPOLOGY_RUN;
    topology = topologyView(2, { approved: true });
    runs.publication = null;
    reviewApproval = null;
    reviewBlockers = [
      'Item relay-rifle binds revision bafkreirelay, but the content store holds no definition for it: run the Procedural Auto Run again',
    ];
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    try {
      await tab('review');
      await page.waitForSelector('.saga-final-review-card[data-status="blocked"]');
      const card = page.locator('.saga-final-review-card');
      expect((await card.locator('h3').textContent()).trim()).toBe(`Blocked · ${reviewBlockers[0]}`);
      expect(await card.locator('.saga-final-review-blockers li').allTextContents()).toEqual(reviewBlockers);
      expect(await card.locator('.saga-final-review-counts dd').first().textContent()).toBe('1');
      expect(await card.locator('.saga-final-review-approve').isDisabled()).toBe(true);
      await shoot('.saga-final-review-card', 'saga-final-review-blocked');
      reviewBlockers = [];
      await card.locator('.saga-final-review-reload').click();
      await page.waitForSelector('.saga-final-review-card[data-status="ready"]');
      expect((await card.locator('h3').textContent()).trim()).toBe('Ready for approval');
      expect(await card.locator('.saga-final-review-blockers').count()).toBe(0);
      expect(await card.locator('.saga-final-review-counts dt').allTextContents()).toEqual([
        'Blocking findings',
        'Warnings',
        'Affected maps',
        'Affected worlds',
        'Universe changes',
        'External configuration changes',
      ]);
      expect(await card.locator('.saga-final-review-counts dd').allTextContents()).toEqual([
        '0',
        '1',
        '1',
        '2',
        '1',
        '1',
      ]);
      expect(
        await card
          .locator('.saga-final-review-list')
          .first()
          .locator('li')
          .evaluateAll((items) => items.map((item) => item.firstChild.textContent.trim())),
      ).toEqual([
        'Saga content and shared dependencies',
        'Procedural maps, populations, item renders and catalog bindings',
        'Quest, action, provider and dialogue bindings',
        'World and economy configuration',
        'World topology and Universe membership',
      ]);
      expect(await card.locator('.saga-final-review-warnings summary').textContent()).toContain('1 warning');
      const details = page.locator('.saga-final-review-details');
      expect(await details.evaluate((node) => node.open)).toBe(false);
      await shoot('.saga-final-review-card', 'saga-final-review');

      expect((await card.locator('.saga-final-review-decisions').textContent()).replace(/\s+/g, ' ')).toContain(
        'The publication changes the structure of map relay-camp, which foundation shares: the approval covers it.',
      );
      expect(await card.getByRole('checkbox', { name: /structural changes/ }).count()).toBe(0);
      await card.getByRole('checkbox', { name: 'List world ash-relay for players' }).check();

      await details.locator('summary').first().click();
      expect(await page.locator('.saga-final-review-section h4').first().textContent()).toBe('Publication plan · plan');
      expect(
        (await page.locator('.saga-final-review-plan li').allTextContents()).map((text) =>
          text.replace(/\s+/g, ' ').trim(),
        ),
      ).toEqual(['Publication preflight', 'Publish the saga · saga import · saga ash-relay, world ash-relay']);
      const relay = page.locator('.saga-final-review-providers li').filter({ hasText: 'quest relay-first' });
      await relay.getByRole('combobox', { name: 'Provider cell of quest relay-first' }).selectOption({
        label: 'relay-camp (9, 12)',
      });
      const map = page.locator('.saga-final-review-maps > li', { hasText: 'relay-camp' });
      expect(await map.textContent()).toContain('Source: the draft of map population pop-1, revision 3');
      await map.getByRole('button', { name: 'Open the map draft in the Map Engine' }).click();
      expect(await page.evaluate(() => window.opened.at(-1))).toEqual({
        route: 'cyberia-map-engine',
        params: { population: null, saga: 'wf-1', mapCode: 'relay-camp' },
      });
      const reused = page.locator('.saga-final-review-maps > li', { hasText: 'relay-depot' });
      expect(await reused.getByRole('button', { name: 'Open the map draft in the Map Engine' }).count()).toBe(0);
      expect((await details.locator('.saga-impact caption').allTextContents()).map((text) => text.trim())).toEqual([
        'Saga content: documents the import writes',
        'Maps',
        'Worlds',
        'Game servers of the changed worlds (ash-relay, harbor)',
      ]);

      await card.getByRole('button', { name: 'Approve Final Review' }).click();
      await page.waitForSelector('.saga-publish-card');
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: 'POST',
          path: '/api/v1/cyberia-saga-workflow/wf-1/final-review/approve',
          body: {
            review: 'sha256:review',
            impact: 'sha256:impact',
            providers: [
              { kind: 'quest', code: 'relay-first', ...RELAY_CELLS[1] },
              { kind: 'action', code: 'relay-stall', ...RELAY_CELLS[0] },
            ],
            list: ['ash-relay'],
          },
        }),
      );

      const publication = page.locator('.saga-publish-card');
      expect(await publication.locator('h3').textContent()).toBe('Publish revision 2 to the live database');
      expect(await publication.textContent()).toContain('A running cyberia-server is not required.');
      expect(await publication.textContent()).toContain('Lists world ash-relay for players');
      expect(await page.locator('.saga-engine-publication [role="toolbar"]').isVisible()).toBe(false);
      for (const name of ['Pause', 'Resume', 'Stop', 'Continue without this step'])
        expect(await page.getByRole('button', { name, exact: true }).filter({ visible: true }).count()).toBe(0);
      await shoot('.saga-publish-card', 'saga-publication');
      await publication.getByRole('checkbox', { name: 'Request hot reload on currently active game servers' }).check();
      await publication.getByRole('button', { name: 'Publish to Live Database' }).click();
      await page.waitForFunction(() =>
        document.querySelector('.saga-publish-card h3')?.textContent.includes('is in the live database'),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: 'POST',
          path: '/api/v1/cyberia-saga-workflow/wf-1/runs/publication',
          body: { revision: 2, reload: true },
        }),
      );
      const result = page.locator('.saga-publish-result');
      expect(await result.locator('dt').allTextContents()).toEqual(['Database publication', 'Runtime']);
      expect(await result.locator('.saga-publish-chip').textContent()).toBe('Published');
      await page.waitForSelector('.saga-publish-runtime .saga-runtime');
      const runtime = page.locator('.saga-publish-runtime');
      expect(await runtime.locator('.saga-runtime-chip').first().textContent()).toBe('Reload failed');
      await runtime.locator('summary').click();
      expect(await runtime.locator('.saga-runtime-world .saga-runtime-chip').allTextContents()).toEqual([
        'Waiting for game server boot',
        'Reload failed',
      ]);
      const processes = await runtime
        .locator('table')
        .nth(1)
        .locator('tbody tr')
        .evaluateAll((trs) => trs.map((tr) => [...tr.cells].slice(0, 4).map((td) => td.textContent.trim())));
      expect(processes).toEqual([
        ['harbor-a', 'https://server.cyberia.test/harbor', 'ready', 'Ready'],
        ['harbor-c', 'https://server.cyberia.test/harbor', 'ready', 'Reload failed'],
      ]);
      await shoot('.saga-publish-card', 'saga-publish-result');
      await runtime.getByRole('button', { name: 'Request hot reload' }).click();
      await page.waitForFunction(
        () => document.querySelector('.saga-publish-runtime .saga-runtime-chip')?.textContent === 'Reload requested',
      );
      expect(calls).toContainEqual(
        expect.objectContaining({ method: 'POST', path: '/api/v1/cyberia-saga-workflow/wf-1/runtime/reload' }),
      );
      expect(await page.locator('.saga-engine-publication-stable').textContent()).toContain(
        'Stable publication it writes overnone',
      );
    } finally {
      ({ approval, proceduralApproval, topology, reviewApproval } = before);
      reviewBlockers = [];
      Object.assign(runs, before.runs);
      await page.evaluate(() => window.SagaEngineCyberia.reread());
    }
  });

  it('shows the package with its definitions, and each finding of a check at its path', async () => {
    await tab('package');
    await page.waitForSelector('.saga-package-editor .jse-main');
    expect(await page.locator('.saga-package-summary').textContent()).toContain('quest.relay-first');
    expect(await page.locator('.saga-package-state').textContent()).toBe(
      'Revision 2 is valid and approved: continue to the Procedural Auto Run.',
    );
    expect(await page.locator('.saga-package-download').getAttribute('title')).toBe(
      'Download revision 2, the approved revision',
    );
    await page.locator('.saga-package-validate').click();
    await page.waitForSelector('.saga-package-findings [data-finding]');
    expect(await page.locator('.saga-package-findings').textContent()).toContain(
      'provider names unknown definition character.nobody',
    );
    expect(await page.locator('.saga-package-apply').count()).toBe(0);
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga-workflow/wf-1/validate',
        body: { revision: 2 },
      }),
    );
  });

  it('mounts the package editor on its exact revision again and again over findings at any path, and shows a failed read with a retry', async () => {
    const start = errors.length;
    const findings = [
      BLOCKING,
      { ...BLOCKING, message: 'names a definition the package no longer holds', path: ['definitions', 9, 'provider'] },
    ];
    const checked = workflow({
      stage: 'findings',
      candidates: [candidate(1, 'generated'), candidate(2, 'generated')],
      latest: candidate(2, 'generated'),
      validation: {
        revision: 2,
        digest: 'sha256:2',
        ok: false,
        findings,
        warnings: [{ ...BLOCKING, path: ['saga', 'code', 'part'] }],
        checkedAt: '2026-11-02T10:06:00.000Z',
      },
    });
    const editor = () =>
      page.evaluate(() => ({
        nodes: document.querySelectorAll('.saga-package-editor .jse-json-node').length,
        identity: document.querySelector('.saga-package-identity')?.textContent,
        state: document.querySelector('.saga-package-status')?.dataset.state,
      }));
    try {
      for (let mount = 0; mount < 3; mount++) {
        await page.evaluate((view) => window.SagaEngineCyberia.select('wf-1', view, 'package'), checked);
        await page.waitForSelector('.saga-package-editor .jse-main', { timeout: 5000 });
        expect((await editor()).nodes).toBeGreaterThan(1);
        expect(await editor()).toMatchObject({ identity: 'ash-relay · revision 2', state: 'ready' });
        await tab('metadata-run');
        await tab('package');
      }
      candidateFails = true;
      await page.locator('.saga-package-revision').selectOption('1');
      await page.waitForSelector('.saga-package-status [role="alert"]');
      expect(await page.locator('.saga-package-status').textContent()).toContain(
        'Revision 1 cannot be read: The candidate store does not answer',
      );
      expect(await editor()).toMatchObject({ identity: 'ash-relay · revision 2', state: 'error' });
      expect(await page.locator('.saga-package-revision').inputValue()).toBe('2');
      expect((await editor()).nodes).toBeGreaterThan(1);
      candidateFails = false;
      await page.locator('.saga-package-retry').click();
      await page.waitForFunction(
        () => document.querySelector('.saga-package-identity').textContent === 'ash-relay · revision 1',
      );
      expect(await editor()).toMatchObject({ state: 'ready' });
      expect(await page.locator('.saga-package-status').textContent()).toBe('');
      expect(errors.slice(start)).toEqual([]);
    } finally {
      candidateFails = false;
      await page.evaluate(() => window.SagaEngineCyberia.select('wf-1', null, 'package'));
    }
  });

  it('shows the gates and each gap with the editor that resolves it', async () => {
    await tab('completeness');
    await page.waitForSelector('.saga-report-completeness .saga-report-gate');
    expect(
      await page.locator('.saga-report-completeness .saga-report-gate[data-state="blocked"]').textContent(),
    ).toContain('Visual');
    expect(
      await page.locator('.saga-report-completeness .saga-report-gate[data-state="pending"]').textContent(),
    ).toContain('Valid candidate — pending publication');
    const gap = page.locator('.saga-report-completeness .saga-report-row[data-level="error"]');
    expect(await gap.textContent()).toContain('Missing required render');
    expect(await gap.textContent()).toContain('Sagas: ash-relay, frontier');
    expect(await gap.locator('.saga-report-link').textContent()).toContain('Generate variants');
    await gap.locator('.saga-report-link').click();
    await page.waitForFunction(() => window.notes.some(({ status }) => status === 'error'));
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-procedural-job',
        body: { mode: 'update-existing', source: { itemIds: ['relay-rifle'] }, output: { variantsPerItem: 2 } },
      }),
    );
  });

  it('reviews each world draft against the store, and edits or rejects it as a new revision', async () => {
    await tab('world');
    const draft = page.locator('.saga-world [data-draft="market:relay-exchange"]');
    await draft.waitFor();
    expect(await page.locator('.saga-world-head').textContent()).toMatch(/Target world\s*ash-relay/);
    expect(await page.locator('.saga-world-domain').textContent()).toContain('Market profiles (1)');
    const text = (await draft.textContent()).replace(/\s+/g, ' ');
    for (const part of [
      'Creates it',
      'Pending publication',
      DRAFT.reason,
      'Made from nothing · the store holds nothing now',
      '3 changes from the stored document',
      'currencyCode',
    ])
      expect(text).toContain(part);

    await draft.locator('button', { hasText: 'Reject' }).click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('draft is rejected')));
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga-workflow/wf-1/candidates',
        body: { package: PACKAGE, drafts: [], parent: 2 },
      }),
    );

    // The real dialog: it leaves the page before it answers, as a moderator meets it.
    const edited = { code: 'relay-exchange', scope: 'world' };
    await page.evaluate(() => (window.Modal.RenderConfirm = window.realConfirm));
    await draft.locator('button', { hasText: 'Edit' }).click();
    const editor = page.locator('.saga-world-edit-data');
    await editor.waitFor();
    expect(JSON.parse(await editor.inputValue())).toEqual(DRAFT.data);
    await editor.fill(JSON.stringify(edited));
    await page.locator('.saga-world-edit-reason').fill('A world market');
    await page.locator('.btn-confirm-saga-world-edit').click();
    await page.waitForFunction(() =>
      window.notes.some(({ html }) => html.includes('draft is saved as a new revision')),
    );
    await editor.waitFor({ state: 'detached' });
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga-workflow/wf-1/candidates',
        body: { package: PACKAGE, drafts: [{ ...DRAFT, data: edited, reason: 'A world market' }], parent: 2 },
      }),
    );
    await draft.locator('button', { hasText: 'Edit' }).click();
    await editor.waitFor();
    expect(JSON.parse(await editor.inputValue())).toEqual(edited);
    expect(await page.locator('.saga-world-edit-reason').inputValue()).toBe('A world market');
    await page.locator('.btn-cancel-saga-world-edit').click();
    await editor.waitFor({ state: 'detached' });
    await page.evaluate(() => (window.Modal.RenderConfirm = window.testConfirm));

    await tab('completeness');
    await page
      .locator('.saga-report-completeness .saga-report-filters button', { hasText: 'Pending publication' })
      .click();
    const world = page.locator('.saga-report-completeness .saga-report-group', { hasText: 'World drafts' });
    await world.locator('summary').click();
    await world.locator('.saga-report-link', { hasText: 'Review the world draft' }).click();
    await page.waitForSelector('[role="tab"][data-tab="world"][aria-selected="true"]');
    await page.waitForFunction(() => document.activeElement?.dataset?.draft === 'market:relay-exchange');
  });

  it('asks for the provider of an ambiguous quest and sends the choice with the reviewed revisions', async () => {
    await tab('integration');
    await page.waitForSelector('.saga-sync-saga-engine .saga-sync-choices input[type="radio"]');
    expect(await page.locator('.saga-sync-saga-engine .saga-sync-choices input[type="radio"]').count()).toBe(2);
    await page.locator('.saga-sync-saga-engine .saga-sync-choices input[type="radio"]').nth(1).check();
    await page.locator('.btn-saga-sync-apply-saga-engine').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('1 assigned')));
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/cyberia-saga/sync/ash-relay',
        body: {
          selections: [
            { kind: 'quest', code: 'relay-first', mapCode: 'relay-camp', cellX: 9, cellY: 9, mapRevision: 4 },
          ],
          reviewed: SYNC.reviewed,
        },
      }),
    );
  });

  it('resets a run from the header after it shows what the reset supersedes and keeps, and keeps the approval', async () => {
    // The state a reset of the procedural run starts from: revision 2 approved.
    const before = approval;
    approval = { revision: 2, digest: 'sha256:2', by: 'moderator-1', at: '2026-11-02T10:05:00.000Z' };
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    await page.evaluate(() => {
      window.Modal.RenderConfirm = async ({ html }) => {
        window.confirmed = await html();
        return { status: 'confirm' };
      };
    });
    await page.locator('.saga-engine-reset-procedural').click();
    await page.waitForFunction(() =>
      window.notes.some(({ html }) => html.includes('The procedural run is reset: 1 map population is superseded')),
    );
    const confirmed = await page.evaluate(() => {
      const node = document.createElement('div');
      node.innerHTML = window.confirmed;
      window.Modal.RenderConfirm = async () => ({ status: 'confirm' });
      return node.textContent.replace(/\s+/g, ' ');
    });
    expect(confirmed).toContain('Reset the procedural run?');
    expect(confirmed).toContain('Every revision, earlier approval, published record and history entry stays.');
    expect(confirmed).not.toContain('Topology candidate');
    expect(confirmed).toContain(
      '1 map population is superseded: the next run starts from the live maps Map relay-camp, population pop-1: The run made it',
    );
    expect(confirmed).toContain(
      '1 map population stays Map relay-depot, population pop-0: Published: the live map holds it',
    );
    const resets = calls.filter(({ path }) => path === '/api/v1/cyberia-saga-workflow/wf-1/runs/procedural/reset');
    expect(resets.map(({ method }) => method)).toEqual(['GET', 'POST']);
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/api/v1/cyberia-saga-workflow/wf-1/runs/procedural/reset' }),
    );
    expect(await page.locator('.saga-engine-title').textContent()).toContain('Approved');
    approval = before;
    await page.evaluate(() => window.SagaEngineCyberia.reread());
  });

  it('opens a stored saga without a workflow on its narrative and content graphs', async () => {
    await tab('workspace');
    await page.locator('.saga-engine-catalog-open').click();
    await page.waitForSelector('.saga-report-completeness .saga-report-gate');
    expect(await page.locator('.saga-engine-title').textContent()).toContain('frontier');
    expect(calls.map(({ path }) => path)).toContain('/api/v1/cyberia-saga/report/frontier');
    await tab('graphs');
    await page.waitForSelector('.saga-graph-node');
    expect(await page.locator('.saga-graph-node').count()).toBe(4);
    expect(await page.locator('.saga-graph-edge').count()).toBe(3);
    await page.locator('.saga-graph-node[data-node="quest.relay-first"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.saga-graph[data-picking="true"]');
    const details = await page.locator('.saga-graph-details').textContent();
    expect(details).toContain('Relay First');
    expect(details).toContain('reward');
    expect(details).toContain('offers');
    expect(await page.locator('.saga-graph-node[data-near="false"]').count()).toBe(0);
    await page.locator('.saga-graph-open').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('does not offer that editor')));
    await page.locator('.saga-graph-toggle[data-value="list"]').click();
    expect(await page.locator('.saga-graph tbody tr').count()).toBe(3);
    await page.locator('.saga-graph-toggle[data-value="gameplay"]').click();
    expect(await page.locator('.saga-graph tbody tr').count()).toBe(2);
    expect(await page.locator('.saga-graph tbody').textContent()).toContain('reward');
    await page.locator('.saga-graph-toggle[data-value="composition"]').click();
    expect(await page.locator('.saga-graph tbody').textContent()).toContain('place');
    await page.locator('.saga-graph-toggle[data-value="graph"]').click();
    expect(await page.locator('.saga-graph-node').count()).toBe(3);
    expect(await page.locator('.saga-graph-edge[data-class="shared"]').count()).toBe(1);
  });

  it('shows a stale workflow with each changed live dependency and stale phases, starts no run, publishes nothing, and offers Reset Workflow', async () => {
    await tab('workspace');
    await workflowButton().click();
    await page.waitForSelector('.saga-engine-workflow .saga-engine-phases');
    const before = { approval, runs: { ...runs }, proceduralApproval, topology };
    approval = { revision: 2, digest: 'sha256:2', by: 'moderator-1', at: '2026-11-02T10:05:00.000Z' };
    runs.procedural = PROCEDURAL_RUN;
    proceduralApproval = PROCEDURAL_REVIEW(true).approval;
    stale = {
      at: '2026-11-24T12:00:00.000Z',
      changes: [
        {
          key: 'universe:cyberia',
          kind: 'universe',
          code: 'cyberia',
          current: 1,
          message: 'Universe cyberia now holds a world of the saga',
        },
      ],
    };
    await page.evaluate(() => window.SagaEngineCyberia.reread());
    try {
      const panel = page.locator('.saga-engine-workflow .saga-engine-stale[role="alert"]');
      await panel.waitFor();
      const text = (await panel.textContent()).replace(/\s+/g, ' ');
      expect(text).toContain('Stale: live content changed');
      expect(text).toContain(
        'Universe cyberia now holds a world of the saga · expected not in the workflow · now revision 1',
      );
      expect(await page.locator('.saga-engine-workflow .saga-engine-reset').count()).toBe(1);
      expect(await panel.locator('.saga-engine-reset').textContent()).toContain('Reset Workflow');
      expect(await page.locator('.saga-engine-phase[data-status="stale"]').count()).toBe(5);
      expect(await page.locator('.saga-engine-next').textContent()).toBe(`Next: ${STALE_NEXT}`);
      expect(await page.locator('.saga-engine-workflow [class*="saga-engine-reset-"]').count()).toBe(0);
      await tab('procedural-run');
      await page.waitForSelector('.saga-procedural-run [role="toolbar"]');
      expect(await page.locator('.saga-procedural-run').textContent()).toContain(STALE_NEXT);
      await tab('publication');
      await page.waitForSelector('.saga-publish-card');
      expect(await page.locator('.saga-publish-card [role="alert"]').textContent()).toBe(STALE_NEXT);
      expect(await page.locator('.saga-publish-start').count()).toBe(0);
      await tab('package');
      await page.waitForFunction(() =>
        document.querySelector('.saga-package-state')?.textContent.startsWith('Read only.'),
      );
    } finally {
      stale = null;
      ({ approval, proceduralApproval, topology } = before);
      Object.assign(runs, before.runs);
      await page.evaluate(() => window.SagaEngineCyberia.reread());
    }
  });

  it('resets the workflow of the moderator after it says what goes and what stays, and opens it on Metadata', async () => {
    await tab('workspace');
    await workflowButton().click();
    await tab('context');
    await page.evaluate(() => {
      window.Modal.RenderConfirm = window.testConfirm;
      window.interactive.add('saga-engine-confirm-reset');
    });
    await page.locator('.saga-engine-workflow .saga-engine-reset').click();
    const dialog = page.locator('.test-dialog.saga-engine-confirm-reset');
    expect((await dialog.textContent()).replace(/\s+/g, ' ')).toContain(
      'The narrative context stays, and so does every live map, world, universe, item, render, quest, action and dialogue, published content and the workflows of other moderators.',
    );
    await dialog.locator('.test-confirm').click();
    await page.waitForFunction(() => window.notes.some(({ html }) => html.includes('starts again at revision 1')));
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/api/v1/cyberia-saga-workflow/wf-1/reset' }),
    );
    // The notice comes before the workflow opens again.
    await expect
      .poll(() => page.locator('[role="tab"][data-tab="metadata-run"]').getAttribute('aria-selected'))
      .toBe('true');
    await page.evaluate(() => window.interactive.delete('saga-engine-confirm-reset'));
  });

  it('removes the workflow of the moderator, and says what stays', async () => {
    await tab('workspace');
    await page.locator('.saga-engine-catalog-remove').click();
    await page.waitForFunction(() =>
      window.notes.some(({ html }) => html.includes('Every map, item, quest and action stays')),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'DELETE', path: '/api/v1/cyberia-saga-workflow/wf-1' }),
    );
  });

  it('fits a mobile viewport without a horizontal scroll', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const id of [
      'workspace',
      'context',
      'metadata-run',
      'package',
      'world',
      'procedural-run',
      'procedural-review',
      'topology',
      'completeness',
      'graphs',
      'review',
    ]) {
      await tab(id);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), id).toBe(true);
      if (process.env.CYBERIA_UI_SCREENSHOTS) {
        await mkdir(process.env.CYBERIA_UI_SCREENSHOTS, { recursive: true });
        await page.screenshot({
          path: resolve(process.env.CYBERIA_UI_SCREENSHOTS, `saga-engine-${id}.png`),
          fullPage: true,
        });
      }
    }
    expect(errors).toEqual([]);
    expect(await notes()).not.toContainEqual(expect.stringContaining('undefined'));
  });
});
