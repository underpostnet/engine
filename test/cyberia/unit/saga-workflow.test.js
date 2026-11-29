import { describe, expect, it } from 'vitest';
import {
  CANDIDATE_LIMIT,
  candidateDigest,
  checkDrafts,
  contextOf,
  droppedRevisions,
  findingPaths,
  jsonDiff,
  narrativeOf,
  packageDigest,
  phasesOf,
  proposalOf,
  requestOf,
  stageLock,
  withDrafts,
} from '../../../src/projects/cyberia/saga/saga-workflow.js';
import { dependencyChanges, expectedDependencies } from '../../../src/projects/cyberia/saga/saga-dependencies.js';

// The pure rules of a saga workflow: which candidates it keeps, the context and the narrative options it accepts,
// the differences between two packages, the JSON path of each finding, the phase statuses, the locks of
// approved stages and the drift of the live dependencies.
const candidates = (count, kindOf = () => 'edited') =>
  Array.from({ length: count }, (_, index) => ({ revision: index + 1, kind: kindOf(index + 1) }));

describe('saga workflow rules', () => {
  it('drops the oldest candidates past the limit, never the applied, the newest generated or the newest one', () => {
    expect(droppedRevisions(candidates(CANDIDATE_LIMIT), null)).toEqual([]);
    const many = candidates(CANDIDATE_LIMIT + 3, (revision) => (revision === 2 ? 'generated' : 'edited'));
    expect(droppedRevisions(many, { revision: 1 })).toEqual([3, 4, 5]);
  });

  it('takes the known context fields, each of its type, and refuses the rest, every narrative option and every LLM setting', () => {
    expect(
      contextOf({
        prompt: '  A relay keeper ',
        saga: { code: 'ash-relay', name: 7 },
        reuse: ['weapon.hatchet', ' weapon.hatchet ', ''],
      }),
    ).toEqual({
      prompt: 'A relay keeper',
      saga: { code: 'ash-relay', name: '', description: '' },
      reuse: ['weapon.hatchet'],
    });
    expect(() => contextOf({ cells: [] })).toThrow(expect.objectContaining({ status: 400 }));
    for (const key of ['tone', 'loreSource', 'model', 'thinkingLevel', 'temperature', 'timeout'])
      expect(() => contextOf({ [key]: 'x' })).toThrow(`Unknown context field(s): ${key}`);
    expect(() => contextOf({ prompt: 3 })).toThrow('prompt must be text');
    expect(() => contextOf({ sagas: 'frontier' })).toThrow('sagas must be a list of codes');
  });

  it('takes the narrative options of one request only, and builds the request of the context with them', () => {
    expect(narrativeOf({ tone: ' comedy ', factionContext: 'nova-republic', spaceContext: '' })).toEqual({
      tone: 'comedy',
      factionContext: 'nova-republic',
      spaceContext: '',
    });
    expect(() => narrativeOf({ prompt: 'x' })).toThrow('Unknown narrative option(s): prompt');
    expect(() => narrativeOf({ tone: 3 })).toThrow('tone must be text');
    expect(() => narrativeOf([])).toThrow('The narrative options must be an object');
    const context = { prompt: 'A relay', saga: { code: 'ash-relay', name: '', description: '' }, reuse: [] };
    expect(requestOf(context, narrativeOf({ tone: 'comedy', spaceContext: '' }))).toEqual({
      prompt: 'A relay',
      saga: { code: 'ash-relay', name: '', description: '' },
      tone: 'comedy',
    });
    expect(requestOf(context)).toEqual({ prompt: 'A relay', saga: { code: 'ash-relay', name: '', description: '' } });
  });

  it('names the proposal of a repair, an addition or a rework, and shows the one that waits on the newest revision', () => {
    expect(proposalOf({ request: { repair: [] }, runId: '' })).toBe('repair');
    expect(proposalOf({ request: { rework: '' }, runId: '' })).toBe('rework');
    expect(proposalOf({ request: { addition: { instruction: 'A market', findings: [] } }, runId: '' })).toBe(
      'addition',
    );
    expect(proposalOf({ request: { repair: [], coverage: null }, runId: 'run-1' })).toBe('');
    expect(proposalOf({ request: { prompt: 'A relay' }, runId: '' })).toBe('');
    const candidates = [
      { revision: 1, digest: 'a' },
      { revision: 2, digest: 'b' },
    ];
    const repair = (status, newest) => ({ attempt: 3, status, newest, request: { repair: [] }, runId: '' });
    const running = phasesOf({ candidates, generations: [repair('running', 2)] });
    expect(running.next).toBe('Repairing revision 2: review its proposal when it ends');
    const addition = { ...repair('running', 2), request: { addition: { instruction: 'A market', findings: [] } } };
    expect(phasesOf({ candidates, generations: [addition] }).next).toBe(
      'Adding content to revision 2: review its proposal when it ends',
    );
    expect(running.phases[0].status).toBe('active');
    const waiting = phasesOf({ candidates, generations: [repair('proposed', 2)] });
    expect(waiting.next).toBe(
      'Review the repair proposal of generation 3: accept it as the next revision, or reject it',
    );
    expect(waiting.phases[0].status).toBe('waiting');
    expect(phasesOf({ candidates, generations: [repair('proposed', 1)] }).phases[0].status).toBe('ready');
  });

  it('projects the topology review from the checks its candidate stores: blocked asks for attention, ready waits for its approval, approved stays approved', () => {
    const basis = { revision: 2, digest: 'b' };
    const dependencies = { revision: 2, scope: {}, entries: [], digest: 'sha256:baseline' };
    const procedural = {
      id: 'procedural-1',
      status: 'ready_for_review',
      basis,
      summary: { outcome: 'ready' },
      steps: [{ kind: 'readiness', output: { readiness: { snapshot: 'snapshot-1' } } }],
    };
    const blocked = 'Blocked · 1 error, first: No player reaches map the-bloom-apex from the entry on sap-logic-array';
    const workflowOf = (status, label, approved = false) => ({
      candidates: [
        { revision: 1, digest: 'a' },
        { revision: 2, digest: 'b' },
      ],
      generations: [],
      approval: basis,
      dependencies,
      proceduralRun: procedural,
      proceduralApproval: { runId: 'procedural-1', snapshot: 'snapshot-1', dependencies: dependencies.digest },
      topologyRun: {
        status: 'ready_for_review',
        basis: { ...basis, procedural: 'procedural-1' },
        summary: { outcome: 'blocked', label: blocked },
        steps: [],
      },
      topology: {
        revision: 29,
        digest: 'sha256:candidate-29',
        source: { ...basis, procedural: 'procedural-1' },
        checks: { status, label },
      },
      topologyApproval: approved
        ? { revision: 29, digest: 'sha256:candidate-29', dependencies: dependencies.digest }
        : null,
    });
    const statusOf = ({ phases }, id) => phases.find((phase) => phase.id === id).status;
    const attention = phasesOf(workflowOf('blocked', blocked));
    expect([statusOf(attention, 'topology'), statusOf(attention, 'topologyReview')]).toEqual(['done', 'attention']);
    expect(attention.next).toBe(
      `Topology candidate 29: ${blocked}. Open the World Topology Review and edit the world or universe each blocker names: each save checks the candidate again`,
    );
    expect(statusOf(attention, 'proceduralReview')).toBe('approved');
    const ready = phasesOf(workflowOf('ready', 'Ready for approval · candidate revision 29'));
    expect(statusOf(ready, 'topologyReview')).toBe('approval');
    expect(ready.next).toMatch(/^Review the world topology of revision 2 and approve it/);
    const approved = workflowOf('ready', 'Ready for approval · candidate revision 29', true);
    expect([statusOf(phasesOf(approved), 'topologyReview'), statusOf(phasesOf(approved), 'review')]).toEqual([
      'approved',
      'approval',
    ]);
    expect(stageLock(approved, 'topology')).toBe(
      'The world topology review is approved and no longer changes: reset the workflow to change it',
    );
    expect(stageLock(approved, 'metadata')).toBe(
      'The approved revision is in the Procedural Auto Run and no longer changes: reset the workflow to change it',
    );
    expect(stageLock({ ...approved, proceduralRun: null }, 'metadata')).toBe('');
    expect(stageLock(approved, 'review')).toBe('');
    const other = { ...approved, topologyApproval: { ...approved.topologyApproval, dependencies: 'sha256:other' } };
    expect(statusOf(phasesOf(other), 'topologyReview')).toBe('approval');
    const change = { key: 'universe:cyberia', kind: 'universe', code: 'cyberia', expected: undefined, current: 1 };
    const stale = {
      ...approved,
      stale: { at: new Date(), changes: [{ ...change, message: 'Universe cyberia now holds a world of the saga' }] },
    };
    expect(phasesOf(stale).phases.map(({ status }) => status)).toEqual([
      'stale',
      'stale',
      'stale',
      'stale',
      'stale',
      'stale',
      'todo',
    ]);
    expect(phasesOf(stale).next).toBe(
      'Live content this workflow depends on changed: Universe cyberia now holds a world of the saga. Reset the workflow: it starts again on the current live state',
    );
    for (const stage of [undefined, 'metadata', 'procedural', 'topology', 'review'])
      expect(stageLock(stale, stage)).toMatch(/^Live content this workflow depends on changed/);
  });

  it('names each live dependency that changed, that a universe holds now, or that no universe holds any more', () => {
    const entry = (kind, code, version) => ({ key: `${kind}:${code}`, kind, code, version });
    const baseline = [
      entry('artifact', 'content', 'sha256:aaaaaaaaaaaaaaaa'),
      entry('instance', 'strata', 14),
      entry('map', 'apex', null),
      entry('universe', 'east', 2),
    ];
    expect(dependencyChanges(baseline, baseline)).toEqual([]);
    const changes = dependencyChanges(baseline, [
      entry('artifact', 'content', 'sha256:bbbbbbbbbbbbbbbb'),
      entry('instance', 'strata', 15),
      entry('map', 'apex', 1),
      entry('universe', 'cyberia', 1),
    ]);
    expect(changes.map(({ key, expected, current, message }) => [key, expected, current, message])).toEqual([
      [
        'artifact:content',
        'sha256:aaaaaaaaaaaaaaaa',
        'sha256:bbbbbbbbbbbbbbbb',
        'The content artifact changed from aaaaaaaaaaaa to bbbbbbbbbbbb',
      ],
      ['instance:strata', 14, 15, 'World strata changed from revision 14 to revision 15'],
      ['map:apex', null, 1, 'Map apex was created'],
      ['universe:cyberia', undefined, 1, 'Universe cyberia now holds a world of the saga'],
      ['universe:east', 2, undefined, 'Universe east no longer holds a world of the saga'],
    ]);
    const workflow = {
      dependencies: { entries: [entry('instance', 'strata', 14)] },
      topology: {
        instances: [{ code: 'strata', baseRevision: 14 }],
        universes: [{ code: 'strata', baseRevision: null }],
      },
    };
    expect(expectedDependencies(workflow)).toEqual([
      entry('instance', 'strata', 14),
      entry('universe', 'strata', null),
    ]);
  });

  it('pairs definitions by id, item policies by item, and other lists by index', () => {
    const before = { definitions: [{ id: 'a.one', steps: [1, 2] }, { id: 'a.two' }] };
    const after = { definitions: [{ id: 'a.three' }, { id: 'a.one', steps: [1, 3, 4] }] };
    expect(jsonDiff(before, after)).toEqual([
      { path: ['definitions', 'a.two'], op: 'remove', before: { id: 'a.two' } },
      { path: ['definitions', 'a.three'], op: 'add', after: { id: 'a.three' } },
      { path: ['definitions', 'a.one', 'steps', 1], op: 'change', before: 2, after: 3 },
      { path: ['definitions', 'a.one', 'steps', 2], op: 'add', after: 4 },
    ]);
    expect(jsonDiff(before, structuredClone(before))).toEqual([]);
    const items = (...entries) => ({ items: entries });
    expect(
      jsonDiff(
        items({ itemId: 'sap', market: false }, { itemId: 'log' }),
        items({ itemId: 'log' }, { itemId: 'sap', market: true }),
      ),
    ).toEqual([{ path: ['items', 'sap', 'market'], op: 'change', before: false, after: true }]);
    expect(jsonDiff(items({ itemId: 'sap' }, { itemId: 'sap' }), items({ itemId: 'log' }, { itemId: 'sap' }))).toEqual([
      { path: ['items', 0, 'itemId'], op: 'change', before: 'sap', after: 'log' },
    ]);
  });

  it('points each finding at the definition and the field its message names', () => {
    const pkg = { saga: { code: 'x' }, references: [], definitions: [{ id: 'quest.a', steps: [{}] }] };
    expect(
      findingPaths(pkg, [
        { id: 'quest.a', message: 'steps[0].objectives must not be empty' },
        { id: 'quest.a', message: 'a quest cannot require or unlock itself' },
        { id: 'package', message: 'saga.code must be a lowercase kebab-case slug' },
        { id: 'quest.gone', message: 'id is already used by quest.gone' },
      ]).map(({ path }) => path),
    ).toEqual([['definitions', 0, 'steps', 0, 'objectives'], ['definitions', 0], ['saga', 'code'], []]);
  });

  it('checks world drafts as data: a known domain, a stable code, a document, once each', () => {
    const market = { domain: 'market', code: 'frontier-exchange', data: { code: 'frontier-exchange' }, reason: 'r' };
    expect(checkDrafts([market])).toEqual([{ ...market, base: null }]);
    expect(checkDrafts([{ domain: 'conf', code: 'relay', data: { economyCode: 'relay' } }])).toEqual([
      { domain: 'conf', code: 'relay', data: { economyCode: 'relay' }, reason: '', base: null },
    ]);
    for (const drafts of [
      'x',
      [{ domain: 'quest', code: 'a', data: {} }],
      [{ domain: 'market', code: 'Bad Code', data: { code: 'Bad Code' } }],
      [{ domain: 'market', code: 'a', data: { code: 'b' } }],
      [{ domain: 'conf', code: 'a', data: { economyCode: 'b', scope: 'x' } }],
      [{ domain: 'economy', code: 'a', data: null }],
      [market, market],
    ])
      expect(() => checkDrafts(drafts)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('digests a candidate with its drafts, and lays the drafts over the compiled saga', () => {
    const pkg = { saga: { code: 'relay' }, definitions: [] };
    const drafts = [
      { domain: 'market', code: 'm', data: { code: 'm', scope: 'instance' } },
      { domain: 'economy', code: 'relay', data: { code: 'relay', items: [] } },
      { domain: 'conf', code: 'relay', data: { economyCode: 'relay' } },
    ];
    expect(candidateDigest(pkg)).toBe(packageDigest(pkg));
    expect(candidateDigest(pkg, drafts)).not.toBe(packageDigest(pkg));
    const compiled = {
      instance: { code: 'relay' },
      families: { markets: [{ code: 'm', scope: 'universe' }, { code: 'n' }], economies: [], actions: [] },
    };
    expect(withDrafts(compiled, [])).toBe(compiled);
    const combined = withDrafts(compiled, drafts);
    expect(combined.instance).toEqual({ code: 'relay', economyCode: 'relay' });
    expect(combined.families.markets).toEqual([{ code: 'n' }, { code: 'm', scope: 'instance' }]);
    expect(combined.families.economies).toEqual([{ code: 'relay', items: [] }]);
    expect(compiled.families.markets[0].scope).toBe('universe');
  });
});
