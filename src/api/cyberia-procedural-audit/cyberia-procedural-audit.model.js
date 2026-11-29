/**
 * Mongoose model for the CyberiaProceduralAudit API: the append-only trail of the Procedural
 * Engine workflow. Every transition that decides what an asset is, who decided and which revision
 * it concerned is a record here, so provenance never rests on application logs.
 *
 * @module src/api/cyberia-procedural-audit/cyberia-procedural-audit.model.js
 * @namespace CyberiaProceduralAuditModel
 */
import { Schema, model } from 'mongoose';

/**
 * The recorded actions.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaProceduralAuditModel
 */
export const AUDIT_ACTIONS = Object.freeze([
  'job.created',
  'job.started',
  'job.completed',
  'job.cancelled',
  'item.generated',
  'item.validation_failed',
  'item.regenerated',
  'item.retried',
  'item.opened_for_edit',
  'item.revision_created',
  'item.approved',
  'item.approval_withdrawn',
  'item.rejected',
  'item.promoted',
  'item.created',
  'target.reset',
  'target.draft_deleted',
  'target.entry_deleted',
  'target.fallback_prepared',
]);

/**
 * The events of an automatic map population run, in the order a run can record them.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaProceduralAuditModel
 */
export const AUTO_RUN_EVENTS = Object.freeze([
  'run.started',
  'plan.completed',
  'run.replanned',
  'item.resolved',
  'item.generation.started',
  'item.generation.waiting',
  'item.generation.completed',
  'item.generation.failed',
  'item.fallback.created',
  'defaults.resolved',
  'defaults.drafted',
  'defaults.needs_attention',
  'map.resized',
  'placement.reconciled',
  'map.fill.started',
  'map.fill.completed',
  'placement.started',
  'placement.completed',
  'placement.blocked',
  'placement.shortfall',
  'audit.completed',
  'run.waiting_for_human',
  'run.paused',
  'run.resumed',
  'run.stopped',
  'run.failed',
  'run.ready_for_review',
]);

/** The actor of a transition no human made. */
export const SYSTEM_ACTOR = 'system:procedural-worker';

/** The actor of each operation an automatic map population run makes. */
export const AUTO_RUN_ACTOR = 'system:map-auto-run';

/** Whether an actor is the system, not a human. */
export const isSystemActor = (actor) => String(actor).startsWith('system:');

/**
 * @typedef {Object} CyberiaProceduralAudit
 * @property {string} action - One of {@link AUDIT_ACTIONS}
 * @property {string} actor - User id of the human, or {@link SYSTEM_ACTOR}
 * @property {import('mongoose').Types.ObjectId|null} jobId - The job concerned; null for a population action
 * @property {import('mongoose').Types.ObjectId|null} jobItemId - The item concerned; null for a job action
 * @property {import('mongoose').Types.ObjectId|null} populationId - The map population of a `target.*` action
 * @property {string} itemId - The item id of a `target.*` action or of a run event
 * @property {string} runId - The automatic run of a run event; empty for any other record
 * @property {number|null} sequence - The order of a run event in its run
 * @property {Object|null} detail - What a run event read and wrote: step, phase and references
 * @property {number|null} previousRevision
 * @property {number|null} newRevision
 * @property {string} previousCid
 * @property {string} newCid
 * @property {string} reason - Why, in the words of the actor or the system
 * @property {Date} createdAt - When it happened
 * @memberof CyberiaProceduralAuditModel
 */
const CyberiaProceduralAuditSchema = new Schema(
  {
    action: { type: String, required: true, enum: [...AUDIT_ACTIONS, ...AUTO_RUN_EVENTS], immutable: true },
    actor: { type: String, required: true, trim: true, immutable: true },
    jobId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    jobItemId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    populationId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    itemId: { type: String, default: '', trim: true, immutable: true },
    previousRevision: { type: Number, default: null, immutable: true },
    newRevision: { type: Number, default: null, immutable: true },
    previousCid: { type: String, default: '', immutable: true },
    newCid: { type: String, default: '', immutable: true },
    reason: { type: String, default: '', immutable: true },
    runId: { type: String, default: '', immutable: true },
    sequence: { type: Number, default: null, immutable: true },
    detail: { type: Schema.Types.Mixed, default: null, immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

CyberiaProceduralAuditSchema.index({ jobId: 1, createdAt: 1 });
CyberiaProceduralAuditSchema.index({ jobItemId: 1, createdAt: 1 });
CyberiaProceduralAuditSchema.index({ populationId: 1, itemId: 1, createdAt: 1 });
CyberiaProceduralAuditSchema.index({ populationId: 1, runId: 1, sequence: 1 });

/**
 * Appends one record.
 * @param {Object} entry - A record without `createdAt`.
 * @param {import('mongoose').ClientSession} [session] - The transaction the record joins.
 * @returns {Promise<Object>}
 * @memberof CyberiaProceduralAuditModel
 */
CyberiaProceduralAuditSchema.statics.record = async function (entry, session = null) {
  const [recorded] = await this.create([entry], { session });
  return recorded;
};

const CyberiaProceduralAuditModel = model('CyberiaProceduralAudit', CyberiaProceduralAuditSchema);
const ProviderSchema = CyberiaProceduralAuditSchema;

class CyberiaProceduralAuditDto {
  static select = {
    get: () => ({
      _id: 1,
      action: 1,
      actor: 1,
      jobId: 1,
      jobItemId: 1,
      populationId: 1,
      itemId: 1,
      previousRevision: 1,
      newRevision: 1,
      previousCid: 1,
      newCid: 1,
      reason: 1,
      runId: 1,
      sequence: 1,
      detail: 1,
      createdAt: 1,
    }),
  };
}

export { CyberiaProceduralAuditSchema, CyberiaProceduralAuditModel, ProviderSchema, CyberiaProceduralAuditDto };
