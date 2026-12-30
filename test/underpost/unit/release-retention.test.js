import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  RECLAIM_RECORD,
  RETENTION,
  parseRetention,
  reclaimReleases,
  reclaimedProblem,
  releaseIdsOfImages,
  releaseRetention,
  retentionArgument,
  storeReleases,
  storeRetention,
} from '../../../packages/underpost-cli/src/server/release/release-retention.js';
import { releaseDirectory } from '../../../packages/underpost-cli/src/server/release/private-release-manifest.js';
import { podReleaseIds } from '../../../packages/underpost-cli/src/cli/image.js';
import { shellHarness } from '../../support/shell-harness.js';

const release = (day) => `rel-202612${day}T000000000Z-abcdef`;
const group = (day, state) => ({
  groupId: `grp-202612${day}T000000000Z-abcdef`,
  release: { releaseId: release(day), digest: 'd'.repeat(64) },
  events: state ? [{ type: 'state', state }] : [],
});

describe('the release retention', () => {
  const releaseIds = [10, 11, 12, 13, 14, 15, 16].map(release);

  it('keeps the active, the rollback and the incoming releases, and the active alone with activeOnly', () => {
    // Newest first: 15 is open, 14 serves, 13 failed, 12 and 11 are the rollback window, 10 is older.
    const groups = [group(15), group(14, 'verified'), group(13, 'failed-before-promotion'), group(12, 'verified')];
    groups.push(group(11, 'verified'), group(10, 'verified'));
    const kept = releaseRetention({ releaseIds, groups, inUse: [release(13), 'rel-of-another-deploy'] });
    expect(Object.fromEntries(kept)).toEqual({
      [release(13)]: RETENTION.active,
      [release(14)]: RETENTION.active,
      [release(12)]: RETENTION.rollback,
      [release(11)]: RETENTION.rollback,
      [release(15)]: RETENTION.incoming,
      // No group deploys the newest release yet.
      [release(16)]: RETENTION.incoming,
    });
    expect([...releaseRetention({ releaseIds, groups, inUse: [release(13)], activeOnly: true }).keys()]).toEqual([
      release(13),
      release(14),
    ]);
  });

  it('keeps an approved release that never deployed only while it is the newest one', () => {
    // 15 was verified and never deployed; 16 is the plan after it.
    const kept = releaseRetention({ releaseIds, groups: [group(14, 'verified')] });
    expect(kept.has(release(15))).toBe(false);
    expect(kept.get(release(16))).toBe(RETENTION.incoming);
    expect(releaseRetention({ releaseIds: [release(14)], groups: [group(14, 'verified')] }).size).toBe(1);
  });

  it('passes a retention to another node as one argument, and refuses any other value', () => {
    const kept = new Map([
      [release(14), RETENTION.active],
      [release(12), RETENTION.rollback],
    ]);
    const argument = retentionArgument(kept);
    expect(argument).toBe(`${release(14)}=active,${release(12)}=rollback`);
    expect(parseRetention(argument)).toEqual(kept);
    expect(retentionArgument(new Map())).toBe('none');
    expect(parseRetention('none').size).toBe(0);
    for (const value of ['', `${release(14)}=served`, 'rel-1=active', `${release(14)};rm=active`])
      expect(() => parseRetention(value)).toThrow(/--keep-release takes/);
  });

  it('reads the release of an image reference from its tag', () => {
    const none = new Map();
    expect(releaseIdsOfImages([`localhost/engine-cyberia:${release(14)}`], none)).toEqual([release(14)]);
    expect(releaseIdsOfImages([`registry:5000/server:${release(14)}@sha256:${'a'.repeat(64)}`], none)).toEqual([
      release(14),
    ]);
    expect(releaseIdsOfImages(['localhost/engine-cyberia:dev', `localhost/${release(14)}`], none)).toEqual([]);
  });

  it('counts no release that only pods that ended name, as the Job of a deploy that failed', () => {
    const pods = [
      { name: 'dd-test-production-blue-0', day: 14, phase: 'Running' },
      { name: 'dd-test-release-candidate', day: 15, phase: 'Pending' },
      { name: 'dd-test-release-indexes', day: 13, phase: 'Succeeded' },
      { name: 'dd-test-release-content', day: 12, phase: 'Failed' },
    ];
    const harness = shellHarness([
      {
        match: 'kubectl get pods --all-namespaces',
        // kubectl leaves out each phase its field selector excludes.
        get stdout() {
          const excluded = [...harness.calls.at(-1).matchAll(/status\.phase!=(\w+)/g)].map(([, phase]) => phase);
          return pods
            .filter(({ phase }) => !excluded.includes(phase))
            .map(({ name, day }) => `default/${name}\tnode-a\t localhost/engine-test:${release(day)}\n`)
            .join('');
        },
      },
    ]);
    try {
      expect(podReleaseIds()).toEqual([release(14), release(15)]);
    } finally {
      harness.restore();
    }
  });
});

describe('the release prune', () => {
  let stateRoot;
  const previous = process.env.XDG_STATE_HOME;

  beforeEach(() => {
    stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'release-retention-'));
    process.env.XDG_STATE_HOME = stateRoot;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.removeSync(stateRoot);
  });

  const releaseOf = (day, { archives = true } = {}) => {
    const directory = releaseDirectory('dd-test', release(day));
    fs.outputFileSync(nodePath.join(directory, 'plan.json'), '{}');
    fs.outputFileSync(nodePath.join(directory, 'plan.json.sig'), 'signature');
    fs.outputFileSync(nodePath.join(directory, 'images/receipts.json'), '{}');
    if (archives) {
      fs.outputFileSync(nodePath.join(directory, 'images/engine.oci.tar'), Buffer.alloc(3000));
      fs.outputFileSync(nodePath.join(directory, 'sources/control-plane.git/objects/pack/p.pack'), Buffer.alloc(2000));
      fs.outputFileSync(nodePath.join(directory, 'checkouts/cyberia-server/main.go'), Buffer.alloc(1000));
    }
    return directory;
  };

  it('finds the release of a production pod by the image digest its manifest records', () => {
    const digest = (letter) => `sha256:${letter.repeat(64)}`;
    const manifest = (day, images) => fs.outputJsonSync(nodePath.join(releaseOf(day), 'manifest.json'), { images });
    manifest(12, { engine: { digest: digest('a') }, server: { digest: digest('b') } });
    manifest(13, { engine: { digest: digest('c') } });
    releaseOf(14);
    fs.outputFileSync(nodePath.join(releaseDirectory('dd-test', release(14)), 'manifest.json'), '{');
    const references = [`localhost/cyberia-server@${digest('b')}`, `localhost/engine-cyberia@${digest('d')}`];
    expect(releaseIdsOfImages(references)).toEqual([release(12)]);
    expect(releaseIdsOfImages([`localhost/engine-cyberia@${digest('c')}`, 'docker.io/library/mongo:8'])).toEqual([
      release(13),
    ]);
    expect([...storeRetention({ inUse: releaseIdsOfImages(references) })]).toEqual([
      [release(12), RETENTION.active],
      [release(14), RETENTION.incoming],
    ]);
  });

  it('removes the archives, packs and checkouts of each release the retention does not keep, and keeps its records', () => {
    const old = releaseOf(12);
    const pruned = releaseOf(13, { archives: false });
    const active = releaseOf(14);
    releaseOf(15);
    expect(storeReleases()).toEqual(new Map([['dd-test', [12, 13, 14, 15].map(release)]]));
    const kept = storeRetention({ inUse: [release(14)], groupsOf: () => [] });
    expect(Object.fromEntries(kept)).toEqual({ [release(14)]: RETENTION.active, [release(15)]: RETENTION.incoming });
    const result = (rows) => rows.map(({ releaseId, bytes, result: outcome }) => [releaseId, bytes, outcome]);

    expect(result(reclaimReleases({ kept, dryRun: true }))).toEqual([
      [release(12), 6000, 'removable'],
      [release(13), 0, 'empty'],
      [release(14), 6000, 'kept'],
      [release(15), 6000, 'kept'],
    ]);
    expect(fs.existsSync(nodePath.join(old, 'images/engine.oci.tar'))).toBe(true);
    expect(result(reclaimReleases({ kept, deployId: 'dd-test' }))).toEqual([
      [release(12), 6000, 'removed'],
      [release(13), 0, 'empty'],
      [release(14), 6000, 'kept'],
      [release(15), 6000, 'kept'],
    ]);
    expect(fs.readdirSync(old).sort()).toEqual(['images', 'plan.json', 'plan.json.sig', RECLAIM_RECORD]);
    expect(fs.readdirSync(nodePath.join(old, 'images'))).toEqual(['receipts.json']);
    expect(fs.readJsonSync(nodePath.join(old, RECLAIM_RECORD))).toMatchObject({
      parts: ['images/engine.oci.tar', 'sources', 'checkouts'],
      bytes: 6000,
    });
    expect(reclaimedProblem(old, release(12))).toMatch(/a release prune removed its archives and sources at .*: plan/);
    expect(reclaimedProblem(pruned, release(13))).toBe('');
    expect(fs.existsSync(nodePath.join(active, 'images/engine.oci.tar'))).toBe(true);
    expect(reclaimReleases({ kept, deployId: 'dd-other' })).toEqual([]);
    expect(storeRetention({ releases: new Map() })).toBe(null);
  });

  it('keeps the release a build protects whatever the retention says', () => {
    releaseOf(12);
    expect(reclaimReleases({ kept: new Map(), protect: [release(12)], dryRun: true })).toMatchObject([
      { releaseId: release(12), result: 'kept', reason: RETENTION.incoming },
    ]);
  });
});
