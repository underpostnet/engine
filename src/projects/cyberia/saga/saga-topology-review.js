/**
 * The world topology review of a saga workflow: what a moderator reads, adjusts and approves of the
 * topology candidate. Each read checks the candidate on the live state again.
 *
 * The Instance Studio and the Universe Studio edit the candidate through the same draft contract they
 * use for a map population: a draft view of a document and a save that names the revision it read. A
 * save writes the topology fields of one document into the candidate, keeps every other entry as it
 * is, and never touches the live document; a field outside the topology is refused, never dropped. A
 * universe save never moves the world of the saga out of the live universe that holds it; a universe
 * that holds the world names the universe a moderator chose. Every write is a new candidate revision
 * and stores the checks of the candidate. A save is no approval: a moderator approves the exact
 * revision and digest of the whole candidate once, when its checks hold, and the approved candidate
 * takes no save. A live document that moved makes the workflow stale: only a reset continues.
 *
 * @module src/projects/cyberia/saga/saga-topology-review.js
 * @namespace CyberiaSagaTopologyReview
 */
import canonicalize from 'canonicalize';
import {
  AUTO_RUN_HOLDS,
  CONTENT_CODE_PATTERN,
  graphLayoutDefect,
  resolveGraphLayout,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import {
  INSTANCE_FIELDS,
  UNIVERSE_FIELDS,
} from '../../../api/cyberia-procedural-population/cyberia-procedural-population.model.js';
import { portalTopology } from '../../../api/cyberia-instance/cyberia-portal-connector.js';
import { universeDefect, universeView } from '../../../api/cyberia-universe/cyberia-universe.service.js';
import {
  INSTANCE_TOPOLOGY_FIELDS,
  UNIVERSE_TOPOLOGY_FIELDS,
  portalKey,
  linkKey,
  worldEntry,
} from '../instance/world-topology.js';
import { renderMapPreviewPng } from '../instance/map-preview-generator.js';
import { composeWorldPreview, storedMapsWithPictures, storedPictures } from '../instance/world-preview.js';
import { SAGA_RUN_FIELDS } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import {
  checkTopology,
  instanceTopology,
  nextEntries,
  reachRepair,
  sourceFingerprint,
  storeChecks,
  targetUniverse,
  topologyGraph,
  topologyModels,
  topologySource,
  universeTopology,
  writeTopology,
} from './saga-topology.js';
import { assertCurrent, refreshStale } from './saga-dependencies.js';
import {
  assertOpen,
  historyEntry,
  stageLock,
  staleMessage,
  topologyApproved,
  topologyOnSource,
} from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));
const same = (a, b) => canonicalize(plain(a)) === canonicalize(plain(b));
const pick = (value, fields) => Object.fromEntries(fields.map((field) => [field, plain(value?.[field] ?? null)]));

/** The kinds of document the topology holds, as the Studios name them. */
const KINDS = Object.freeze({
  instances: {
    label: 'World',
    fields: INSTANCE_FIELDS,
    topology: INSTANCE_TOPOLOGY_FIELDS,
    of: instanceTopology,
    editor: 'Instance Studio',
  },
  universes: {
    label: 'Universe',
    fields: UNIVERSE_FIELDS,
    topology: UNIVERSE_TOPOLOGY_FIELDS,
    of: universeTopology,
    editor: 'Universe Studio',
  },
});

const kindOf = (kind) => {
  if (!Object.hasOwn(KINDS, kind)) throw httpError(404, `The topology holds instances and universes, not ${kind}`);
  return KINDS[kind];
};

/** The fields of a workflow the topology review leaves out: packages, generations, history and run events. */
const REVIEW_PROJECTION = Object.freeze({
  'candidates.package': 0,
  'candidates.drafts': 0,
  generations: 0,
  history: 0,
  ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.events`, 0])),
});

/** The workflow with what the review reads. */
async function reviewWorkflow({ CyberiaSagaWorkflow }, id) {
  const workflow = await CyberiaSagaWorkflow.findById(id, REVIEW_PROJECTION)
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  return workflow;
}

/** The workflow, its candidate and its source, for a read or an edit of the candidate. */
async function reviewed({ models, id, options, check, edit = false }) {
  const workflow = await reviewWorkflow(models, id);
  if (!workflow.topology)
    throw httpError(404, 'Run the World Topology Auto Run first: it makes the topology candidate');
  if (edit) {
    assertOpen(workflow, 'topology');
    if (!topologyOnSource(workflow))
      throw httpError(409, 'The topology candidate is stale: run the World Topology Auto Run again');
    for (const kind of ['topologyRun', 'publicationRun'])
      if (AUTO_RUN_HOLDS.includes(workflow[kind]?.status))
        throw httpError(409, 'A run of this workflow works: the candidate changes after it ends');
  }
  const source = await topologySource({ models, workflow, options, check });
  return { workflow, topology: workflow.topology, source };
}

/** A graph of the review: the nodes of a document on their layout cells and its edges, each with its change. */
function graphOf(kind, document, diff, findings) {
  if (!document) return null;
  const invalid = [...new Set(findings.filter(({ level }) => level === 'error').map(({ key }) => key))];
  if (kind === 'instances') {
    const changes = new Map(diff.portals.map(({ key, change }) => [key, change]));
    return {
      nodes: resolveGraphLayout(document.cyberiaMapCodes, document.mapLayout, 'mapCode').map(({ mapCode, x, y }) => ({
        code: mapCode,
        x,
        y,
      })),
      edges: document.portals.map((portal) => {
        const key = portalKey(portal);
        return {
          ...portal,
          key,
          change: changes.get(key) ?? 'unchanged',
          flag: invalid.some((entry) => entry.includes(`portal:${key}`)) ? 'invalid' : '',
        };
      }),
      spawn: plain(document.playerSpawn),
    };
  }
  const changes = new Map(diff.links.map(({ key, change }) => [key, change]));
  const members = document.instances.map(({ instanceCode }) => instanceCode);
  return {
    nodes: resolveGraphLayout(members, document.instances, 'instanceCode').map(({ instanceCode, x, y }) => ({
      code: instanceCode,
      x,
      y,
    })),
    edges: document.links.map((link) => ({
      ...link,
      key: linkKey(link),
      change: changes.get(linkKey(link)) ?? 'unchanged',
      flag: invalid.some((entry) => entry.includes(`link:${linkKey(link)}`)) ? 'invalid' : '',
    })),
  };
}

/**
 * The topology review of a workflow: the candidate with its provenance, the approval, the universe the
 * world belongs to and its memberships, its checks on the live state, and each world and universe with
 * its graph before and after, what changed, and its findings. A stale workflow shows its candidate
 * read only, with the live change that made it stale. It writes only the stale state and fresh checks.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object|null>} Null before the first topology run.
 * @memberof CyberiaSagaTopologyReview
 */
export async function readTopology({ models, id, options, check }) {
  const workflow = await reviewWorkflow(models, id);
  const { topology } = workflow;
  if (!topology) return null;
  const stale = await refreshStale({ models, workflow, options });
  const head = {
    revision: topology.revision,
    digest: topology.digest,
    source: topology.source,
    universe: topology.universe ?? null,
    runId: topology.runId,
    automatic: topology.decisions,
    edits: [...topology.edits].reverse(),
    approval: workflow.topologyApproval ?? null,
    approved: topologyApproved(workflow),
    current: topologyOnSource(workflow),
    stale,
    locked: stageLock({ ...workflow, stale }, 'topology'),
  };
  if (!head.current)
    return {
      ...head,
      checks: {
        status: 'stale',
        label: 'Stale · the approval or the procedural run changed: run the World Topology Auto Run again',
        errors: [],
        warnings: [],
      },
      documents: [],
    };
  const source = await topologySource({ models, workflow, options, check });
  const checks = await checkTopology({ source, topology, options });
  if (!stale) await storeChecks(models, id, topology, checks);
  const graph = topologyGraph(source, topology);
  const mapOf = (code) => {
    const map = source.maps.get(code);
    return {
      code,
      name: map?.name || code,
      state: map?.state ?? 'missing',
      populationId: map?.populationId ?? '',
      draftRevision: map?.draftRevision ?? null,
      portals: map ? map.entities.filter(({ entityType }) => entityType === 'portal').length : 0,
    };
  };
  const documents = checks.documents.map((document) => {
    const kind = document.kind === 'instance' ? 'instances' : 'universes';
    const entry = topology[kind].find(({ code }) => code === document.code);
    const now = (kind === 'instances' ? graph.instances : graph.universes).get(document.code);
    const members = kind === 'instances' ? entry.document.cyberiaMapCodes : [];
    return {
      ...document,
      name: now?.name || document.code,
      before: graphOf(kind, entry.base, document.diff, []),
      after: graphOf(kind, entry.document, document.diff, document.findings),
      ...(kind === 'instances' && {
        maps: [...new Set([...(entry.base?.cyberiaMapCodes ?? []), ...members])].map(mapOf),
      }),
    };
  });
  return {
    ...head,
    world: source.saga.world,
    memberships: checks.memberships,
    fingerprint: { recorded: topology.source.fingerprint, now: sourceFingerprint(source, topology) },
    checks: stale
      ? { status: 'stale', label: `Stale · ${staleMessage(stale)}`, errors: checks.errors, warnings: checks.warnings }
      : { status: checks.status, label: checks.label, errors: checks.errors, warnings: checks.warnings },
    documents,
  };
}

/** The conf of an instance as a Studio shows it: the topology review edits none of it. */
const confOf = async (options, code) => {
  const conf = await topologyModels(options)
    .CyberiaInstanceConf.findOne({ instanceCode: code }, { aoiRadius: 1, economyCode: 1 })
    .lean();
  return { aoiRadius: conf?.aoiRadius ?? null, economyCode: conf?.economyCode ?? '', entityDefaults: [] };
};

/** Whether the world preview of an instance of the graph is a draft: the candidate or one of its maps drafts it. */
const draftsWorld = (graph, instance) =>
  instance.state !== 'persisted' || instance.cyberiaMapCodes.some((code) => graph.maps.get(code)?.state === 'draft');

/**
 * A document of the candidate as a Studio edits it: the fields of the Studio, the topology fields of
 * the candidate over the live ones, its state and revisions, and the revision of the candidate. The
 * same shape as the draft view of a map population.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {'instances'|'universes'} params.kind
 * @param {string} params.code
 * @param {Object} params.options
 * @param {Function} [params.check]
 * @returns {Promise<Object>}
 * @throws {Error} 404 for a document neither the host nor the candidate holds.
 * @memberof CyberiaSagaTopologyReview
 */
export async function topologyDraftView({ models, id, kind, code, options, check }) {
  const { workflow, topology, source } = await reviewed({ models, id, options, check });
  return { ...(await draftView({ topology, source, kind, code, options })), locked: stageLock(workflow, 'topology') };
}

async function draftView({ topology, source, kind, code, options }) {
  const { label, fields } = kindOf(kind);
  const graph = topologyGraph(source, topology);
  const document = (kind === 'instances' ? graph.instances : graph.universes).get(code);
  if (!document) throw httpError(404, `There is no ${label.toLowerCase()} ${code}`);
  const states = {
    state: document.state,
    revision: document.revision ?? null,
    baseRevision: document.baseRevision ?? null,
    draftRevision: document.draftRevision ?? null,
    topologyRevision: topology.revision,
  };
  if (kind === 'universes') {
    const members = document.instances.map(({ instanceCode }) => {
      const instance = graph.instances.get(instanceCode);
      return {
        instanceCode,
        ...(instance
          ? {
              state: instance.state,
              revision: instance.revision ?? null,
              baseRevision: instance.baseRevision ?? null,
            }
          : { state: 'missing' }),
        preview: instance && draftsWorld(graph, instance) ? 'draft' : 'persisted',
      };
    });
    const view = await universeView({ ...document, code, revision: document.revision ?? null }, options, {
      instances: [...graph.instances.values()],
      maps: [...graph.maps.values()],
    });
    return {
      code,
      document: pick(document, fields),
      ...states,
      persistedMembers: graph.persisted.universes.get(code)?.instances.map(({ instanceCode }) => instanceCode) ?? [],
      members,
      view: { ...view, instances: view.instances.map((member, index) => ({ ...member, ...members[index] })) },
    };
  }
  return {
    code,
    document: pick(document, fields),
    conf: await confOf(options, code),
    variants: [],
    ...states,
    preview: draftsWorld(graph, document) ? 'draft' : 'persisted',
    persistedMapCodes: graph.persisted.instances.get(code)?.cyberiaMapCodes ?? [],
    maps: document.cyberiaMapCodes.map((mapCode) => {
      const map = graph.maps.get(mapCode);
      return {
        code: mapCode,
        state: map?.state ?? 'missing',
        populationId: map?.populationId ?? '',
        draftRevision: map?.draftRevision ?? null,
      };
    }),
  };
}

/** The live document of a kind in the source, or null. */
const liveOf = (source, kind, code) => (kind === 'instances' ? source.instances : source.universes).get(code) ?? null;

/**
 * The universe a universe save names for the world of the saga: the saved universe once it holds the
 * world, none once the universe the candidate named lets it go, else the one the candidate names. A
 * save never moves the world out of the live universe that holds it.
 * @throws {Error} 400 for a save that moves the world out of its live universe.
 */
function chosenUniverse({ topology, source, code, document }) {
  const { world } = source.saga;
  const held = document.instances.some(({ instanceCode }) => instanceCode === world);
  const member = targetUniverse(source, null);
  if (member?.origin === 'member' && held !== (code === member.code))
    throw httpError(
      400,
      `World ${world} belongs to universe ${member.code} in the live state: the saga keeps it there, in no other universe`,
    );
  if (held) return { code, origin: member?.origin === 'member' ? 'member' : 'chosen' };
  return topology.universe?.code === code ? null : (topology.universe ?? null);
}

/**
 * Saves one document of the candidate, `{ document, revision }`: the topology fields of `document`
 * become the document of its entry, and `revision` names the entry revision the Studio read (0 for a
 * document the candidate does not hold yet). A field outside the topology must keep the value the
 * draft view shows. A universe save names the universe of the world ({@link chosenUniverse}).
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {'instances'|'universes'} params.kind
 * @param {string} params.code
 * @param {{document:Object, revision:number}} params.body
 * @param {string} params.actor
 * @param {Object} params.options
 * @param {Function} [params.check]
 * @returns {Promise<Object>} The draft view after the save.
 * @throws {Error} 400 for a field outside the topology, an invalid document, or a world moved out of its
 *   live universe; 404 for an instance the host does not hold; 409 for a stale revision, a stale
 *   candidate or workflow, an approved topology, or a run that works.
 * @memberof CyberiaSagaTopologyReview
 */
export async function saveTopologyDraft({ models, id, kind, code, body = {}, actor, options, check }) {
  const { label, fields, topology: topologyFields, of, editor } = kindOf(kind);
  const unknown = Object.keys(body ?? {}).filter((key) => !['document', 'revision'].includes(key));
  if (unknown.length > 0) throw httpError(400, `A ${label.toLowerCase()} draft does not take ${unknown.join(', ')}`);
  if (!CONTENT_CODE_PATTERN.test(String(code))) throw httpError(400, `"${code}" is not a ${label.toLowerCase()} code`);
  if (!body.document || typeof body.document !== 'object' || Array.isArray(body.document))
    throw httpError(400, 'document is an object');
  const { topology, source } = await reviewed({ models, id, options, check, edit: true });
  const entry = topology[kind].find((candidate) => candidate.code === code);
  if ((body.revision ?? 0) !== (entry?.revision ?? 0))
    throw httpError(
      409,
      `${label} ${code} is at candidate revision ${entry?.revision ?? 0}, not ${body.revision ?? 0}: read it again`,
    );
  const live = liveOf(source, kind, code);
  if (!entry && !live && kind === 'instances')
    throw httpError(
      404,
      `There is no world ${code}: the topology review edits the live worlds and the world of the saga`,
    );
  const view = await draftView({ topology, source, kind, code, options }).catch(() => null);
  const Model = topologyModels(options)[kind === 'instances' ? 'CyberiaInstance' : 'CyberiaUniverse'];
  const cast = (document) =>
    new Model({
      code,
      ...Object.fromEntries(fields.filter((field) => document[field] != null).map((field) => [field, document[field]])),
    }).toObject();
  const [shown, sent] = [cast(view?.document ?? {}), cast({ ...(view?.document ?? {}), ...body.document })];
  const outside = fields.filter(
    (field) => !topologyFields.includes(field) && field in body.document && !same(sent[field], shown[field]),
  );
  if (outside.length > 0)
    throw httpError(
      400,
      `The topology review edits the ${topologyFields.join(', ')} of a ${label.toLowerCase()}, not its ${outside.join(', ')}: edit those in the ${editor} after the publication`,
    );
  const document = of({
    ...(view?.document ?? {}),
    ...pick(
      body.document,
      topologyFields.filter((field) => field in body.document),
    ),
  });
  const defect =
    kind === 'instances'
      ? graphLayoutDefect(document.cyberiaMapCodes, document.mapLayout, 'mapCode')
      : universeDefect({ code, ...document });
  if (defect) throw httpError(400, `Invalid ${label.toLowerCase()}: ${defect}`);
  if (kind === 'instances')
    await new (topologyModels(options).CyberiaInstance)({ code, ...document })
      .validate(INSTANCE_TOPOLOGY_FIELDS)
      .catch((error) => {
        throw httpError(400, `Invalid world ${code}: ${error.message}`);
      });
  const universe = kind === 'universes' ? chosenUniverse({ topology, source, code, document }) : topology.universe;
  const next = {
    code,
    baseRevision: entry ? entry.baseRevision : live ? (live.revision ?? 1) : null,
    base: entry ? entry.base : live ? of(live) : null,
    document,
  };
  const entries = entry
    ? topology[kind].map((candidate) => (candidate.code === code ? next : candidate))
    : [...topology[kind], next];
  const now = new Date();
  const written = await writeTopology({
    models,
    id,
    previous: topology,
    fields: {
      source: { ...topology.source, fingerprint: sourceFingerprint(source, { ...topology, [kind]: entries }) },
      instances: kind === 'instances' ? nextEntries(topology.instances, entries, actor, now) : topology.instances,
      universes: kind === 'universes' ? nextEntries(topology.universes, entries, actor, now) : topology.universes,
      universe: universe ?? null,
    },
    actor,
    action: 'saved',
    target: `${kind === 'instances' ? 'instance' : 'universe'}:${code}`,
    checked: source,
    options,
    now,
  });
  return await draftView({ topology: written, source, kind, code, options });
}

/**
 * Approves the exact revision and digest of the candidate, `{ revision, digest }`, once its checks hold
 * on the live state (no error) and no live dependency of the workflow changed. It covers every change
 * of the candidate. The digest binds the approved metadata revision, the procedural run, the universe
 * of the world and the live documents the candidate starts from; the approval records the baseline of
 * the workflow too. The approval is the one authorization of the final review and the publication of
 * that topology, and the approved candidate takes no further write. Approving it again writes nothing.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {{revision:number, digest:string}} params.body
 * @param {string} params.actor
 * @param {Object} params.options
 * @param {Function} [params.check]
 * @returns {Promise<Object>} {@link readTopology}.
 * @throws {Error} 409 for another revision or digest, a stale candidate or workflow, or checks that do
 *   not hold.
 * @memberof CyberiaSagaTopologyReview
 */
export async function approveTopology({ models, id, body = {}, actor, options, check }) {
  const workflow = await reviewWorkflow(models, id);
  const { topology } = workflow;
  if (!topology) throw httpError(404, 'Run the World Topology Auto Run first: it makes the topology candidate');
  if (body.revision !== topology.revision || body.digest !== topology.digest)
    throw httpError(
      409,
      `The topology candidate is at revision ${topology.revision}: review it again, then approve it`,
    );
  if (topologyApproved(workflow)) return await readTopology({ models, id, options, check });
  const { source } = await reviewed({ models, id, options, check, edit: true });
  await assertCurrent({ models, workflow, options });
  const checks = await checkTopology({ source, topology, options });
  if (checks.status !== 'ready') throw httpError(409, `The topology candidate is not ready: ${checks.label}`);
  const now = new Date();
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    {
      _id: id,
      'topology.revision': topology.revision,
      'topology.digest': topology.digest,
      'topologyApproval.digest': { $ne: topology.digest },
      stale: null,
    },
    {
      $set: {
        topologyApproval: {
          revision: topology.revision,
          digest: topology.digest,
          dependencies: workflow.dependencies.digest,
          by: actor,
          at: now,
        },
      },
      $push: {
        history: historyEntry(
          'topology.approved',
          actor,
          `topology candidate ${topology.revision} ${topology.digest.slice(0, 19)}`,
          now,
        ),
      },
    },
  );
  if (matchedCount === 0 && !topologyApproved(await reviewWorkflow(models, id)))
    throw httpError(409, 'The topology candidate changed meanwhile: review it again');
  return await readTopology({ models, id, options, check });
}

/**
 * What `{ mapCodes, portals, playerSpawn }` connect on the maps of the candidate: the answer of the
 * portal topology of the Instance Studio, walked from the spawn. Nothing is stored.
 * @param {Object} params
 * @returns {Promise<Object>}
 * @memberof CyberiaSagaTopologyReview
 */
export async function topologyPortals({ models, id, body = {}, options, check }) {
  const { mapCodes, portals, playerSpawn = {} } = body ?? {};
  if (!Array.isArray(mapCodes) || !Array.isArray(portals))
    throw httpError(400, 'A topology names mapCodes and portals');
  const { source } = await reviewed({ models, id, options, check });
  return portalTopology(mapCodes, [...source.maps.values()], portals, {
    entries: worldEntry({ cyberiaMapCodes: mapCodes, playerSpawn }, source.maps).maps,
  });
}

/**
 * The portals of `{ mapCodes, portals, playerSpawn }` once each map a player cannot reach from the spawn
 * is connected on the maps of the candidate, as the proposal connects them ({@link reachRepair}): the
 * portals stay, and only what the maps miss is added. A world with no portal takes the whole Portal
 * Connector ring. Nothing is stored: the Studio saves them to the candidate.
 * @param {Object} params
 * @returns {Promise<{portals:Object[], topology:string, unsatisfied:Object[], decisions:Object[]}>}
 * @memberof CyberiaSagaTopologyReview
 */
export async function topologyPortalConnect({ models, id, body = {}, options, check }) {
  const { mapCodes, portals = [], playerSpawn = {} } = body ?? {};
  if (!Array.isArray(mapCodes) || !Array.isArray(portals))
    throw httpError(400, 'Name the mapCodes to connect and the portals the world holds');
  const { source } = await reviewed({ models, id, options, check });
  const document = instanceTopology({ cyberiaMapCodes: mapCodes, portals, playerSpawn });
  const entry = worldEntry(document, source.maps);
  const repaired = reachRepair({
    code: source.saga.world,
    document,
    maps: source.maps,
    required: mapCodes.filter((code) => source.maps.has(code)),
    entries: entry.mode === 'fixed' ? entry.maps : mapCodes.slice(0, 1),
    modeOf: source.modeOf,
    nearness: source.nearness,
    seed: source.seed,
  });
  return {
    portals: repaired.portals,
    topology: repaired.decisions.length > 0 ? 'Connected' : 'Every map is reached already',
    unsatisfied: repaired.unresolved,
    decisions: repaired.decisions,
  };
}

/**
 * The preview of a world of the candidate: its maps on their cells with its portals, each map a
 * population drafts drawn from its draft and every other map from its stored picture.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.code - Instance code.
 * @param {number|string} [params.revision] - The candidate revision the picture is for.
 * @param {Object} params.options
 * @param {Function} [params.check]
 * @returns {Promise<Buffer>}
 * @throws {Error} 404 for an unknown world or a world with no map; 409 for another candidate revision.
 * @memberof CyberiaSagaTopologyReview
 */
export async function topologyWorldPicture({ models, id, code, revision, options, check }) {
  const { topology, source } = await reviewed({ models, id, options, check });
  if (revision !== undefined && Number(revision) !== topology.revision)
    throw httpError(409, `The topology candidate is at revision ${topology.revision}, not ${revision}`);
  const instance = topologyGraph(source, topology).instances.get(code);
  if (!instance) throw httpError(404, `There is no world ${code}`);
  const stored = await storedMapsWithPictures(instance.cyberiaMapCodes, options);
  const maps = instance.cyberiaMapCodes
    .map((mapCode) => {
      const map = source.maps.get(mapCode);
      const kept = stored.find((entry) => entry.code === mapCode);
      if (map?.state === 'draft') return { ...(kept ?? { worldX: null, worldY: null }), ...map };
      return kept ?? null;
    })
    .filter(Boolean);
  if (maps.length === 0) throw httpError(404, `World ${code} has no map`);
  const pictures = await storedPictures(maps, options);
  const drafts = new Map(
    (
      await topologyModels(options)
        .CyberiaProceduralPopulation.find(
          { _id: { $in: maps.filter(({ state }) => state === 'draft').map(({ populationId }) => populationId) } },
          { mapCode: 1, draft: 1 },
        )
        .lean()
    ).map((population) => [population.mapCode, population.draft]),
  );
  for (const [index, map] of maps.entries())
    if (drafts.has(map.code))
      pictures[index] = await renderMapPreviewPng(
        { ...drafts.get(map.code).grid, entities: drafts.get(map.code).entities },
        { options },
      );
  const cells = resolveGraphLayout(
    maps.map((map) => map.code),
    instance.mapLayout ?? [],
    'mapCode',
  );
  return await composeWorldPreview({ maps, cells, portals: instance.portals ?? [], pictures });
}
