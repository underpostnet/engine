import { describe, expect, it } from 'vitest';
import { proceduralInput, renderStrategy } from '../../../src/projects/cyberia/saga/saga-procedural-input.js';

const row = (subject, fields) => ({ key: `item:${subject}`, subject, source: 'foundation', message: '', ...fields });

/** The live references of the resource type: one definition of three frames. */
const resources = [{ itemId: 'goldcrown', cid: 'bafk-goldcrown', frames: 3 }];

describe('the procedural input of a saga revision', () => {
  it('draws a renderless item with its generator, else a mutation of live references of its type, else the primitive fallback', () => {
    expect(renderStrategy('portal', 'violet-gate')).toBe('genesis-template');
    expect(renderStrategy('skin', 'kaneki', resources)).toBe('genesis-template');
    expect(renderStrategy('resource', 'violet-node-core', resources)).toBe('mutate-item-type-ref');
    expect(renderStrategy('resource', 'goldcrown', resources)).toBe('primitive-fallback');
    expect(renderStrategy('resource', 'violet-node-core', [{ ...resources[0], frames: 1 }])).toBe('primitive-fallback');
    expect(renderStrategy('coin', 'coin')).toBe('primitive-fallback');
  });

  it('gives each item it needs a render strategy, and is not ready while an item has no identity', () => {
    const report = {
      rows: [
        row('veinwood', { gate: 'visual', itemType: 'obstacle', status: 'ready' }),
        row('violet-gate', { gate: 'visual', itemType: 'portal', status: 'missing-render' }),
        row('violet-node-core', { gate: 'visual', itemType: 'resource', status: 'missing-render', source: 'amethyst' }),
        row('purplish-sap-vial', {
          gate: 'visual',
          itemType: 'resource',
          status: 'fallback',
          strategy: 'mutate-item-type-ref',
          source: 'amethyst',
        }),
        row('cracked-card', {
          gate: 'visual',
          itemType: 'resource',
          status: 'fallback',
          strategy: 'primitive-fallback',
        }),
        row('extracted', { gate: 'visual', itemType: 'resource', status: 'unused', source: 'amethyst' }),
        row('coin', { gate: 'input', itemType: 'coin', status: 'missing-binding', remedy: 'prepare' }),
        { key: 'usage:coin', subject: 'coin', gate: 'gameplay', status: 'ready' },
      ],
    };
    const input = proceduralInput(report, new Map([['resource', resources]]));
    expect(input.ready).toBe(false);
    expect(input.counts).toEqual({
      'existing-artwork': 1,
      'genesis-template': 1,
      'mutate-item-type-ref': 2,
      'primitive-fallback': 1,
      invalid: 1,
    });
    expect(input.items.map(({ itemId, strategy, prepare }) => [itemId, strategy, prepare])).toEqual([
      ['veinwood', 'existing-artwork', false],
      ['violet-gate', 'genesis-template', false],
      ['violet-node-core', 'mutate-item-type-ref', false],
      ['purplish-sap-vial', 'mutate-item-type-ref', false],
      ['cracked-card', 'primitive-fallback', false],
      ['coin', 'invalid', true],
    ]);
    expect(proceduralInput({ rows: report.rows.filter(({ gate }) => gate !== 'input') }).ready).toBe(true);
  });
});
