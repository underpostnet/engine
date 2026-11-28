import { describe, expect, it } from 'vitest';
import {
  fallbackRenders,
  generatedRenders,
  publicationPlan,
  publicationPlanDigest,
} from '../../../src/projects/cyberia/saga/saga-publication-plan.js';

/** A workflow whose procedural run made one map population, one render and one primitive fallback. */
const workflowOf = ({ populationRevision = 3, seeds = ['glade'] } = {}) => ({
  sagaCode: 'violet',
  approval: { revision: 2, digest: 'sha256:package' },
  proceduralRun: {
    steps: [
      { kind: 'preflight', output: { audio: { seeds } } },
      {
        kind: 'renders',
        output: {
          items: [
            { itemId: 'core', jobId: 'job-1', state: 'approved' },
            { itemId: 'stump', cid: 'cid-stump', state: 'fallback' },
            { itemId: 'gate', state: 'rendered' },
          ],
        },
      },
      {
        kind: 'visual',
        subject: 'glade',
        output: { state: 'draft', populationId: 'pop-1', populationRevision, target: { draftRevision: 4 } },
      },
      { kind: 'visual', subject: 'ruin', output: { state: 'reused' } },
    ],
  },
  topology: {
    digest: 'sha256:topology',
    instances: [{ code: 'violet', baseRevision: 14 }],
    universes: [{ code: 'cyberia', baseRevision: 1 }],
  },
});
const choices = {
  world: 'violet',
  review: 'sha256:review',
  providers: [{ kind: 'quest', code: 'q1', mapCode: 'glade', cellX: 1, cellY: 2 }],
  list: ['violet'],
};

describe('the publication plan of a saga', () => {
  it('reads the renders and primitive fallbacks of the procedural run apart', () => {
    const { proceduralRun } = workflowOf();
    expect(generatedRenders(proceduralRun).map(({ itemId }) => itemId)).toEqual(['core']);
    expect(fallbackRenders(proceduralRun).map(({ itemId }) => itemId)).toEqual(['stump']);
  });

  it('names the domain, resources, expected versions and payload of each database operation', () => {
    const { steps } = publicationPlan({ workflow: workflowOf(), ...choices });
    const operation = (id) => steps.find((entry) => entry.id === id).operation;
    expect(steps[0]).toMatchObject({ id: 'preflight' });
    expect(steps[0].operation).toBeUndefined();
    expect(operation('saga')).toEqual({
      domain: 'saga import',
      resources: ['saga violet', 'world violet'],
      expected: 'sha256:review',
      payload: 'sha256:package',
    });
    expect(operation('renders').expected).toEqual({
      renders: [{ itemId: 'core', jobId: 'job-1' }],
      fallbacks: [{ itemId: 'stump', cid: 'cid-stump' }],
    });
    expect(operation('population:glade')).toMatchObject({
      domain: 'Procedural Engine',
      resources: ['map glade'],
      expected: { populationId: 'pop-1', revision: 3, draftRevision: 4 },
    });
    expect(operation('instances').expected).toEqual([{ code: 'violet', baseRevision: 14 }]);
    expect(operation('universes').expected).toEqual([{ code: 'cyberia', baseRevision: 1 }]);
    expect(operation('listing').resources).toEqual(['world violet']);
    expect(steps.some(({ id }) => id === 'population:ruin')).toBe(false);
  });

  it('gives the same digest to the same workflow and choices, and leaves the runtime reload out', () => {
    const plan = publicationPlan({ workflow: workflowOf(), ...choices });
    expect(publicationPlan({ workflow: workflowOf(), ...choices }).digest).toBe(plan.digest);
    const reloaded = publicationPlan({ workflow: workflowOf(), ...choices, reload: true });
    expect(reloaded.steps.at(-1).id).toBe('reload');
    expect(reloaded.digest).toBe(plan.digest);
    expect(publicationPlanDigest(plan.steps)).toBe(plan.digest);
  });

  it('changes its digest with any operation, expected version or choice', () => {
    const { digest } = publicationPlan({ workflow: workflowOf(), ...choices });
    const digests = [
      publicationPlan({ workflow: workflowOf({ populationRevision: 4 }), ...choices }).digest,
      publicationPlan({ workflow: workflowOf({ seeds: [] }), ...choices }).digest,
      publicationPlan({ workflow: workflowOf(), ...choices, review: 'sha256:other' }).digest,
      publicationPlan({ workflow: workflowOf(), ...choices, list: [] }).digest,
      publicationPlan({ workflow: workflowOf(), ...choices, providers: [] }).digest,
    ];
    expect(new Set([digest, ...digests]).size).toBe(6);
  });
});
