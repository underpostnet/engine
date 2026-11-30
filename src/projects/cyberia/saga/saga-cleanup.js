/**
 * The cleanup of a saga package: a deterministic proposal, with no LLM, that removes the definitions
 * nothing uses and merges exact duplicates.
 *
 * The reference index of cyberia-content (`context.referencedBy`) gives each definition the definitions
 * that name it; the gameplay graph of the completeness report gives whether a gameplay path uses it;
 * the external sources this host reads give whether anything outside the package names its label: a
 * catalog binding, a stored document the candidate does not compile, another saga, and each instance
 * snapshot of the content artifact. A definition the validation reports unused that a kept definition
 * names in a functional field, or that an invalid relationship names, is `referenced`: it stays, and the
 * validation reports it. A definition is unused only when no gameplay path uses it, no kept definition
 * names it, and no external source names it. An art direction match is visual: it never keeps a
 * definition, and the cleanup drops it. A source the host cannot read makes the external usage
 * unknown, and the cleanup never removes an unknown usage.
 *
 * Two definitions of one kind are identical duplicates when every field but the id is equal: the
 * first id stays and each reference to the other moves to it, unless both run outside the package or
 * an external source cannot be read. Similar names never merge. The preview changes nothing; applying it saves the cleaned package as the
 * next revision and validates it.
 *
 * @module src/projects/cyberia/saga/saga-cleanup.js
 * @namespace CyberiaSagaCleanup
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { AUTO_RUN_HOLDS, CLEANUP_USAGES } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { checkSagaPackage } from './content-cli.js';
import { externalReferences } from './saga-external-usage.js';
import { validateRevision } from './saga-metadata-run.js';
import { candidateReport, reportModels } from './saga-report.js';
import { appendCandidate, readCandidate } from './saga-workflow.js';

/** The usages the cleanup removes. */
const REMOVED = Object.freeze(['unused', 'redundant-identical']);
/** The usages of a definition the package itself keeps: a merge of identical duplicates may take them. */
const KEPT = Object.freeze(['used', 'referenced']);
/** The kinds the saga record or the world names: the saga offers each one. */
const OFFERED_KINDS = Object.freeze(['map', 'quest', 'action', 'economy']);
/** The field of an art direction match: a visual relationship, never a usage. */
const VISUAL_FIELD = 'artBrief.matches';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const kindOf = (id) => id.slice(0, id.indexOf('.'));
const sha256 = (value) => `sha256:${createHash('sha256').update(canonicalize(value)).digest('hex')}`;

/**
 * A definition with each reference to `from` at a field path moved to `to`: dropped from a list when
 * `to` is empty, and never listed twice.
 */
function rewriteField(node, path, from, to) {
  if (Array.isArray(node))
    return path.length > 0
      ? node.map((entry) => rewriteField(entry, path, from, to))
      : [...new Set(node.flatMap((entry) => (entry === from ? (to ? [to] : []) : [entry])))];
  if (path.length === 0) return node === from && to ? to : node;
  if (node === null || typeof node !== 'object' || !Object.hasOwn(node, path[0])) return node;
  return { ...node, [path[0]]: rewriteField(node[path[0]], path.slice(1), from, to) };
}

/**
 * The cleanup plan of a package: the usage of each definition it defines, the definitions it removes,
 * the references it moves or drops, and the cleaned package. Pure.
 * @param {Object} params
 * @param {Object} params.pkg - The saga package.
 * @param {Object} params.context - Its reference index: `labels`, `entities`, `references`, `referencedBy`.
 * @param {{items:Object[], documents:Object[]}|null} params.usage - The usage of the completeness report.
 * @param {Map<string,Array<{source:string,text:string}>>} params.external - What names each item label
 *   or definition id outside the package.
 * @param {boolean} params.complete - Whether the host read every external source.
 * @returns {{package:Object, definitions:Array<{id:string,usage:string,reason:string,survivor?:string,
 *   references?:Object[]}>, rewrites:Array<{id:string,field:string,from:string,to:string}>,
 *   references:string[], dialogues:Array<{code:string,definition:string,removed:boolean}>,
 *   counts:Object<string,number>}}
 * @memberof CyberiaSagaCleanup
 */
export function cleanupPlan({ pkg, context, usage, external, complete }) {
  const definitions = pkg.definitions ?? [];
  const own = new Set(definitions.map(({ id }) => id));
  const labelOf = new Map(
    Object.entries(context.labels ?? {})
      .filter(([, id]) => own.has(id))
      .map(([label, id]) => [id, label]),
  );
  const items = new Map((usage?.items ?? []).map((item) => [item.itemId, item]));
  const unplaced = new Set((usage?.documents ?? []).filter(({ kind }) => kind === 'entity').map(({ id }) => id));
  const referrers = (id) => (context.referencedBy?.[id] ?? []).filter((reference) => reference.id !== id);
  const functional = (id) => referrers(id).filter(({ field }) => field !== VISUAL_FIELD);
  const outside = (id) => [...(external.get(id) ?? []), ...(external.get(labelOf.get(id)) ?? [])];
  /** Why the validation reports a definition unused, or '' for a definition it reports nothing of. */
  const unreached = (id) =>
    unplaced.has(id)
      ? 'no map of the saga composes it'
      : items.get(labelOf.get(id))?.status === 'unused'
        ? 'no gameplay path uses it'
        : '';

  const verdicts = new Map();
  const verdict = (id, usageOf, reason, fields = {}) => verdicts.set(id, { id, usage: usageOf, reason, ...fields });
  const candidates = new Set();
  for (const { id } of definitions) {
    const label = labelOf.get(id);
    const item = label ? items.get(label) : null;
    if (OFFERED_KINDS.includes(kindOf(id))) verdict(id, 'used', 'The saga offers it');
    else if (['used', 'dependency'].includes(item?.status)) verdict(id, 'used', item.path || 'A gameplay path uses it');
    else if (item?.status === 'invalid')
      verdict(id, 'referenced', `An invalid relationship names it: ${item.reason}. The validation reports it`);
    else if (!label && context.entities?.[id] && !unplaced.has(id))
      verdict(id, 'used', 'A map of the saga composes it');
    else if (outside(id).length > 0)
      verdict(id, 'externally-referenced', outside(id)[0].text, { references: outside(id) });
    else if (item?.status === 'outdated') verdict(id, 'externally-referenced', 'A stored saga document names it');
    else candidates.add(id);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const id of candidates) {
      const keeper = functional(id).find((reference) => !candidates.has(reference.id));
      if (!keeper) continue;
      candidates.delete(id);
      const why = unreached(id);
      verdict(
        id,
        why ? 'referenced' : 'used',
        `${keeper.id} names it in ${keeper.field}${why ? `, but ${why}. The validation reports it` : ''}`,
      );
      changed = true;
    }
  }
  for (const id of candidates)
    if (!complete)
      verdict(id, 'usage-unknown', 'No path of the saga uses it, and an external source cannot be read here');
    else
      verdict(
        id,
        'unused',
        items.get(labelOf.get(id))?.reason ||
          (unplaced.has(id) ? 'No map of the saga composes it' : 'No definition and no gameplay path uses it'),
      );

  const groups = Map.groupBy(
    definitions.filter(({ id }) => [...KEPT, 'externally-referenced'].includes(verdicts.get(id).usage)),
    ({ id, ...fields }) => `${kindOf(id)}\n${canonicalize(fields)}`,
  );
  const survivors = new Map();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ids = group.map(({ id }) => id).sort();
    const running = ids.filter((id) => outside(id).length > 0);
    if (running.length > 1 || !complete) {
      const why = complete ? 'each runs outside the package' : 'an external source cannot be read here';
      for (const id of ids)
        if (KEPT.includes(verdicts.get(id).usage))
          verdict(
            id,
            'possible-duplicate',
            `Identical to ${ids.filter((other) => other !== id).join(', ')}, but ${why}`,
          );
      continue;
    }
    const survivor = running[0] ?? ids[0];
    for (const id of ids.filter((other) => other !== survivor)) {
      survivors.set(id, survivor);
      verdict(id, 'redundant-identical', `Every field but its id equals ${survivor}`, { survivor });
    }
  }
  const named = Map.groupBy(
    definitions.filter(({ id, name }) => name && !REMOVED.includes(verdicts.get(id).usage)),
    ({ id, name }) => `${kindOf(id)}\n${name.trim().toLowerCase()}`,
  );
  for (const group of named.values())
    if (group.length > 1)
      for (const { id } of group)
        if (KEPT.includes(verdicts.get(id).usage))
          verdict(
            id,
            'possible-duplicate',
            `It shares its name with ${group
              .filter((other) => other.id !== id)
              .map((other) => other.id)
              .join(', ')}, but not its content: both stay`,
          );

  const removed = new Set([...verdicts.values()].filter(({ usage: of }) => REMOVED.includes(of)).map(({ id }) => id));
  const rewrites = [...removed].flatMap((id) =>
    referrers(id)
      .filter((reference) => !removed.has(reference.id))
      .map(({ id: referrer, field }) => ({ id: referrer, field, from: id, to: survivors.get(id) ?? '' })),
  );
  const kept = definitions
    .filter(({ id }) => !removed.has(id))
    .map((definition) =>
      rewrites
        .filter(({ id }) => id === definition.id)
        .reduce((next, { field, from, to }) => rewriteField(next, field.split('.'), from, to), definition),
    );
  const namedBy = (ids) =>
    new Set(ids.flatMap((id) => (context.references?.[id] ?? []).map(({ id: target }) => target)));
  const before = namedBy([...own]);
  const after = namedBy(kept.map(({ id }) => id));
  const references = (pkg.references ?? []).filter((id) => before.has(id) && !after.has(id));
  const ordered = [...verdicts.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    package: {
      ...pkg,
      ...(pkg.references && { references: pkg.references.filter((id) => !references.includes(id)) }),
      definitions: kept,
    },
    definitions: ordered,
    rewrites,
    references,
    dialogues: (usage?.documents ?? [])
      .filter(({ kind }) => kind === 'dialogue')
      .map(({ id: code, definition = '' }) => ({ code, definition, removed: removed.has(definition) })),
    counts: {
      before: definitions.length,
      after: kept.length,
      ...Object.fromEntries(
        Object.keys(CLEANUP_USAGES).map((of) => [of, ordered.filter(({ usage: u }) => u === of).length]),
      ),
    },
  };
}

/** The cleanup of the newest revision of a workflow, with the cleaned package and its content check. */
async function planNewest({ models, id, options, check = checkSagaPackage }) {
  const workflow = await models.CyberiaSagaWorkflow.findById(id, {
    'candidates.revision': 1,
    'candidates.digest': 1,
    'metadataRun.status': 1,
  }).lean();
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  const newest = workflow.candidates.at(-1);
  if (!newest) throw httpError(409, 'The workflow has no revision to clean');
  const { semantic, report } = await candidateReport({ models, id, revision: newest.revision, options, check });
  if (!semantic.compiled)
    throw httpError(409, `Revision ${newest.revision} does not compile: correct its content findings, then clean it`);
  const { external, complete } = await externalReferences({ models: reportModels(options), semantic, report });
  const plan = cleanupPlan({
    pkg: semantic.package,
    context: semantic.context,
    usage: report.usage,
    external,
    complete,
  });
  const changes = plan.counts.before !== plan.counts.after;
  const findings = changes ? (await check(plan.package)).findings : [];
  return { workflow, newest, plan, findings, complete, proposal: changes ? sha256(plan.package) : '' };
}

/**
 * The cleanup preview of the newest revision ({@link cleanupPlan}): what it removes and why, what it
 * keeps and why, the references it moves or drops, and the content check of the cleaned package. It
 * calls no LLM and changes nothing.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @returns {Promise<{revision:number, digest:string, proposal:string, complete:boolean,
 *   definitions:Object[], rewrites:Object[], references:string[], dialogues:Object[],
 *   counts:Object<string,number>, check:{ok:boolean, findings:Object[]}}>} `proposal` is '' when there
 *   is nothing to clean.
 * @throws {Error} 404 for an unknown workflow; 409 for a revision that does not compile.
 * @memberof CyberiaSagaCleanup
 */
export async function cleanupPreview({ models, id, options, check }) {
  const { newest, plan, findings, complete, proposal } = await planNewest({ models, id, options, check });
  const { package: cleaned, ...preview } = plan;
  return {
    revision: newest.revision,
    digest: newest.digest,
    proposal,
    complete,
    ...preview,
    check: { ok: findings.length === 0, findings },
  };
}

/**
 * Applies the cleanup a moderator previewed: the cleaned package becomes the next revision, with the
 * world drafts of its parent, and the validation runs on it ({@link validateRevision}). It refuses a
 * preview the newest revision no longer gives.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{revision:number, proposal:string}} params.body - The newest revision and the proposal of its preview.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check]
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 without a revision or a proposal; 409 for another newest revision, while the AI
 *   run works, with nothing to clean, for a changed proposal or a cleaned package that fails the content rules.
 * @memberof CyberiaSagaCleanup
 */
export async function applyCleanup({ models, id, actor, body = {}, options, check }) {
  if (!Number.isInteger(body?.revision) || typeof body?.proposal !== 'string' || !body.proposal)
    throw httpError(400, 'A cleanup names the newest revision and the proposal of its preview');
  const { workflow, newest, plan, findings, proposal } = await planNewest({ models, id, options, check });
  if (newest.revision !== body.revision)
    throw httpError(409, `The newest candidate is revision ${newest.revision}, not ${body.revision}: preview it again`);
  if (AUTO_RUN_HOLDS.includes(workflow.metadataRun?.status))
    throw httpError(409, 'The AI run works on this saga: wait for it to end, then clean its revision');
  if (!proposal) throw httpError(409, `Revision ${newest.revision} has nothing to clean`);
  if (proposal !== body.proposal) throw httpError(409, 'The cleanup changed after its preview: preview it again');
  if (findings.length > 0)
    throw httpError(409, `The cleaned package fails the content rules: ${findings[0].id}: ${findings[0].message}`);
  const { drafts } = await readCandidate(models, id, newest.revision);
  const { revision } = await appendCandidate({
    models,
    id,
    pkg: plan.package,
    drafts,
    kind: 'cleaned',
    actor,
    parent: newest.revision,
    newest: newest.revision,
  });
  return await validateRevision({ models, id, actor, body: { revision }, options, check });
}
