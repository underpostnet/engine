/**
 * The procedural input of a saga revision: what an approved revision guarantees the Procedural Engine.
 * Every item the revision names or a gameplay path reaches has one identity: a saga item its draft
 * definition, any other item its catalog binding. An unbound item the foundation or another saga of
 * the content artifact defines is prepared by the validation: the content import stores that
 * definition with no render and binds its label ({@link materializeObjectLayers}). A label already
 * bound never changes. Each item with an identity has a render strategy: its existing artwork, a
 * Genesis Template, an item-type reference mutation, or the primitive fallback. Renders, placements and
 * topology stay with the procedural run.
 *
 * @module src/projects/cyberia/saga/saga-procedural-input.js
 * @namespace CyberiaSagaProceduralInput
 */
import {
  materializeObjectLayers,
  optionalContentArtifact,
  planMaterialization,
  sourceObjectLayer,
} from '../content/content-artifact.js';
import { mutationReferences } from '../procedural/fallback.js';
import { GENERATORS } from '../procedural/generator-registry.js';
import { RENDER_STRATEGIES } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';

/** The item row statuses of an active render, and of a render the item needs no more. */
const ACTIVE = Object.freeze(['ready', 'shared']);
const NOT_REQUIRED = 'unused';

/**
 * The render strategy of an item with no render: a Genesis Template where a generator draws its type,
 * else a mutation of the live references of its type ({@link mutationReferences}), else the primitive
 * fallback.
 * @param {string} itemType
 * @param {string} itemId
 * @param {Array<Object>} [pool] - The live references of its type ({@link referencePools}).
 * @returns {'genesis-template'|'mutate-item-type-ref'|'primitive-fallback'}
 * @memberof CyberiaSagaProceduralInput
 */
export const renderStrategy = (itemType, itemId, pool) =>
  Object.values(GENERATORS).some((generator) => generator.itemType === itemType)
    ? 'genesis-template'
    : mutationReferences(pool, itemId).length > 0
      ? 'mutate-item-type-ref'
      : 'primitive-fallback';

/**
 * The procedural input of a report: each item row with its source, its type and its render strategy.
 * An item row of the input gate has no identity: it blocks until the validation prepares it, or a
 * moderator corrects it.
 * @param {Object} report - A completeness report.
 * @param {Map<string,Array<Object>>} [pools] - The live references by item type ({@link referencePools}).
 * @returns {{ready:boolean, counts:Object<string,number>, items:Array<{itemId:string, itemType:string,
 *   source:string, strategy:string, prepare:boolean, message:string}>}}
 * @memberof CyberiaSagaProceduralInput
 */
export function proceduralInput(report, pools = new Map()) {
  const items = report.rows
    .filter(({ key, status }) => key.startsWith('item:') && status !== NOT_REQUIRED)
    .map(({ subject, itemType = '', source, gate, status, strategy, remedy, message }) => ({
      itemId: subject,
      itemType,
      source,
      strategy:
        gate === 'input'
          ? 'invalid'
          : ACTIVE.includes(status)
            ? 'existing-artwork'
            : status === 'fallback'
              ? strategy
              : renderStrategy(itemType, subject, pools.get(itemType)),
      prepare: remedy === 'prepare',
      message,
    }));
  const counts = Object.fromEntries(
    Object.keys(RENDER_STRATEGIES).map((strategy) => [
      strategy,
      items.filter((item) => item.strategy === strategy).length,
    ]),
  );
  return { ready: counts.invalid === 0, counts, items };
}

/**
 * Prepares the items a report finds unbound and the content artifact defines: the content import
 * stores each definition as its source holds it, with no render, and binds its label. Idempotent: a
 * bound label is never planned again, and a concurrent preparation binds the same definition.
 * @param {Object} params
 * @param {Object} params.report - A completeness report.
 * @param {import('../catalog/object-layer-catalog.js').CatalogModels} params.models - The models the report read.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options - The host it writes.
 * @returns {Promise<Array<{itemId:string, source:string, cid:string}>>} Each label it bound.
 * @memberof CyberiaSagaProceduralInput
 */
export async function prepareInput({ report, models, options }) {
  const artifact = optionalContentArtifact();
  const sources = new Map();
  for (const { key, remedy, subject, source } of report.rows)
    if (key.startsWith('item:') && remedy === 'prepare') {
      const item = sourceObjectLayer(artifact, subject, source);
      if (item) sources.set(item.id, { item, source });
    }
  if (sources.size === 0) return [];
  const items = [...sources.values()].map(({ item }) => item);
  const plan = await planMaterialization({ items, models });
  const written = await materializeObjectLayers({ plan, items, models, options });
  return written.map(({ id, itemId, cid }) => ({ itemId, source: sources.get(id).source, cid }));
}
