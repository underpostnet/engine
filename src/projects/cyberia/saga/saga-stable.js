/**
 * The stable definition of a saga: the package of its last complete publication in the runtime. The
 * saga record holds it: its definition fields are the package a publication imported, `stable` names
 * the publication that completed on them, and `pending` the publication of a workflow that wrote them
 * and has not completed. A record whose fields differ from `stable` is a publication in progress.
 *
 * A workflow records the stable publication it opened beside its baseline (`baseline.stable`). A
 * publication writes the record only while it still holds that stable definition and no other
 * workflow publishes (`pending`), and it moves `stable` only once its last step completed: a failed or
 * partial publication never advances it, and a retry finds its own `pending` and completes it.
 *
 * @module src/projects/cyberia/saga/saga-stable.js
 * @namespace CyberiaSagaStable
 */
import { packageDigest } from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/**
 * The package a saga record holds: the definition fields a publication imported, in package order,
 * each absent field as the record stores it.
 * @param {Object} record - The lean `CyberiaSaga` record, or the record a compiled saga writes.
 * @param {number} schemaVersion - The package schema of its stable publication.
 * @returns {Object}
 * @memberof CyberiaSagaStable
 */
export const recordPackage = (record, schemaVersion) => ({
  schemaVersion,
  saga: { code: record.code, name: record.name, description: record.description ?? '' },
  references: record.references ?? [],
  ...((record.placeCodes ?? []).length > 0 && { places: record.placeCodes.map((code) => `map.${code}`) }),
  definitions: record.definitions ?? [],
});

/**
 * The stable digest a workflow publishes over: the stable publication it opened beside its baseline or
 * published last, or null when the saga had none.
 * @param {{baseline?:Object|null}} workflow
 * @returns {string|null}
 * @memberof CyberiaSagaStable
 */
export const expectedStable = ({ baseline }) => baseline?.stable?.digest ?? null;

/**
 * Why a workflow cannot publish over a saga record now, or ''. Another workflow's publication that did
 * not complete holds it, or a publication completed after this workflow opened.
 * @param {Object|null} record - The lean `CyberiaSaga` record, null when none exists.
 * @param {{_id:*, baseline?:Object|null}} workflow
 * @returns {string}
 * @memberof CyberiaSagaStable
 */
export function stableConflict(record, workflow) {
  const pending = record?.pending;
  if (pending && String(pending.workflowId) !== String(workflow._id))
    return `Publication ${pending.publicationId} of revision ${pending.revision} of another workflow writes saga ${record.code} and has not completed: it completes or resumes first`;
  const stable = record?.stable?.digest ?? null;
  if (stable !== expectedStable(workflow))
    return `Saga ${record.code} was published from another workflow after this one opened (revision ${record.stable.revision}, ${record.stable.publishedAt?.toISOString?.() ?? record.stable.publishedAt}): remove this workflow and open the saga again`;
  return '';
}

/**
 * The filter and the writes that make a saga record write conditional on the stable definition a
 * workflow publishes over, and that name its publication as pending.
 * @param {{_id:*, baseline?:Object|null}} workflow
 * @param {{publicationId:string, revision:number, digest:string, at:Date}} publication
 * @returns {{filter:Object, set:{pending:Object}}}
 * @memberof CyberiaSagaStable
 */
export const stableGuard = (workflow, { publicationId, revision, digest, at }) => ({
  filter: {
    'stable.digest': expectedStable(workflow),
    $or: [{ pending: null }, { 'pending.workflowId': String(workflow._id) }],
  },
  set: { pending: { workflowId: String(workflow._id), publicationId, revision, digest, startedAt: at } },
});

/**
 * The stable publication of a saga record: the pointer a new workflow records, or null when the saga
 * has none. A publication of the saga that has not completed refuses a new workflow.
 * @param {Object|null} record - The lean `CyberiaSaga` record.
 * @returns {{digest:string, publicationId:string, revision:number}|null}
 * @throws {Error} 409 while a publication of the saga has not completed.
 * @memberof CyberiaSagaStable
 */
export function stablePointer(record) {
  if (record?.pending)
    throw httpError(
      409,
      `Publication ${record.pending.publicationId} of saga ${record.code} has not completed: resume it in its workflow, then open a new one`,
    );
  if (!record?.stable) return null;
  const { digest, publicationId, revision } = record.stable;
  return { digest, publicationId, revision };
}

/**
 * The package of the stable publication a saga record holds: what a workflow opens on when the
 * content source holds no package of the saga.
 * @param {Object} record - The lean `CyberiaSaga` record with a stable publication.
 * @returns {Object}
 * @throws {Error} 409 for a record whose fields no longer hold its stable publication.
 * @memberof CyberiaSagaStable
 */
export function stablePackage(record) {
  const pkg = recordPackage(record, record.stable.schemaVersion);
  if (packageDigest(pkg) !== record.stable.digest)
    throw httpError(
      409,
      `The saga record ${record.code} no longer holds its stable publication ${record.stable.publicationId}: publish the saga again from its workflow`,
    );
  return pkg;
}

/**
 * Moves the stable definition of a saga to the publication that completed: the record leaves
 * `pending` and names it in `stable`. A retry finds the publication stable already and writes nothing.
 * @param {Object} params
 * @param {import('mongoose').Model} params.CyberiaSaga
 * @param {string} params.code - The saga code.
 * @param {{_id:*, baseline?:Object|null}} params.workflow
 * @param {{publicationId:string, revision:number, digest:string, schemaVersion:number, by:string,
 *   at:Date}} params.publication
 * @returns {Promise<{status:'stable'|'kept', stable:Object}>}
 * @throws {Error} 409 when the record names no pending publication of this workflow.
 * @memberof CyberiaSagaStable
 */
export async function commitStable({ CyberiaSaga, code, workflow, publication }) {
  const stable = {
    revision: publication.revision,
    digest: publication.digest,
    schemaVersion: publication.schemaVersion,
    publicationId: publication.publicationId,
    workflowId: String(workflow._id),
    publishedBy: publication.by,
    publishedAt: publication.at,
    source: workflow.baseline?.digest ?? '',
  };
  const { matchedCount } = await CyberiaSaga.updateOne(
    { code, 'pending.workflowId': String(workflow._id), 'pending.publicationId': publication.publicationId },
    { $set: { stable, pending: null } },
  );
  if (matchedCount === 1) return { status: 'stable', stable };
  const record = await CyberiaSaga.findOne({ code }, { stable: 1 }).lean();
  if (record?.stable?.publicationId === publication.publicationId) return { status: 'kept', stable: record.stable };
  throw httpError(
    409,
    `The saga record ${code} names no pending publication ${publication.publicationId}: another write changed it`,
  );
}
