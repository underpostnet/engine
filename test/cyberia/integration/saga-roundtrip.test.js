import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataBaseProviderService } from '../../../src/db/database-provider.js';
import {
  contentArtifact,
  contentSources,
  hasContentArtifact,
  hasContentSources,
  importContent,
} from '../../../src/projects/cyberia/content/content-artifact.js';
import { importSaga } from '../../../src/projects/cyberia/saga/saga-import.js';
import { checkSagaPackage } from '../../../src/projects/cyberia/saga/content-cli.js';
import { artifactSemantic, buildReport } from '../../../src/projects/cyberia/saga/saga-report.js';
import { PROCEDURAL_APIS } from '../../../src/projects/cyberia/procedural/engine.js';
import { findingPaths, packageDigest } from '../../../src/projects/cyberia/saga/saga-workflow.js';
import { mongodBinary, startMongod } from '../../support/mongod.js';

// A saga package from the content source to the report: the real cyberia-content CLI checks and
// compiles it, the content import stores it, and the report reads it back as imported. It needs the
// workspace checkout of cyberia-content with its sources and a built artifact.
const host = { host: 'cyberia-saga-roundtrip.test', path: '/', consumes: {} };
const APIS = [
  'object-layer',
  'object-layer-render-frames',
  'atlas-sprite-sheet',
  'file',
  'cyberia-item-catalog',
  'cyberia-skill',
  'cyberia-saga',
  'cyberia-instance',
  'cyberia-instance-conf',
  'cyberia-universe',
  'cyberia-map',
  'cyberia-quest',
  'cyberia-dialogue',
  'cyberia-market',
  'cyberia-action',
  'cyberia-entity-type-default',
  'cyberia-economy',
  'cyberia-economic-item-policy',
  'cyberia-global-map-code-registry',
  ...PROCEDURAL_APIS,
];
const models = () => DataBaseProviderService.getProvider(host, 'mongoose').models;
const rowOf = (report, key) => report.rows.find((row) => row.key === key);

describe.skipIf(!mongodBinary || !hasContentSources() || !hasContentArtifact())(
  'a saga package from check to report',
  () => {
    let mongod;
    let code;
    let pkg;
    let checked;

    beforeAll(async () => {
      [code] = contentArtifact().manifest.sagas;
      pkg = JSON.parse(fs.readFileSync(path.join(contentSources(), 'content', 'sagas', `${code}.json`), 'utf8'));
      for (const key of ['DB_USER', 'DB_PASSWORD', 'DB_AUTH_SOURCE', 'DB_REPLICA_SET', 'DEFAULT_DEPLOY_ID'])
        delete process.env[key];
      process.env.IPFS_API_URL = 'http://127.0.0.1:9';
      process.env.IPFS_CLUSTER_API_URL = 'http://127.0.0.1:9';
      mongod = await startMongod('cyberia', { replSet: 'roundtrip' });
      await DataBaseProviderService.load({
        apis: APIS,
        ...host,
        db: { provider: 'mongoose', host: mongod.host, replicaSet: 'roundtrip', name: 'cyberia-saga-roundtrip' },
      });
    });

    afterAll(async () => {
      await DataBaseProviderService.getProvider(host)
        ?.close()
        .catch(() => {});
      delete DataBaseProviderService.instance[`${host.host}${host.path}`];
      await mongod?.stop();
    });

    it('checks and compiles the package with the content rules, as the artifact builds it', async () => {
      checked = await checkSagaPackage(pkg);
      expect(checked.findings).toEqual([]);
      expect(checked.compiled.saga.definitions).toEqual(contentArtifact().saga(code).saga.definitions);
      expect(checked.context.sources[pkg.definitions[0].id]).toBe(code);
    });

    it('gives a finding of a broken package the JSON path it concerns', async () => {
      const broken = structuredClone(pkg);
      const index = broken.definitions.findIndex(({ id }) => id.startsWith('quest.'));
      broken.definitions[index].provider = 'character.nobody';
      const { findings } = await checkSagaPackage(broken);
      expect(findingPaths(broken, findings)).toContainEqual({
        id: broken.definitions[index].id,
        message: 'provider names unknown definition character.nobody',
        reference: { id: 'character.nobody', kind: 'character', foundationOnly: false },
        path: ['definitions', index, 'provider'],
      });
    });

    it('reads the imported saga back with every document in sync', async () => {
      await importContent({ families: contentArtifact().foundation, models: models(), context: host });
      await importSaga({ saga: checked.compiled, models: models(), context: host });
      const report = await buildReport({
        options: host,
        semantic: {
          code,
          source: { kind: 'candidate', revision: 1, digest: packageDigest(pkg) },
          findings: [],
          compiled: checked.compiled,
          context: checked.context,
          package: pkg,
        },
      });
      expect(report.gates.find(({ id }) => id === 'metadata').status).toBe('pass');
      for (const quest of checked.compiled.families.quests)
        expect(rowOf(report, `quest:${quest.code}`)).toMatchObject({ status: 'ready', level: 'ok' });
      for (const action of checked.compiled.families.actions)
        expect(rowOf(report, `action:${action.code}`)).toMatchObject({ status: 'ready', level: 'ok' });
      for (const itemId of checked.compiled.saga.itemIds) expect(rowOf(report, `item:${itemId}`)).toBeTruthy();

      const served = await buildReport({ options: host, semantic: artifactSemantic(code) });
      expect(served.rows.map(({ key }) => key).sort()).toEqual(report.rows.map(({ key }) => key).sort());
    });

    /** The report of the checked package over the database as it is now. */
    const reportNow = () =>
      buildReport({
        options: host,
        semantic: {
          code,
          source: { kind: 'candidate', revision: 1, digest: packageDigest(pkg) },
          findings: [],
          compiled: checked.compiled,
          context: checked.context,
          package: pkg,
        },
      });

    it('asks a render of the dead state and of each drop of every entity a map of the saga composes', async () => {
      const { definitions, entities } = checked.context;
      const composed = [...checked.compiled.saga.mapCodes, ...checked.compiled.saga.placeCodes].flatMap((mapCode) =>
        (definitions[`map.${mapCode}`]?.composition ?? []).map(({ entity }) => entities[entity]),
      );
      const lifecycle = checked.compiled.families.entityTypeDefaults
        .filter(({ liveItemIds }) =>
          composed.some(({ objectLayerItemIds }) => objectLayerItemIds.join() === liveItemIds.join()),
        )
        .flatMap(({ deadItemIds, dropItemIds }) => [...deadItemIds, ...dropItemIds]);
      const report = await reportNow();
      for (const itemId of new Set(lifecycle)) expect(rowOf(report, `item:${itemId}`), itemId).toBeTruthy();
      if (code === 'amethyst-strata-expansion')
        expect(lifecycle).toEqual(expect.arrayContaining(['goldcrown-stump', 'goldcrown-log', 'rustbark-stump']));
    });

    it('names each hostile bot a map of the saga composes with whether it fights, as a mandatory row', async () => {
      const combat = (await reportNow()).rows.filter(({ key }) => key.startsWith('combat:'));
      for (const row of combat) expect(row).toMatchObject({ category: 'providers', gate: 'gameplay', mandatory: true });
      if (code === 'amethyst-strata-expansion')
        expect(combat.map(({ subject }) => subject)).toContain('character.elara-voss-kalu');
    });

    it('counts no source of a collect objective that no map of the saga world places', async () => {
      const collect = checked.compiled.families.quests.flatMap(({ code: questCode, steps }) =>
        steps.flatMap(({ objectives }) =>
          objectives.filter(({ type }) => type === 'collect').map(({ itemId }) => ({ questCode, itemId })),
        ),
      );
      const keys = collect.map(({ questCode, itemId }) => `objective:${questCode}:collect:${itemId}`);
      const shown = (report) =>
        keys.map((key) => {
          const { status, level, message } = rowOf(report, key);
          return { key, status, level, message };
        });
      const before = shown(await reportNow());
      await models().CyberiaAction.create({
        code: 'unplaced-terminal',
        shopItems: collect.map(({ itemId }) => ({ itemId, priceItemId: 'coin', priceQty: 1 })),
        craftRecipes: [{ outputItems: collect.map(({ itemId }) => ({ itemId, qty: 1 })), ingredients: [] }],
      });
      try {
        expect(shown(await reportNow())).toEqual(before);
      } finally {
        await models().CyberiaAction.deleteOne({ code: 'unplaced-terminal' });
      }
    });
  },
);
