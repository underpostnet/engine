import { describe, expect, it } from 'vitest';
import {
  buildCandidate,
  rankCandidates,
  releaseNeed,
  selectBuildNode,
} from '../../../packages/underpost-cli/src/server/release/release-build.js';

const GB = 1024 ** 3;
const CATALOG = 'c'.repeat(64);
const PLATFORM = 'linux/amd64';
const components = [
  { component: 'engine', resources: { memoryBytes: 5 * GB, cpus: 2, diskBytes: 10 * GB } },
  { component: 'server', resources: { memoryBytes: 4 * GB, cpus: 1, diskBytes: 10 * GB } },
];
const need = releaseNeed(components);

/** A fleet node, the report its build executor gives, and the candidate the coordinator reads from both. */
const candidate = ({
  nodeName,
  role = 'worker',
  capabilities = ['private-release-build'],
  lifecycle,
  error = '',
  reported = CATALOG,
  capacity = {},
}) =>
  buildCandidate({
    node: { nodeName, role, capabilities, ...(lifecycle ? { lifecycle } : {}) },
    report: error
      ? null
      : {
          node: nodeName,
          catalog: reported,
          problems: [],
          capacity: {
            platform: PLATFORM,
            cpus: 4,
            availableMemoryBytes: 10 * GB,
            reserveBytes: GB,
            freeBytes: 100 * GB,
            diskReserveBytes: 15 * GB,
            ...capacity,
          },
        },
    error,
    need,
    platform: PLATFORM,
    catalog: CATALOG,
  });

const fleet = () => [
  candidate({ nodeName: 'control-1', role: 'control' }),
  candidate({ nodeName: 'build-1', capacity: { availableMemoryBytes: 14 * GB } }),
  candidate({ nodeName: 'worker-plain', capabilities: [] }),
  candidate({ nodeName: 'worker-down', error: 'ssh: connect to host timed out' }),
  candidate({ nodeName: 'worker-stale', reported: 'd'.repeat(64) }),
  candidate({ nodeName: 'worker-small', capacity: { availableMemoryBytes: 5 * GB } }),
  candidate({ nodeName: 'worker-arm', capacity: { platform: 'linux/arm64' } }),
  candidate({ nodeName: 'worker-full', capacity: { freeBytes: 20 * GB } }),
  candidate({ nodeName: 'worker-new', lifecycle: 'commissioning' }),
  candidate({ nodeName: 'ws-1', role: 'workstation' }),
];

describe('the build node of a private release', () => {
  it('needs the largest image: the images build one at a time', () => {
    expect(need).toEqual({ memoryBytes: 5 * GB, cpus: 2, diskBytes: 10 * GB });
  });

  it('refuses each candidate that is not assigned, reachable, in step and fit, and says why', () => {
    const problems = Object.fromEntries(fleet().map(({ node, problems: refused }) => [node, refused]));
    expect(problems['control-1']).toEqual([]);
    expect(problems['build-1']).toEqual([]);
    expect(problems['worker-plain']).toEqual(['its node document assigns no private-release-build']);
    expect(problems['ws-1']).toEqual(['its node document assigns no private-release-build']);
    expect(problems['worker-down']).toEqual(['its report failed: ssh: connect to host timed out']);
    expect(problems['worker-stale']).toEqual(['it holds another operation catalog: sync the fleet']);
    expect(problems['worker-small']).toEqual([
      'the node has 4096 MB above its 1024 MB reserve, the build needs 5120 MB',
    ]);
    expect(problems['worker-arm']).toEqual(['the node builds linux/arm64, not linux/amd64']);
    expect(problems['worker-full']).toEqual([
      'the builder store has 5120 MB above its 15360 MB reserve, the build needs 10240 MB',
    ]);
    expect(problems['worker-new']).toEqual(['it is in commissioning']);
  });

  it('ranks eligible nodes first, then by memory above the reserve, CPUs, free storage and node id', () => {
    const same = { availableMemoryBytes: 10 * GB };
    const ranked = rankCandidates([
      candidate({ nodeName: 'b', capacity: same }),
      candidate({ nodeName: 'a', capacity: same }),
      candidate({ nodeName: 'cpu', capacity: { ...same, cpus: 8 } }),
      candidate({ nodeName: 'disk', capacity: { ...same, freeBytes: 200 * GB } }),
      candidate({ nodeName: 'small', capacity: { availableMemoryBytes: 2 * GB } }),
      candidate({ nodeName: 'memory', capacity: { availableMemoryBytes: 12 * GB } }),
    ]);
    expect(ranked.map(({ node }) => node)).toEqual(['memory', 'cpu', 'disk', 'a', 'b', 'small']);
  });

  it('selects the same node for the same fleet, records every candidate, and checks a named node as well', () => {
    const select = (requested, candidates = fleet()) =>
      selectBuildNode({ requested, candidates, platform: PLATFORM, catalog: CATALOG });
    const auto = select('auto');
    expect(auto).toMatchObject({
      requested: 'auto',
      selected: 'build-1',
      capability: 'private-release-build',
      platform: PLATFORM,
      catalog: CATALOG,
      cache: 'verified-local',
    });
    expect(auto.candidates).toHaveLength(10);
    expect(select('auto', [...fleet()].reverse())).toEqual(auto);
    expect(select('control-1').selected).toBe('control-1');
    expect(() => select('worker-small')).toThrow(/^worker-small cannot build: the node has 4096 MB/);
    expect(() => select('ws-1')).toThrow('ws-1 cannot build: its node document assigns no private-release-build');
    expect(() => select('nowhere')).toThrow(/^No build node for --build-node nowhere: build-1: eligible; /);
    const refused = fleet().filter(({ problems }) => problems.length);
    expect(() => select('auto', refused)).toThrow(/^No build node for --build-node auto: .*worker-down: its report/);
    expect(() => select('auto', [])).toThrow('No build node for --build-node auto: the fleet has no candidate');
  });
});
