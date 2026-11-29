import { describe, expect, it } from 'vitest';
import { publicationCollisions } from '../../../src/projects/cyberia/saga/saga-procedural-review.js';

const WORLD = 'amethyst-strata-expansion';
const STORED_ROW = '6a5979c02e1dbf5a3a3086f3';
const document = { name: 'The Violet-Flora Strata', cyberiaMapCodes: ['athel-ferrum-outpost', 'sap-logic-array'] };
const conf = (entityDefaults, economyCode = 'standard') => ({ aoiRadius: 15, economyCode, entityDefaults });

/** An instance draft of the world over its stored document and conf. */
const instanceDraft = ({ name = document.name, refs = [STORED_ROW], economyCode = 'standard' } = {}) => ({
  code: WORLD,
  baseRevision: 14,
  base: { document, conf: conf([STORED_ROW]) },
  document: { ...document, name },
  conf: conf(refs, economyCode),
});
const populationOf = (code, population) => ({ code, populationId: `population-${code}`, population });
/** What the saga import writes: the world, its economy, the rows it rewrites, and the worlds the topology changes. */
const effects = ({ rows = [], to = WORLD, created = false, topology = [] } = {}) => ({
  world: { code: WORLD, created, moves: false, economy: { from: 'standard', to } },
  rows,
  topology,
});

describe('the writes of one saga publication that meet on one resource', () => {
  it('lets the map populations add rows to the conf the saga import also adds to', () => {
    const drafted = ['athel-ferrum-outpost', 'sap-logic-array'].map((code, index) =>
      populationOf(code, { instanceDrafts: [instanceDraft({ refs: [STORED_ROW, `draft:${index}`] })] }),
    );
    expect(publicationCollisions(drafted, effects())).toEqual([]);
  });

  it('refuses an edit of a stored row the saga import rewrites, or another population edits', () => {
    const edit = { defaultDrafts: [{ key: 'edit', rowId: STORED_ROW }] };
    const rewritten = { id: STORED_ROW, entityType: 'bot', liveItemIds: ['elara-voss-kalu', 'violet-spore-gland'] };
    expect(publicationCollisions([populationOf('athel-ferrum-outpost', edit)], effects({ rows: [rewritten] }))).toEqual(
      [
        {
          code: 'athel-ferrum-outpost',
          populationId: 'population-athel-ferrum-outpost',
          message: `The saga import rewrites entity-type default ${STORED_ROW} (bot · elara-voss-kalu + violet-spore-gland), and the map population of athel-ferrum-outpost edits it too: discard the edit in the defaults workspace of the population`,
        },
      ],
    );
    expect(
      publicationCollisions([populationOf('athel-ferrum-outpost', edit), populationOf('sap-logic-array', edit)], null),
    ).toEqual([
      expect.objectContaining({
        code: 'sap-logic-array',
        message: `The map populations of athel-ferrum-outpost and sap-logic-array both edit entity-type default ${STORED_ROW}: keep the edit in one of them`,
      }),
    ]);
  });

  it('refuses another economy than the one the saga import sets, and keeps a draft that leaves the economy', () => {
    const frontier = populationOf('athel-ferrum-outpost', {
      instanceDrafts: [instanceDraft({ economyCode: 'frontier' })],
    });
    expect(publicationCollisions([frontier], effects()).map(({ message }) => message)).toEqual([
      `The saga import sets the economy of world ${WORLD} to ${WORLD}, and the map population of athel-ferrum-outpost sets it to frontier: keep one economy`,
    ]);
    expect(publicationCollisions([frontier], effects({ to: 'standard' }))).toEqual([]);
  });

  it('refuses a change of world fields the topology or another population writes too', () => {
    const renamed = (code) => populationOf(code, { instanceDrafts: [instanceDraft({ name: `Renamed by ${code}` })] });
    expect(publicationCollisions([renamed('athel-ferrum-outpost')], effects({ topology: [WORLD] }))).toEqual([
      expect.objectContaining({
        message: `The map population of athel-ferrum-outpost changes world ${WORLD}, and the approved topology writes it too: discard the draft of the world in the population`,
      }),
    ]);
    expect(publicationCollisions([renamed('athel-ferrum-outpost'), renamed('sap-logic-array')], effects())).toEqual([
      expect.objectContaining({
        message: `The map populations of athel-ferrum-outpost and sap-logic-array both change world ${WORLD}: keep the change in one of them`,
      }),
    ]);
  });

  it('refuses a world the saga import creates and a population creates too', () => {
    const created = populationOf('athel-ferrum-outpost', {
      instanceDrafts: [{ ...instanceDraft(), baseRevision: null, base: null }],
    });
    expect(publicationCollisions([created], effects({ created: true })).map(({ message }) => message)).toContain(
      `The saga import creates world ${WORLD}, and the map population of athel-ferrum-outpost creates it too: discard its draft of the world`,
    );
  });
});
